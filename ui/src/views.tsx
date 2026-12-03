import { Button } from '@ui-sdk/react/button'
import { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab } from '@ui-sdk/react/tabs'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AnswerActions, openQuestion, yesButtonId } from './answer-actions.tsx'
import type { NeedsYou, T3State, Tab, ThreadSummary } from './api.ts'
import { Composer } from './composer.tsx'
import { messageHint } from './delivery.tsx'
import { channelName } from './format.ts'
import { Icon } from './icons.tsx'
import { MessageStream } from './message.tsx'
import { PushControl } from './push-control.tsx'
import { routeHref, type Route, type View } from './route.ts'
import { openSendWork } from './send-work.tsx'
import { byTime, ChannelRow, threadItem, type RowMode } from './rows.tsx'

type Shared = {
  route: Route
  repos: string[]
  navigate: (route: Route) => void
  /** The coordinator's state, which each message's delivery line and a message composer's hint follow. */
  t3: T3State
}

/** The rows of a list of threads, each linking to its thread in this view. */
function ThreadList({ label, threads, mode, route, repos, actions }: Shared & { label: string; threads: ThreadSummary[]; mode: RowMode; actions?: (summary: ThreadSummary, href: string) => ReactNode }) {
  const items = threads.map((summary) => {
    const rid = summary.message.labels.rid ?? ''
    const href = routeHref({ view: route.view, thread: rid })
    return threadItem({ summary, mode, repos, href, current: route.thread === rid, actions: actions?.(summary, href) })
  }).sort(byTime)
  return <MessageStream label={label} items={items} />
}

/**
 * Needs you (§12): open questions and blocked items, then the threads the user answered, which wait
 * for an agent. With no open question, its foot is a composer that writes to the coordinator. When
 * the host sends push notifications, Turn on notifications leads the list (§14).
 */
export function NeedsYouView({ data, offline, onSaved, ...shared }: Shared & {
  data: NeedsYou | undefined
  offline: boolean
  onSaved: (announcement: string) => Promise<void>
}) {
  const answeredSummary = useRef<HTMLElement>(null)
  const [focusAfterAnswer, setFocusAfterAnswer] = useState<{ question: string; next: string[] } | null>(null)
  const questions = (data?.open ?? []).flatMap((summary) => openQuestion(summary) ?? [])
    .sort((a, b) => a.at.localeCompare(b.at))
  const answered = data?.answered.length ?? 0

  useLayoutEffect(() => {
    if (!focusAfterAnswer || questions.some(({ rid }) => rid === focusAfterAnswer.question)) return
    const next = focusAfterAnswer.next.find((rid) => questions.some((question) => question.rid === rid))
    const button = next ? document.getElementById(yesButtonId(next)) : null
    const destination = button ?? answeredSummary.current
    destination?.focus()
    setFocusAfterAnswer(null)
  }, [focusAfterAnswer, questions])

  function actions(summary: ThreadSummary, href: string) {
    const question = openQuestion(summary)
    const root = summary.message.labels.rid
    if (!question || !root) return null
    const { rid, text } = question
    return (
      <AnswerActions key={rid} root={root} question={rid} text={text} href={href}
        nameQuestion={questions.length > 1} offline={offline} onAnswered={() => {
          const index = questions.findIndex((question) => question.rid === rid)
          const next = questions.slice(index + 1).map(({ rid }) => rid)
          setFocusAfterAnswer({ question: rid, next })
          void onSaved('Answered')
        }} />
    )
  }

  return (
    <>
      <header className="toolbar view-heading"><h1>Needs you</h1></header>
      <div className="view-body">
        <PushControl offline={offline} refreshed={data} />
        {!data && <p className="quiet">Loading…</p>}
        {data && data.open.length === 0 && (
          <p className="quiet">Nothing needs you. Agents ask here when they need an answer. You can also message the coordinator.</p>
        )}
        {data && data.open.length > 0 && <ThreadList {...shared} label="Needs you" threads={data.open} mode="needs-you" actions={actions} />}
        {data && answered > 0 && (
          <details className="answered">
            <summary ref={answeredSummary}>You answered {answered} · waiting for {answered === 1 ? 'the agent' : 'the agents'}</summary>
            <ThreadList {...shared} label="You answered" threads={data.answered} mode="answered" />
          </details>
        )}
      </div>
      {data && data.open.length === 0 && (
        <div className="view-foot">
          <Composer storeKey="needs-you:coordinator" label="Message the coordinator" hint={messageHint(shared.t3)} offline={offline}
            onSaved={() => onSaved('Saved to the board')} toDraft={(text) => ({ kind: 'msg', text })} />
        </div>
      )}
    </>
  )
}

type ChannelViewProps = Shared & {
  view: Extract<View, { kind: 'channel' }>
  /** The list as last read for this view; undefined while it loads. */
  threads: ThreadSummary[] | undefined
  offline: boolean
  onSaved: (announcement: string) => Promise<void>
}

/**
 * A channel (§12): #global or one repo, with its Todos and Work tabs. Resolved threads stay hidden
 * until "Show resolved" lists them, and the composer adds a todo or work item to the tab in view.
 */
