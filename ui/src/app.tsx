import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { maxDeliveries, read, readChannel, readDeliveries, readItems, readT3State, readThread, Unreachable, WrongHost, type DeliveryRead, type Message, type NeedsYou, type T3Info, type Thread, type ThreadSummary } from './api.ts'
import { DeliveriesInView, isUserMessage } from './delivery.tsx'
import { authorName, byOf, clock } from './format.ts'
import { AppNavigation } from './app-navigation.tsx'
import { BoardView } from './board.tsx'
import { Icon, IconSprite } from './icons.tsx'
import { useKeyboardInset } from './keyboard-inset.ts'
import { stamp } from './composer-store.ts'
import { AuthorsInView } from './message.tsx'
import { parseRoute, routeHref, type Route, type TrackerView, type View } from './route.ts'
import { T3Notice } from './t3-notice.tsx'
import { CaptureItem } from './item-forms.tsx'
import { ItemPane } from './item-pane.tsx'
import { TrackerList, TrackerNavigation } from './tracker-views.tsx'
import { ThreadPane } from './thread-pane.tsx'
import { SendWorkSheet } from './send-work.tsx'
import { ChannelView, NeedsYouView, NotFoundView, SearchView } from './views.tsx'

/** The open page reads the board again this often (§12); nothing uses watchers. */
const pollMs = 15_000

/** A view's list identity: a list read for one view never shows under another. */
const viewKey = (view: View) => view.kind === 'tracker' && (view.page === 'board' || view.page === 'list')
  ? 'work-board' : JSON.stringify(view)

/** The list an item pane returns to, named as its Back button shows it. */
function backLabelOf(view: TrackerView): string {
  if (view.page === 'project') return view.repo?.split('/')[1] ?? 'Inbox'
  if (view.page === 'board' || view.page === 'list') return 'Board'
  return view.page === 'needs-you' ? 'Needs you' : 'Projects'
}

/**
 * The rids of the shown messages the bridge may still be delivering, the user's messages and answers
 * without `fwd`, in deliveries reads of up to `maxDeliveries` each: every one the open thread shows,
 * since a state such as `unsent` comes only when asked, then the newest of the lists, as far as the
 * first read has room. Each read adds every held, undeliverable, and watched delivery, so an older
 * listed one beyond the cap, or a forwarded one, shows too. One read, of no rids, when none is shown.
 */
function undelivered(open: (Message | null | undefined)[], listed: (Message | null | undefined)[]) {
  const waiting = (posts: (Message | null | undefined)[]) => posts
    .filter((post): post is Message => Boolean(post && isUserMessage(post) && post.labels.local !== '1' && !post.labels.fwd && post.labels.rid))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((post) => post.labels.rid!)
  const opened = [...new Set(waiting(open))]
  const rest = [...new Set(waiting(listed))].filter((rid) => !opened.includes(rid))
  const rids = [...opened, ...rest.slice(0, Math.max(0, maxDeliveries - opened.length))]
  const reads: string[][] = []
  for (let at = 0; at === 0 || at < rids.length; at += maxDeliveries) reads.push(rids.slice(at, at + maxDeliveries))
  return reads
}

/**
 * The deliveries reads for `undelivered`'s batches, as one update of the states shown: the messages
 * of a batch whose read failed keep the states shown before, and every read that answered applies.
 * Undefined when no read answered, so the page keeps what it shows.
 */
async function readAllDeliveries(batches: string[][]): Promise<((shown: DeliveryRead) => DeliveryRead) | undefined> {
  const reads = await Promise.allSettled(batches.map(readDeliveries))
  const answered = reads.flatMap((read) => (read.status === 'fulfilled' ? [read.value] : []))
  if (answered.length === 0) return undefined
  const failed = new Set(batches.filter((_, index) => reads[index]?.status === 'rejected').flat())
  const kept = <T,>(shown: Record<string, T>) => Object.fromEntries(Object.entries(shown).filter(([rid]) => failed.has(rid)))
  return (shown) => ({
    deliveries: Object.assign(kept(shown.deliveries), ...answered.map(({ deliveries }) => deliveries)),
    resends: Object.assign(kept(shown.resends), ...answered.map(({ resends }) => resends)),
  })
}

