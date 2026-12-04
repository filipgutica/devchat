import { Button } from '@ui-sdk/react/button'
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from '@ui-sdk/react/segmented-control'
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { attachmentOf, groupOf, itemGroups, type ItemGroup } from '../../src/shared/items.ts'
import { readThread, type Message, type ThreadSummary } from './api.ts'
import { DesktopBoardFilters, filterCount, PhoneBoardFilters, useBoardSearch } from './board-filters.tsx'
import { activityAt, attachedName, byActivity, hasQuestion, itemName, repoName } from './format.ts'
import { Icon } from './icons.tsx'
import { threadRefs } from './refs.tsx'
import { emptyBoardFilters, routeHref, type BoardFilters, type BoardRoute, type Route } from './route.ts'
import './board.css'

const groupNames: Record<ItemGroup, string> = { planned: 'Planned', 'in-progress': 'In progress', blocked: 'Blocked', done: 'Done' }
const dayMs = 86_400_000
const projectOf = (message: Message) => message.labels.repo?.toLowerCase() ?? ''
const machineOf = (message: Message) => {
  const attachment = attachmentOf(message.labels)
  return attachment?.machine ?? attachment?.env
}
const isClosure = (post: Message | null) => post?.labels.kind === 'done' || post?.labels.kind === 'drop'

function filterItems(items: ThreadSummary[], { project, machine }: BoardFilters) {
  return items.filter(({ message }) =>
    (project === null || projectOf(message) === project) &&
    (machine === null || (machine ? machineOf(message)?.toLowerCase() === machine : !attachmentOf(message.labels))),
  )
}

function age(date: string, now: number) {
  const elapsed = Math.max(0, now - Date.parse(date))
  if (elapsed < 3_600_000) return '<1h'
  if (elapsed < dayMs) return `${Math.floor(elapsed / 3_600_000)}h`
  if (elapsed < 7 * dayMs) return `${Math.floor(elapsed / dayMs)}d`
  if (elapsed < 30 * dayMs) return `${Math.floor(elapsed / (7 * dayMs))}w`
  return `${Math.floor(elapsed / (30 * dayMs))}mo`
}

type Closure = { lastId: string; date: string }

/** A later comment, edit or PR can leave an item Done without changing when it finished. */
function useClosures(inventory: ThreadSummary[] | undefined, cutoff: number) {
  const [result, setResult] = useState<{ dates: Map<string, Closure>; failed: boolean }>(() => ({ dates: new Map(), failed: false }))
  useEffect(() => {
    if (!inventory) return
    const unknown = inventory.filter(({ message, last }) => {
      const rid = message.labels.rid
      return rid && groupOf(message.labels) === 'done' && last && !isClosure(last) &&
        Date.parse(last.createdAt) >= cutoff && result.dates.get(rid)?.lastId !== last.id
    })
    if (!unknown.length) return
    let current = true
    void Promise.allSettled(unknown.map(async ({ message, last }) => {
      const rid = message.labels.rid!
      const thread = await readThread(rid)
      const closed = thread?.replies.filter((reply) => !reply.deleted && isClosure(reply)).at(-1)
      return [rid, { lastId: last!.id, date: closed?.createdAt ?? message.createdAt }] as const
    })).then((reads) => {
      if (!current) return
      setResult((previous) => {
        const dates = new Map(previous.dates)
        for (const read of reads) if (read.status === 'fulfilled') dates.set(...read.value)
        return { dates, failed: reads.some((read) => read.status === 'rejected') }
      })
    })
    return () => { current = false }
    // The cache is read when the next inventory arrives. A failed read retries on the next poll.
  }, [inventory, cutoff])
  return result
}