export function ChannelView({ view, threads, offline, onSaved, ...shared }: ChannelViewProps) {
  const { navigate, route, repos, t3 } = shared
  const name = channelName(view.repo, repos)
  const body = useRef<HTMLDivElement>(null)
  const storeKey = `channel:${view.repo ?? ''}:${view.tab}`
  const setView = (change: Partial<typeof view>) => navigate({ view: { ...view, ...change }, thread: route.thread })

  // Show the newest items next to the composer when the list changes.
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = body.current.scrollHeight
  }, [threads?.length, view.tab, view.resolved])


  const list = (tab: Tab) => {
    if (tab !== view.tab) return null
    const itemName = tab === 'messages' ? 'messages' : tab === 'todos' ? 'todos' : 'work items'
    const state = view.resolved ? 'resolved' : 'open'
    const resolvedHref = routeHref({ view: { ...view, resolved: !view.resolved }, thread: route.thread })
    return (
      <>
        {!threads ? <p className="quiet">Loading…</p> : threads.length === 0
          ? <p className="quiet">No {state} {itemName} in {name}.</p>
          // Messages read as a conversation; todos and work items as one-line rows.
          : tab === 'messages' ? <ThreadList {...shared} label={`${view.resolved ? 'Resolved' : 'Open'} messages in ${name}`} threads={threads} mode="messages" />
          : (
            <ul className="rows" aria-label={`${view.resolved ? 'Resolved' : 'Open'} ${itemName} in ${name}`}>
              {threads.slice().sort((a, b) => a.message.createdAt.localeCompare(b.message.createdAt)).map((summary) => {
                const rid = summary.message.labels.rid ?? ''
                return <ChannelRow key={summary.message.id} summary={summary}
                  href={routeHref({ view, thread: rid })} current={route.thread === rid} />
              })}
            </ul>
          )}
        <p className="row-more"><a href={resolvedHref}>{view.resolved ? 'Show open' : 'Show resolved'}</a></p>
      </>
    )
  }

  return (
    <Tabs className="view" value={view.tab} onValueChange={(tab) => tab && setView({ tab: tab === 'work' || tab === 'messages' ? tab : 'todos' })}>
      <header className="toolbar">
        <h1>{name}</h1>
        <TabsList aria-label={`${name} lists`} data-size="sm">
          <TabsIndicator />
          <TabsTab value="messages">Messages</TabsTab>
          <TabsTab value="todos">Todos</TabsTab>
          <TabsTab value="work">Work</TabsTab>
        </TabsList>
      </header>
      <div className="view-body" ref={body}>
        <TabsPanel value="messages">{list('messages')}</TabsPanel>
        <TabsPanel value="todos">{list('todos')}</TabsPanel>
        <TabsPanel value="work">{list('work')}</TabsPanel>
      </div>
      <div className="view-foot">
        {/* Each repo and tab keeps its own draft and unconfirmed write. */}
        {view.tab === 'messages'
          // Send work takes the new-message composer's place (hub plan §3.4): it starts a T3 thread.
          ? <SendWorkBar t3={t3} offline={offline} repo={view.repo} />
          : <Composer key={storeKey} storeKey={storeKey} label={`New ${view.tab === 'todos' ? 'todo' : 'work item'} in ${name}`} offline={offline}
            onSaved={() => onSaved('Saved to the board')}
            toDraft={(text) => ({ kind: view.tab === 'todos' ? 'todo' : 'work', text, ...(view.repo ? { repo: view.repo } : {}) })} />}
      </div>
    </Tabs>
  )
}

/**
 * Messages' foot: Send work, which opens the sheet in this channel's repo, and what it does. With T3
 * off it says why it can't, and stays visible, so the place of the old composer is never empty.
 */
function SendWorkBar({ t3, offline, repo }: { t3: Shared['t3']; offline: boolean; repo: string | null }) {
  const off = t3 === 'off'
  return (
    <div className="send-work-bar">
      <Button disabled={off || offline} onClick={() => openSendWork(repo ? { repo } : {})}>
        <Icon name="send" />Send work
      </Button>
      <p>{off ? 'Send work needs T3 Code: connect T3 on the host to start threads from here.' : 'Start a T3 thread on one of your machines. Its answer comes back here.'}</p>
    </div>
  )
}

/** A link this page can't read. */
export function NotFoundView() {
  return (
    <>
      <header className="toolbar view-heading"><h1>Not found</h1></header>
      <div className="view-body">
        <p className="quiet">This link doesn't name a devchat view. <a href={routeHref({ view: { kind: 'needs-you' }, thread: null })}>Go to Needs you</a></p>
      </div>
    </>
  )
}

/** Search (§12): the board's text filter over todos and work, resolved threads included. */
export function SearchView({ q, threads, ...shared }: Shared & { q: string; threads: ThreadSummary[] | undefined }) {
  return (
    <>
      <header className="toolbar view-heading"><h1>Search</h1></header>
      <div className="view-body">
        {!q && <p className="quiet">Type in the search field to find todos and work items, resolved ones included.</p>}
        {q && !threads && <p className="quiet">Searching…</p>}
        {q && threads && (
          <>
            <p className="quiet" role="status">
              {threads.length === 0 ? `Nothing matches “${q}”.` : `${threads.length === 1 ? '1 thread matches' : `${threads.length} threads match`} “${q}”.`}
            </p>
            {threads.length > 0 && <ThreadList {...shared} label={`Results for ${q}`} threads={threads} mode="search" />}
          </>
        )}
      </div>
    </>
  )
}