async function readList(view: View): Promise<ThreadSummary[] | null> {
  if (view.kind === 'needs-you' || view.kind === 'not-found') return null
  if (view.kind === 'channel') return readChannel(view)
  if (view.kind === 'tracker') {
    if (view.page === 'project') return readItems({ repo: view.repo ?? '', q: view.q })
    return view.page === 'board' || view.page === 'list' ? readItems() : null
  }
  if (!view.q) return []
  return (await read<{ threads: ThreadSummary[] }>(`search?q=${encodeURIComponent(view.q)}`)).threads
}

/**
 * Why nothing loads when the page is open at an address the app does not answer, and where to open
 * it: each address the app names, at this page's scheme and view. Without them, the tailnet name.
 */
function WrongHostText({ hosts }: { hosts: string[] }) {
  const here = (host: string) => `${location.protocol}//${host}${location.pathname}${location.hash}`
  if (hosts.length === 0) {
    return <p>devchat doesn't answer at {location.host}. Open it at its tailnet address, the one <code>devchat-host</code> set up.</p>
  }
  return (
    <p>
      devchat doesn't answer at {location.host}. Open it at{' '}
      {hosts.map((host, index) => (
        <span key={host}>{index > 0 && (index === hosts.length - 1 ? ' or ' : ', ')}<a href={here(host)}>{host}</a></span>
      ))}.
    </p>
  )
}

/**
 * The devchat web UI (§12): Needs you, the channels with their Messages, Todos, and Work tabs, search,
 * and the thread pane. It polls every 15 s. When the host can't be reached it says so, keeps what it has
 * shown, and queues nothing.
 */
