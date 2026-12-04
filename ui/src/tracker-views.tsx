import { Button } from '@ui-sdk/react/button'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useRef, type ReactNode } from 'react'
import { groupOf } from '../../src/shared/items.ts'
import { AnswerActions, openQuestion } from './answer-actions.tsx'
import type { NeedsYou, ThreadSummary } from './api.ts'
import { attachedName, byActivity, byOf, hasQuestion, itemName, readableName, repoName, waitingForAgent } from './format.ts'
import { Icon } from './icons.tsx'
import { MessageMarkdown } from './markdown.tsx'
import { PushControl } from './push-control.tsx'
import { boardRoute, routeHref, type BoardRoute, type Route, type TrackerView } from './route.ts'

const inProgress = ({ message }: ThreadSummary) => {
  const group = groupOf(message.labels)
  return group === 'in-progress' || group === 'blocked'
}
const hrefFor = (page: 'needs-you' | 'projects' | 'board' | 'project', repo: string | null = null) => routeHref({
  thread: null,
  view: page === 'project' ? { kind: 'tracker', page, repo, q: '' } : page === 'board' ? boardRoute : { kind: 'tracker', page },
})

export function TrackerNavigation({ view, repos, waiting, offline, capture, boardItems, children }: {
  view: TrackerView; repos: string[]; waiting: number; offline: boolean; capture: () => void; boardItems: ThreadSummary[] | undefined; children: ReactNode
}) {
  const counts = new Map<string, number>()
  for (const { message } of boardItems ?? []) {
    if (groupOf(message.labels) === 'done') continue
    const repo = message.labels.repo?.toLowerCase() ?? ''
    counts.set(repo, (counts.get(repo) ?? 0) + 1)
  }
  const countAt = (repo: string) => {
    const count = counts.get(repo)
    return count ? <span className="count">{count}</span> : null
  }
  const pageLink = (page: 'needs-you' | 'board' | 'projects', label: string) => (
    <a href={hrefFor(page)} aria-current={view.page === page || (page === 'board' && view.page === 'list') || (page === 'projects' && view.page === 'project') ? 'page' : undefined}>
      {label}{page === 'needs-you' && waiting > 0 && <span className="count">{waiting}</span>}
    </a>
  )
  return (
    <>
      <aside className="sidebar navigation" aria-label="devchat">
        <p className="app-name">devchat</p>
        <Button className="sidebar-send" disabled={offline} onClick={capture}><Icon name="plus" />New item</Button>
        <nav className="navlist" aria-label="Views">
          {pageLink('needs-you', 'Needs you')}
          {pageLink('board', 'Board')}
          <a href={hrefFor('project')} aria-current={view.page === 'project' && view.repo === null ? 'page' : undefined}>Inbox{countAt('')}</a>
        </nav>
        {repos.length > 0 && <nav className="navlist" aria-label="Projects">
          <span className="group-label">Projects</span>
          {repos.map((repo) => <a key={repo} href={hrefFor('project', repo)}
            aria-current={view.page === 'project' && view.repo === repo ? 'page' : undefined}>{repoName(repo, repos)}{countAt(repo)}</a>)}
        </nav>}
      </aside>
      {children}
      <nav className="tabbar tracker-tabs" aria-label="Switch view">
        {pageLink('needs-you', 'Needs you')}
        {pageLink('board', 'Board')}
        {pageLink('projects', 'Projects')}
        <button className="tracker-new" type="button" aria-label="New item" disabled={offline} onClick={capture}><Icon name="plus" /></button>
      </nav>
    </>
  )
}