function BoardSwitch<T extends string>({ label, value, options, onChange, className = '', iconsOnly }: {
  label: string; value: T; options: { value: T; label: string; icon?: 'list' | 'board' }[]
  onChange: (value: T) => void; className?: string; iconsOnly?: boolean
}) {
  return (
    <SegmentedControl aria-label={label} className={className} data-size="sm" data-icon-only={iconsOnly ? '' : undefined}
      value={value} onValueChange={(next) => { if (next !== null) onChange(next) }}>
      <SegmentedControlIndicator />
      {options.map((option) => <SegmentedControlItem key={option.value} value={option.value}
        aria-label={iconsOnly ? option.label : undefined} title={iconsOnly ? option.label : undefined}>
        {option.icon && <Icon name={option.icon} />}
        {!iconsOnly && option.label}
      </SegmentedControlItem>)}
    </SegmentedControl>
  )
}

const viewOptions = [
  { value: 'list', label: 'List', icon: 'list' },
  { value: 'board', label: 'Board', icon: 'board' },
] satisfies { value: BoardRoute['page']; label: string; icon: 'list' | 'board' }[]

const listGroups = [{ value: 'status', label: 'Status' }, { value: 'project', label: 'Project' }] satisfies
  { value: BoardRoute['group']; label: string }[]

