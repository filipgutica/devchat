import { Button } from '@ui-sdk/react/button'
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerTitle, DrawerTrigger } from '@ui-sdk/react/drawer'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react'
import { channelName } from './format.ts'
import { Icon } from './icons.tsx'
import type { T3State, Tab } from './api.ts'
import { parseRoute, routeHref, type Route, type View } from './route.ts'
import { openSendWork } from './send-work.tsx'

type NavigationProps = {
  view: View
  repos: string[]
  waiting: number
  navigate: (route: Route) => void
  /** Send work shows only with T3 set up on the host, and waits while devchat can't be reached. */
  t3: T3State
  offline: boolean
  /** The page's content, main and the thread pane, which sits between the app bar and the bottom bar. */
  children: ReactNode
}

const phone = '(max-width: 800px)'

/** A channel and the tab it was last open on. */
type ChannelPlace = { repo: string | null; tab: Tab }

/** Where the bottom bar's channel is kept between visits, as its route. */
const lastChannelKey = 'devchat:last-channel'
const channelHref = (place: ChannelPlace) => routeHref({ view: { kind: 'channel', ...place, resolved: false }, thread: null })

/**
 * The channel kept from an earlier visit, or #global when none is kept, storage is blocked, or the
 * kept value can't be linked to again.
 */
function keptChannel(): ChannelPlace {
  try {
    const { view } = parseRoute(localStorage.getItem(lastChannelKey) ?? '')
    if (view.kind === 'channel') {
      const place = { repo: view.repo, tab: view.tab }
      // A repo with a lone surrogate parses, but encoding it back into a link throws a URIError.
      channelHref(place)
      return place
    }
  } catch {
    // Storage is blocked, as in some private windows, or the kept value is malformed: the bar starts from #global.
  }
  return { repo: null, tab: 'todos' }
}

/**
 * The app's navigation around its content. Wider screens show the sidebar. Phones show the app bar
 * (the view's name and search) on top and the bottom bar below the content: Needs you, the last
 * channel visited, and Channels, which opens the drawer that lists every view and channel. Send work,
 * the one way to start new work, stays in reach on every view: first in the sidebar, and last in the
 * bottom bar. From a channel it opens on that channel's repo.
 */
