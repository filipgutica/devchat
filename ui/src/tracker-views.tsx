import { Button } from '@ui-sdk/react/button'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useRef, type ReactNode } from 'react'
import { groupOf, itemParts } from '../../src/shared/items.ts'
import { AnswerActions, openQuestion } from './answer-actions.tsx'
import type { Message, NeedsYou, ThreadSummary } from './api.ts'
import { attachedName, byOf, readableName, waitingForAgent, when } from './format.ts'
import { Icon } from './icons.tsx'
import { MessageMarkdown } from './markdown.tsx'
import { PushControl } from './push-control.tsx'
import { routeHref, type Route, type TrackerView } from './route.ts'

const itemName = ({ labels, text }: Message) => labels.name ?? itemParts(text).name
const activityAt = ({ message, last }: Pick<ThreadSummary, 'message' | 'last'>) => last?.createdAt ?? message.createdAt
const byActivity = (a: ThreadSummary, b: ThreadSummary) => activityAt(b).localeCompare(activityAt(a))

const inProgress = ({ message }: ThreadSummary) => {
  const group = groupOf(message.labels)
  return group === 'in-progress' || group === 'blocked'
}
const needsYou = ({ message }: Pick<ThreadSummary, 'message'>) => message.labels.ask === 'open'
const repoName = (repo: string, repos: string[]) => {
  const name = repo.split('/')[1] ?? repo
  return repos.some((other) => other !== repo && other.split('/')[1] === name) ? repo : name
}
const hrefFor = (page: TrackerView['page'], repo: string | null = null) => routeHref({
  thread: null,
  view: page === 'project' ? { kind: 'tracker', page, repo, q: '' } : { kind: 'tracker', page },
})

export function TrackerNavigation({ view, repos, waiting, offline, capture, children }: {
  view: TrackerView; repos: string[]; waiting: number; offline: boolean; capture: () => void; children: ReactNode
}) {
  const pageLink = (page: 'needs-you' | 'in-progress' | 'projects', label: string) => (
    <a href={hrefFor(page)} aria-current={view.page === page || (page === 'projects' && view.page === 'project') ? 'page' : undefined}>
      {label}{page === 'needs-you' && waiting > 0 && <span className="count">{waiting}</span>}
    </a>
  )
  return (
    <>
      <aside className="sidebar navigation" aria-label="devchat">
        <p className="app-name">devchat</p>
        <Button className="sidebar-send" disabled={offline} onClick={capture}>New item</Button>
        <nav className="navlist" aria-label="Views">
          {pageLink('needs-you', 'Needs you')}
          {pageLink('in-progress', 'In progress')}
          <a href={hrefFor('project')} aria-current={view.page === 'project' && view.repo === null ? 'page' : undefined}>Inbox</a>
        </nav>
        {repos.length > 0 && <nav className="navlist" aria-label="Projects">
          <span className="group-label">Projects</span>
          {repos.map((repo) => <a key={repo} href={hrefFor('project', repo)}
            aria-current={view.page === 'project' && view.repo === repo ? 'page' : undefined}>{repoName(repo, repos)}</a>)}
        </nav>}
      </aside>
      {children}
      <nav className="tabbar tracker-tabs" aria-label="Switch view">
        {pageLink('needs-you', 'Needs you')}
        {pageLink('in-progress', 'In progress')}
        {pageLink('projects', 'Projects')}
        <button className="tracker-new" type="button" aria-label="New item" disabled={offline} onClick={capture}><Icon name="plus" /></button>
      </nav>
    </>
  )
}

export function TrackerList({ view, route, threads, questions, repos, offline, capture, navigate, onSaved }: {
  view: TrackerView; route: Route; threads: ThreadSummary[] | undefined; questions: NeedsYou | undefined
  repos: string[]; offline: boolean; capture: () => void; navigate: (route: Route) => void; onSaved: (message: string) => Promise<void>
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const lastAnswer = useRef<string | null>(null)
  const open = questions?.open.filter(({ message }) => message.channel === 'work' && needsYou({ message }))
  useEffect(() => {
    if (lastAnswer.current && !open?.some(({ message }) => message.labels.turn === lastAnswer.current)) {
      heading.current?.focus()
      lastAnswer.current = null
    }
  }, [open])

  const title = view.page === 'project' ? view.repo ?? 'Inbox'
    : view.page === 'in-progress' ? 'In progress'
    : view.page === 'projects' ? 'Projects' : 'Needs you'
  const itemHref = (rid: string) => routeHref({ view, thread: rid })

  function rows(items: ThreadSummary[], active = false) {
    return <ul className="item-rows">{items.map(({ message, last }) => {
      const rid = message.labels.rid
      if (!rid) return null
      const group = groupOf(message.labels)
      const machine = attachedName(message.labels)
      return <li key={rid}>
        <a href={itemHref(rid)} aria-current={route.thread === rid ? 'true' : undefined}>{itemName(message)}</a>
        <div className="item-meta">
          {active && <span>{message.labels.repo ?? 'Inbox'}</span>}
          {(active || group === 'in-progress' || group === 'blocked') && <span>{machine ?? 'No thread'}</span>}
          {group === 'blocked' && <span>Blocked</span>}
          {needsYou({ message }) && group !== 'blocked' && <span>Question</span>}
          {active && <time dateTime={activityAt({ message, last })}>{when(last?.createdAt ?? message.createdAt)}</time>}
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
  const projectAsked = ordered?.filter(needsYou) ?? []
  const other = ordered?.filter((item) => !needsYou(item)) ?? []
  const done = other.filter(({ message }) => groupOf(message.labels) === 'done')
  const active = view.page === 'in-progress' ? ordered?.filter(inProgress) : undefined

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
      {(view.page === 'project' || view.page === 'in-progress') && !threads && <p role="status">Loading items…</p>}
      {active && (
        active.length ? rows(active, true) : <p className="item-meta">No items in progress.</p>
      )}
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
        {questions && <a className="item-waiting" href={hrefFor('in-progress')}>
          Waiting on agents: {questions.answered.filter(({ message }) => message.channel === 'work').filter(({ message, turn }) => waitingForAgent(message, turn)).length}
        </a>}
      </>}
    </div>
  )
}