export function BoardView({ view, thread, threads, navigate }: {
  view: BoardRoute; thread: string | null; threads: ThreadSummary[] | undefined; navigate: (route: Route) => void
}) {
  const { filters } = view
  const now = useMemo(() => Date.now(), [threads])
  const cutoff = now - 7 * dayMs
  const closures = useClosures(view.page === 'board' && !view.allDone ? threads : undefined, cutoff)
  const matching = useBoardSearch(filters.q, threads)
  const items = matching?.threads && filterItems(matching.threads, filters).sort(byActivity)
  const repos = [...new Set((threads ?? []).map(({ message }) => projectOf(message)).filter(Boolean))].sort()
  if (filters.project && !repos.includes(filters.project)) repos.push(filters.project)
  const projects = [{ value: '', name: 'Inbox' }, ...repos.map((repo) => ({ value: repo, name: repoName(repo, repos) }))]
  const machineNames = new Map<string, string>()
  for (const { message } of threads ?? []) {
    const name = machineOf(message)
    if (name) machineNames.set(name.toLowerCase(), name)
  }
  if (filters.machine && !machineNames.has(filters.machine)) machineNames.set(filters.machine, filters.machine)
  const machines = [...machineNames].sort(([a], [b]) => a.localeCompare(b)).map(([value, name]) => ({ value, name }))
  machines.push({ value: '', name: 'No thread' })
  const fields = { projects, machines }
  const projectLabel = (repo: string | null) => repo ? repoName(repo, repos) : repo === '' ? 'Inbox' : 'All work'
  const count = filterCount(filters)
  const scope = [filters.project === null ? '' : projectLabel(filters.project), filters.machine === null ? '' : filters.machine ? machineNames.get(filters.machine) : 'No thread',
    filters.q ? `“${filters.q}”` : ''].filter(Boolean).join(' · ')
  const change = (next: BoardRoute) => navigate({ view: next, thread: null })
  const itemLink = (message: Message) => routeHref({ view, thread: message.labels.rid ?? null })
  const selectView = (page: BoardRoute['page']) => change({ ...view, page })
  const selected = items?.filter(({ message }) => groupOf(message.labels) === view.column).length ?? 0
  const list = view.page === 'list'

  function doneAt({ message, last }: ThreadSummary) {
    if (last && isClosure(last)) return last.createdAt
    const known = closures.dates.get(message.labels.rid ?? '')
    return known?.lastId === last?.id ? known?.date ?? message.createdAt : message.createdAt
  }

  function itemAnchor(message: Message) {
    return <a href={itemLink(message)} aria-current={thread === message.labels.rid ? 'true' : undefined}>{itemName(message)}</a>
  }

  function cards(group: ItemGroup, groupItems: ThreadSummary[]) {
    if (group === 'done' && !view.allDone) groupItems = groupItems
      .filter((item) => Date.parse(doneAt(item)) >= cutoff).sort((a, b) => doneAt(b).localeCompare(doneAt(a)))
    return groupItems.length ? <ul className="board-cards">{groupItems.map((item) => {
      const { message } = item
      const date = group === 'done' ? doneAt(item) : activityAt(item)
      const machine = group === 'done' ? null : attachedName(message.labels)
      const prs = threadRefs(message).filter(({ key }) => key.startsWith('pr.'))
      return <li key={message.id}>
        <a href={itemLink(message)} aria-current={thread === message.labels.rid ? 'true' : undefined}>
          <span className="board-card-title">{itemName(message)}</span>
          <span className="board-card-meta">
            {hasQuestion(item) && <span className="board-question">Question</span>}
            {filters.project === null && <span className="board-card-project">{projectLabel(projectOf(message))}</span>}
            {machine ?? <time dateTime={date}>{age(date, now)}</time>}
            {prs.map(({ key, text }) => <span className="board-pr" key={key}><Icon name="pr" />{text.replace(/^PR /, '')}</span>)}
          </span>
        </a>
      </li>
    })}</ul> : <p className="board-empty">{group === 'done' && !view.allDone ? 'Nothing done in the last 7 days.' : 'No items.'}</p>
  }

  function rows(groupItems: ThreadSummary[]) {
    return <ul className="board-rows">{groupItems.map((item) => {
      const { message } = item
      const group = groupOf(message.labels)
      const question = hasQuestion(item)
      const machine = group === 'in-progress' ? attachedName(message.labels) : null
      const [name, harness] = machine?.split(' · ', 2) ?? []
      const date = group === 'done' ? doneAt(item) : activityAt(item)
      return <li key={message.id}>
        <StatusDot group={question ? 'blocked' : group}>
          {question ? `${groupNames[group]}, needs you` : groupNames[group]}
        </StatusDot>
        {itemAnchor(message)}
        <span className="board-row-fact">
          {question ? <span className="board-question">Question</span>
            : name ? <>{name}{harness && <span className="board-harness"> · {harness}</span>}</>
            : <time dateTime={date}>{age(date, now)}</time>}
        </span>
      </li>
    })}</ul>
  }

  function listByProject(found: ThreadSummary[]) {
    const byProject = new Map<string, ThreadSummary[]>()
    const done: ThreadSummary[] = []
    for (const item of found) {
      if (groupOf(item.message.labels) === 'done') done.push(item)
      else {
        const repo = projectOf(item.message)
        const group = byProject.get(repo) ?? []
        group.push(item)
        byProject.set(repo, group)
      }
    }
    const groups = [...byProject].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    return <>
      {groups.map(([repo, group], index) => {
        const asking = group.filter(hasQuestion)
        const started = group.filter((item) => !hasQuestion(item) && groupOf(item.message.labels) === 'in-progress')
        const planned = group.filter((item) => !hasQuestion(item) && groupOf(item.message.labels) !== 'in-progress')
        return <ProjectRows key={repo} label={projectLabel(repo)} open={index < 3}
          tally={[asking.length ? `${asking.length} ${asking.length === 1 ? 'needs' : 'need'} you` : '', started.length ? `${started.length} in progress` : ''].filter(Boolean).join(' · ')}
          mix={[asking.length, started.length, planned.length]} items={[...asking, ...started, ...planned]} rows={rows} />
      })}
      {done.length > 0 && <ProjectRows label="Done" items={done} rows={rows} />}
    </>
  }

  return (
    <div className="board-layout">
      <header className="appbar board-appbar">
        <h1>Board</h1>
        <PhoneBoardFilters filters={filters} fields={fields} inventory={threads}
          count={(candidates, draft) => filterItems(candidates, draft).length} onApply={(next) => change({ ...view, filters: next })} />
      </header>
      <div className={list ? 'board-body board-list' : 'board-body'}>
        <header className="board-heading">
          <h1>{projectLabel(filters.project)}</h1>
          <BoardSwitch label="View" value={view.page} options={viewOptions} onChange={selectView} />
        </header>
        <DesktopBoardFilters view={view} fields={fields} onChange={change} />
        {count > 0 && <p className="board-filter-note">Showing {scope}. <a href={routeHref({ view: { ...view, filters: emptyBoardFilters }, thread: null })}>Clear</a></p>}
        <div className="board-phone-tools">
          {!list && <BoardSwitch label="Column" className="board-column-switch" value={view.column}
            options={itemGroups.map((value) => ({ value, label: groupNames[value] }))}
            onChange={(column) => change({ ...view, column })} />}
          <div className="board-phone-row">
            {list ? <BoardSwitch label="Group by" value={view.group} options={listGroups} onChange={(group) => change({ ...view, group })} />
              : <p><strong>{selected}</strong> {groupNames[view.column].toLowerCase()} · {filters.project === null ? 'all projects' : projectLabel(filters.project)}</p>}
            <BoardSwitch label="View" value={view.page} options={viewOptions} onChange={selectView} iconsOnly />
          </div>
        </div>
        {matching?.error && <p role="alert" className="board-empty">{matching.error}</p>}
        {!list && closures.failed && <p role="status" className="board-empty">Some completion dates couldn’t load. Open all Done items to see them.</p>}
        {!items && !matching?.error && <p className="board-empty" role="status">Loading items…</p>}
        {items && (list
          ? items.length === 0 ? <p className="board-empty">No matching items.</p>
            : view.group === 'project' ? listByProject(items)
            : itemGroups.map((group) => {
              const found = items.filter(({ message }) => groupOf(message.labels) === group)
              return found.length > 0 && <section className="board-status-group" key={group} aria-label={groupNames[group]}>
                <h2><StatusDot group={group} />{groupNames[group]} <span className="board-count">{found.length}</span></h2>
                {rows(found)}
              </section>
            })
          : <div className="board-columns">{itemGroups.map((group) => {
            const found = items.filter(({ message }) => groupOf(message.labels) === group)
            return <section className="board-column" key={group} data-current={view.column === group ? '' : undefined} aria-label={groupNames[group]}>
              <h2><StatusDot group={group} />{groupNames[group]} <span className="board-count">{found.length}</span></h2>
              {cards(group, found)}
              {group === 'done' && found.length > 0 && <div className="board-all-done">
                <a href={routeHref({ view: { ...view, column: 'done', allDone: !view.allDone }, thread: null })}>
                  {view.allDone ? 'Last 7 days' : `All ${found.length} done`}
                </a>
              </div>}
            </section>
          })}</div>)}
      </div>
    </div>
  )
}

function StatusDot({ group, children }: { group: ItemGroup; children?: string }) {
  return <span className="board-dot" data-group={group} role={children ? 'img' : undefined}
    aria-label={children} aria-hidden={children ? undefined : true} />
}

function ProjectRows({ label, open, tally, mix, items, rows }: {
  label: string; open?: boolean; tally?: string; mix?: number[]; items: ThreadSummary[]; rows: (items: ThreadSummary[]) => ReactNode
}) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const limit = 5
  return (
    <details className="board-project-group" open={open}>
      <summary>
        <Icon name="chevron" /><span className="board-project-name">{label}</span><span className="board-count">{items.length}</span>
        {mix && <span className="board-mix" aria-hidden="true">{mix.map((size, index) =>
          size > 0 && <span key={index} data-part={index} style={{ flexGrow: size }} />)}</span>}
        {tally && <span className="board-tally">{tally}</span>}
      </summary>
      <div id={id}>{rows(expanded ? items : items.slice(0, limit))}</div>
      {items.length > limit && <Button data-variant="text" className="board-show-more" aria-controls={id} aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${items.length - limit} more`}<Icon name="chevron" /></Button>}
    </details>
  )
}