export function AppNavigation({ view, repos, waiting, navigate, t3, offline, children }: NavigationProps) {
  const [query, setQuery] = useState(view.kind === 'search' ? view.q : '')
  const [drawerOpen, setDrawerOpen] = useState(false)
  // The bottom bar's channel: the one in view, else the last one visited, kept across reloads; #global at first.
  const [lastChannel, setLastChannel] = useState(keptChannel)
  if (view.kind === 'channel' && (view.repo !== lastChannel.repo || view.tab !== lastChannel.tab)) {
    setLastChannel({ repo: view.repo, tab: view.tab })
  }
  const drawerBody = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const channels = useRef<HTMLButtonElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const focusOnSearch = useRef(false)
  const followedLink = useRef(false)

  useEffect(() => {
    try {
      localStorage.setItem(lastChannelKey, channelHref(lastChannel))
    } catch {
      // Storage is blocked: the bar remembers the channel until the page reloads.
    }
  }, [lastChannel])

  useEffect(() => {
    const width = matchMedia(phone)
    const onWidth = () => { if (!width.matches) setDrawerOpen(false) }
    width.addEventListener('change', onWidth)
    return () => width.removeEventListener('change', onWidth)
  }, [])

  // The drawer opens on its current row, centred, however it was opened: ui-sdk skips
  // `initialFocus` on a touch open, so the scroll lives here.
  useEffect(() => {
    if (!drawerOpen) return
    const frame = requestAnimationFrame(() => drawerBody.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'center' }))
    return () => cancelAnimationFrame(frame)
  }, [drawerOpen])

  function onSearch(event: FormEvent) {
    event.preventDefault()
    const q = query.trim()
    if (q) navigate({ view: { kind: 'search', q }, thread: null })
  }

  function showSearch() {
    if (search.current) search.current.focus()
    else {
      focusOnSearch.current = true
      navigate({ view: { kind: 'search', q: '' }, thread: null })
    }
  }

  function followLink(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (!(event.target instanceof Element) || !event.target.closest('a')) return
    followedLink.current = true
    setDrawerOpen(false)
  }

  const title = view.kind === 'channel' ? channelName(view.repo, repos)
    : view.kind === 'search' ? 'Search'
    : view.kind === 'not-found' ? 'Not found' : 'Needs you'
  const channelRoute = (repo: string | null): Route => ({
    view: { kind: 'channel', repo, tab: view.kind === 'channel' ? view.tab : 'todos', resolved: false },
    thread: null,
  })
  const sendWork = t3 === 'off' ? null : {
    disabled: offline,
    open: () => openSendWork(view.kind === 'channel' && view.repo ? { repo: view.repo } : {}),
  }
  const nav = (
    <>
      <nav className="navlist" aria-label="Views">
        <a href={routeHref({ view: { kind: 'needs-you' }, thread: null })} aria-current={view.kind === 'needs-you' ? 'page' : undefined}>
          Needs you{waiting > 0 && <span className="count">{waiting}</span>}
        </a>
      </nav>
      <nav className="navlist" aria-label="Channels">
        <span className="group-label">Channels</span>
        {[null, ...repos].map((repo) => (
          <a key={repo ?? '#global'} href={routeHref(channelRoute(repo))}
            aria-current={view.kind === 'channel' && view.repo === repo ? 'page' : undefined}>
            {channelName(repo, repos)}
          </a>
        ))}
      </nav>
    </>
  )
  const searchForm = (mobile: boolean) => (
    <form role="search" className={mobile ? 'search mobile-search' : 'search'} onSubmit={onSearch}>
      <Icon name="search" />
      <Input type="search" data-size="sm" aria-label="Search todos and work" placeholder="Search" value={query}
        onChange={(event) => setQuery(event.target.value)}
        ref={mobile ? (input) => {
          search.current = input
          if (input && focusOnSearch.current) {
            focusOnSearch.current = false
            input.focus()
          }
        } : undefined} />
    </form>
  )

  return (
    <Drawer side="start" open={drawerOpen} onOpenChange={(open) => {
      if (open) followedLink.current = false
      setDrawerOpen(open)
    }}>
      {/* On a phone the bottom bar's Channels opens the drawer, so the app bar has no Menu. */}
      <div className="appbar">
        <h1 ref={heading} tabIndex={-1}>{title}</h1>
        <button type="button" className="quiet-action" aria-label="Search" onClick={showSearch}><Icon name="search" /></button>
      </div>
      <DrawerBackdrop />
      <DrawerContent id="mobile-navigation" initialFocus={() => drawerBody.current?.querySelector<HTMLElement>('[aria-current="page"]')} finalFocus={() => followedLink.current ? heading.current : channels.current}>
        <header>
          <DrawerTitle>devchat</DrawerTitle>
          <DrawerClose aria-label="Close menu"><Icon name="close" /></DrawerClose>
        </header>
        <div ref={drawerBody} className="navigation drawer-body" onClick={followLink}>{nav}</div>
      </DrawerContent>
      {view.kind === 'search' && searchForm(true)}
      <aside className="sidebar navigation" aria-label="devchat">
        <p className="app-name">devchat</p>
        {sendWork && <Button className="sidebar-send" disabled={sendWork.disabled} onClick={sendWork.open}><Icon name="send" />Send work</Button>}
        {searchForm(false)}
        {nav}
      </aside>
      {children}
      {/* Phones only: one tap from the thumb to Needs you, the last channel, the drawer of channels, or Send work. */}
      <nav className="tabbar" aria-label="Switch view">
        {/* The name reads the count as words, after the visible label. */}
        <a href={routeHref({ view: { kind: 'needs-you' }, thread: null })} aria-current={view.kind === 'needs-you' ? 'page' : undefined}
          aria-label={waiting > 0 ? `Needs you, ${waiting} waiting` : undefined}>
          Needs you{waiting > 0 && <> <span className="count">{waiting}</span></>}
        </a>
        <a href={channelHref(lastChannel)}
          aria-current={view.kind === 'channel' ? 'page' : undefined}>
          <span className="tabbar-label">{channelName(lastChannel.repo, repos)}</span>
        </a>
        <DrawerTrigger ref={channels} aria-expanded={drawerOpen} aria-controls="mobile-navigation">Channels</DrawerTrigger>
        {sendWork && <button type="button" className="tabbar-send" disabled={sendWork.disabled} onClick={sendWork.open}><Icon name="send" />Send work</button>}
      </nav>
    </Drawer>
  )
}