export function App() {
  const [captureOpen, setCaptureOpen] = useState(false)
  const [route, setRoute] = useState(() => parseRoute(location.hash))
  const [needsYou, setNeedsYou] = useState<NeedsYou>()
  const [repos, setRepos] = useState<string[]>([])
  const [t3Info, setT3Info] = useState<T3Info>({ state: 'off' })
  const t3 = t3Info.state
  /** Whether the last refresh read T3's state and it said `off`; not before it answers, nor after a failed read. */
  const [t3Off, setT3Off] = useState(false)
  const [deliveryRead, setDeliveryRead] = useState<DeliveryRead>({ deliveries: {}, resends: {} })
  const [list, setList] = useState<{ key: string; threads: ThreadSummary[] | null }>()
  /** The open thread as last read, and the stamp of that read's finish. */
  const [thread, setThread] = useState<{ rid: string; value: Thread | null; readAt: number }>()
  const [offline, setOffline] = useState(false)
  const [readError, setReadError] = useState<Error | null>(null)
  const [loadedAt, setLoadedAt] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const routeRef = useRef(route)
  routeRef.current = route
  const latest = useRef(0)
  /**
   * The thread link that opened the pane, the page's scroll then, and whether the list was in view:
   * closing the thread goes back to that list, as the browser's Back button does.
   */
  const opener = useRef<{ link: HTMLElement; scrollY: number; fromList: boolean } | null>(null)
  const shownThread = useRef(route.thread)
  useKeyboardInset()

  const refresh = useCallback(async () => {
    const asked = routeRef.current
    const run = ++latest.current
    try {
      const { thread: rid } = asked
      // The open thread's read is applied and stamped on its own, so a failed read of another list
      // can't drop it; a newer refresh still wins.
      const opened = rid ? readThread(rid).then((value) => {
        if (run === latest.current) setThread({ rid, value, readAt: stamp() })
        return value
      }) : undefined
      const [needs, channels, threads, coordinator, open] = await Promise.all([
        read<NeedsYou>('needs-you'),
        read<{ repos: string[] }>('channels'),
        readList(asked.view),
        readT3State(),
        opened,
      ])
      // Which delivery each shown message has, read after the lists that name the messages. A failed
      // read keeps the states shown before for the messages it asked about, so the rest of the page still updates.
      const states = coordinator.state === 'off' ? { deliveries: {}, resends: {} } : await readAllDeliveries(undelivered(
        [open?.root, ...(open?.replies ?? [])],
        [...needs.open, ...needs.answered, ...(threads ?? [])].flatMap(({ message, last, turn }) => [message, last, turn]),
      ))
      // A newer read started meanwhile: its answer is the one to show.
      if (run !== latest.current) return
      if (states) setDeliveryRead(states)
      setNeedsYou(needs)
      setRepos(channels.repos)
      setT3Info(coordinator)
      setT3Off(coordinator.saidOff === true)
      setList({ key: viewKey(asked.view), threads })
      if (!rid) setThread(undefined)
      setOffline(false)
      setReadError(null)
      setLoadedAt(new Date().toISOString())
    } catch (error) {
      if (run !== latest.current) return
      setT3Off(false)
      if (error instanceof Unreachable) {
        setOffline(true)
        return
      }
      // A refusal is an answer from the host, so the page is not offline, whatever it showed before.
      if (error instanceof WrongHost) setOffline(false)
      // A refusal stays until a read succeeds: another failure after it says nothing about the address.
      const failed = error instanceof Error ? error : new Error(String(error))
      setReadError((shown) => (shown instanceof WrongHost && !(failed instanceof WrongHost) ? shown : failed))
    }
  }, [])

  useEffect(() => {
    const onHash = () => setRoute(parseRoute(location.hash))
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const listKey = viewKey(route.view)
  const threadRid = route.thread
  // Read now when the list or thread changes, then every 15 s, and again when the browser goes on or off line
  // or the tab comes back into view.
  useEffect(() => void refresh(), [listKey, threadRid, refresh])
  useEffect(() => {
    const timer = setInterval(() => void refresh(), pollMs)
    const onVisible = () => document.visibilityState === 'visible' && void refresh()
    const onNetwork = () => void refresh()
    window.addEventListener('online', onNetwork)
    window.addEventListener('offline', onNetwork)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      window.removeEventListener('online', onNetwork)
      window.removeEventListener('offline', onNetwork)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  const navigate = useCallback((next: Route, { replace = false } = {}) => {
    const href = routeHref(next)
    if (replace) location.replace(href)
    else location.hash = href
  }, [])

  const onSaved = useCallback(async (message: string) => {
    await refresh()
    // The same words twice in a row would not be announced again.
    setAnnouncement((current) => (current === message ? `${message} ` : message))
  }, [refresh])

  function closeThread() {
    // A thread opened from the list closes as Back does, so the browser's history keeps one entry for it.
    if (opener.current?.fromList) history.back()
    else location.hash = routeHref({ view: route.view, thread: null })
  }

  // When the thread closes, by Close, Back, or the browser's Back button, the list returns where it
  // was: the page's scroll position (on a phone the thread replaces the list) and focus on the opener.
  useLayoutEffect(() => {
    const was = shownThread.current
    shownThread.current = route.thread
    if (!was || route.thread) return
    const back = opener.current
    opener.current = null
    if (back) window.scrollTo(0, back.scrollY)
    const target = back?.link.isConnected ? back.link : document.getElementById('main')
    target?.focus({ preventScroll: Boolean(back) })
  }, [route.thread])

  // Remember the link that opened a thread, so closing it can return there.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href*="thread="]') : null
      if (link instanceof HTMLElement) opener.current = { link, scrollY: window.scrollY, fromList: !routeRef.current.thread }
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [])

  const { view } = route
  // A refusal outranks every other state: until a read succeeds, the page shows only why.
  const refused = readError instanceof WrongHost ? readError : null
  const threads = list?.key === listKey ? list.threads ?? undefined : undefined
  const shared = { route, repos, navigate, t3 }
  const waiting = needsYou?.open.length ?? 0
  const trackerRepos = useMemo(() => [...new Set(repos.map((repo) => repo.toLowerCase()))].sort(), [repos])
  const captureRepo = view.kind === 'tracker' && view.page === 'project' ? view.repo : null
  const pane = route.thread ? {
    rid: route.thread,
    thread: thread?.rid === route.thread ? thread.value : undefined,
    readAt: thread?.rid === route.thread ? thread.readAt : 0,
    offline,
    onClose: closeThread,
    onSaved,
  } : null
  const summaries = [...(needsYou?.open ?? []), ...(needsYou?.answered ?? []), ...(threads ?? [])]
  const posts = [...summaries.flatMap(({ message, last, turn }) => [message, last, turn]), ...(thread ? [thread.value?.root, ...(thread.value?.replies ?? [])] : [])]
  const authors = [...new Set(posts.flatMap((post) => (post ? [authorName(byOf(post))] : [])))]
  const deliveries = useMemo(() => ({ t3, t3Off, states: deliveryRead.deliveries, resends: deliveryRead.resends, offline, onSaved }), [t3, t3Off, deliveryRead, offline, onSaved])

  return (
    <>
      <IconSprite />
      <a className="skip" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus() }}>Skip to content</a>
      <AuthorsInView.Provider value={authors}>
      <DeliveriesInView.Provider value={deliveries}>
        {/* `has-thread` only while the pane renders: on a phone it hides main, which holds a refusal too. */}
        <div className={`shell${route.thread && !refused ? ' has-thread' : ''}${view.kind === 'tracker' ? ' tracker-shell' : ''}`}>
          {/* Above every column, so the notice shows on a phone too, where the thread replaces the list. */}
          <div className="notices">
            {offline && !refused && (
              <div className="alert warning" role="status">
                <Icon name="alert" />
                <p>Offline: devchat can't be reached. {loadedAt ? `Showing what loaded at ${clock(loadedAt)}. ` : ''}It checks again every 15 seconds.</p>
              </div>
            )}
            {readError && !offline && !refused && <div className="alert danger" role="alert"><Icon name="alert" /><p>{readError.message}</p></div>}
            {!refused && <T3Notice info={t3Info} offline={offline} onConnected={onSaved} />}
          </div>
          {/* At an address the host does not take, nothing loads and nothing can be written: the page says only that. */}
          {refused ? (
            <main id="main" tabIndex={-1} className="refused">
              <div className="alert danger" role="alert"><Icon name="alert" /><WrongHostText hosts={refused.hosts} /></div>
            </main>
          ) : view.kind === 'tracker' ? (
            <TrackerNavigation view={view} repos={trackerRepos} offline={offline} boardItems={'filters' in view ? threads : undefined} capture={() => setCaptureOpen(true)}
              waiting={needsYou?.open.filter(({ message }) => message.channel === 'work' && message.labels.ask === 'open').length ?? 0}>
              <main id="main" tabIndex={-1}>
                {'filters' in view
                  ? <BoardView view={view} thread={route.thread} threads={threads} navigate={navigate} />
                  : <TrackerList view={view} route={route} threads={threads} questions={needsYou} repos={trackerRepos} offline={offline}
                    capture={() => setCaptureOpen(true)} navigate={navigate} onSaved={onSaved} />}
              </main>
              {pane && <ItemPane key={pane.rid} {...pane} backLabel={backLabelOf(view)} />}
            </TrackerNavigation>
          ) : (
            <AppNavigation view={view} repos={repos} waiting={waiting} navigate={navigate} t3={t3} offline={offline}>
              <main id="main" tabIndex={-1}>
                {view.kind === 'needs-you' && <NeedsYouView {...shared} data={needsYou} offline={offline} onSaved={onSaved} />}
                {view.kind === 'channel' && <ChannelView {...shared} view={view} threads={threads} offline={offline} onSaved={onSaved} />}
                {view.kind === 'search' && <SearchView {...shared} q={view.q} threads={threads} />}
                {view.kind === 'not-found' && <NotFoundView />}
              </main>
              {pane && <ThreadPane key={pane.rid} {...pane} repos={repos} t3={t3} />}
            </AppNavigation>
          )}
        </div>
        {!refused && captureOpen && <CaptureItem repo={captureRepo} repos={repos} offline={offline} onClose={() => setCaptureOpen(false)}
          onSaved={async (repo) => {
            navigate({ view: { kind: 'tracker', page: 'project', repo, q: '' }, thread: null })
            await onSaved('Item captured')
          }} />}
        {!refused && <SendWorkSheet offline={offline} onStarted={async ({ rid, repo, machine, item }) => {
          if (item !== undefined) return onSaved('Starting on ' + machine)
          // The new work item opens in its repo's Work tab, where its line says it is starting.
          navigate({ view: { kind: 'channel', repo, tab: 'work', resolved: false }, thread: rid })
          await onSaved(`Work sent to ${machine}`)
        }} />}
      </DeliveriesInView.Provider>
      </AuthorsInView.Provider>
      <p className="sr-only" role="status">{announcement}</p>
    </>
  )
}