export function TrackerList({ view, route, threads, questions, repos, offline, capture, navigate, onSaved }: {
  view: Exclude<TrackerView, BoardRoute>; route: Route; threads: ThreadSummary[] | undefined; questions: NeedsYou | undefined
  repos: string[]; offline: boolean; capture: () => void; navigate: (route: Route) => void; onSaved: (message: string) => Promise<void>
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const lastAnswer = useRef<string | null>(null)
  const open = questions?.open.filter(({ message }) => message.channel === 'work' && hasQuestion({ message }))
  useEffect(() => {
    if (lastAnswer.current && !open?.some(({ message }) => message.labels.turn === lastAnswer.current)) {
      heading.current?.focus()
      lastAnswer.current = null
    }
  }, [open])

  const title = view.page === 'project' ? view.repo ?? 'Inbox'
    : view.page === 'projects' ? 'Projects' : 'Needs you'
  const itemHref = (rid: string) => routeHref({ view, thread: rid })

  function rows(items: ThreadSummary[]) {
    return <ul className="item-rows">{items.map(({ message }) => {
      const rid = message.labels.rid
      if (!rid) return null
      const group = groupOf(message.labels)
      const machine = attachedName(message.labels)
      return <li key={rid}>
        <a href={itemHref(rid)} aria-current={route.thread === rid ? 'true' : undefined}>{itemName(message)}</a>
        <div className="item-meta">
          {(group === 'in-progress' || group === 'blocked') && <span>{machine ?? 'No thread'}</span>}
          {group === 'blocked' && <span>Blocked</span>}
          {hasQuestion({ message }) && group !== 'blocked' && <span>Question</span>}
        </div>
      </li>
    })}</ul>
  }

  function section(label: string, items: ThreadSummary[]) {
    return items.length > 0 && <section className="item-group">
      <h2>{label} <span>{items.length}</span></h2>
      {rows(items)}
    </section>
  }

  const ordered = threads?.slice().sort(byActivity)
  const projectAsked = ordered?.filter(hasQuestion) ?? []
  const other = ordered?.filter((item) => !hasQuestion(item)) ?? []
  const done = other.filter(({ message }) => groupOf(message.labels) === 'done')

  return (
    <div className="tracker-list">
      <header className="tracker-heading">
        <h1 ref={heading} tabIndex={-1}>{title}</h1>
        {view.page === 'project' && <Button type="button" data-variant="secondary" disabled={offline} onClick={capture}>Capture</Button>}
      </header>
      {view.page === 'project' && <>
        <form role="search" className="search item-search" key={view.q} onSubmit={(event) => {
          event.preventDefault()
          const q = String(new FormData(event.currentTarget).get('q') ?? '').trim()
          navigate({ view: { ...view, q }, thread: null })
        }}>
          <Icon name="search" />
          <Input type="search" name="q" aria-label="Search items" placeholder="Search items" defaultValue={view.q} maxLength={200} />
          {view.q && <a href={hrefFor('project', view.repo)}>Clear</a>}
        </form>
        {ordered?.length === 0 && <p className="item-meta">{view.q ? 'No matching items.' : 'No items yet.'}</p>}
        {section('Needs you', projectAsked)}
        {section('In progress', other.filter(inProgress))}
        {section('Planned', other.filter(({ message }) => groupOf(message.labels) === 'planned'))}
        {done.length > 0 && <details className="item-group item-done"><summary>Done <span>{done.length}</span></summary>{rows(done)}</details>}
      </>}
      {view.page === 'project' && !threads && <p role="status">Loading items…</p>}
      {view.page === 'projects' && <ul className="item-rows">
        <li><a href={hrefFor('project')}>Inbox</a></li>
        {repos.map((repo) => <li key={repo}><a href={hrefFor('project', repo)}>{repoName(repo, repos)}</a></li>)}
      </ul>}
      {view.page === 'needs-you' && <>
        <PushControl offline={offline} refreshed={questions} />
        {!questions && <p role="status">Loading questions…</p>}
        {open?.length === 0 && <p className="item-meta">Nothing needs you.</p>}
        {open && open.length > 0 && <ul className="question-list" aria-label="Open questions">
          {open.slice().sort(byActivity).map((item) => {
            const { message } = item
            const root = message.labels.rid
            const question = openQuestion(item)
            if (!root || !question) return null
            return <li key={root} className="item-question">
              <a href={itemHref(root)}>{itemName(message)}</a>
              <p className="item-meta">
                <span>{message.labels.repo ?? 'Inbox'}</span>
                {item.turn && <span>{readableName(byOf(item.turn))}</span>}
              </p>
              <div className="msg-body"><MessageMarkdown text={question.text} /></div>
              <AnswerActions key={question.rid} root={root} question={question.rid} text={question.text} href={itemHref(root)}
                offline={offline} nameQuestion={open.length > 1} onAnswered={() => {
                  lastAnswer.current = question.rid
                  void onSaved('Answered')
                }} />
            </li>
          })}
        </ul>}
        {questions && <a className="item-waiting" href={hrefFor('board')}>
          Waiting on agents: {questions.answered.filter(({ message }) => message.channel === 'work').filter(({ message, turn }) => waitingForAgent(message, turn)).length}
        </a>}
      </>}
    </div>
  )
}
