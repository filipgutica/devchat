import { Button } from '@ui-sdk/react/button'
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from '@ui-sdk/react/segmented-control'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { attachmentOf, groupOf, itemGroups, type ItemGroup } from '../../src/shared/items.ts'
import { readThread, type Message, type ThreadSummary } from './api.ts'
import { DesktopBoardFilters, desktopBoardFilterForm, filterCount, MachineSearchLimit, PhoneBoardFilters, useBoardSearch } from './board-filters.tsx'
import { activityAt, attachedName, byActivity, hasQuestion, itemName, repoName } from './format.ts'
import { Icon } from './icons.tsx'
import { threadRefs } from './refs.tsx'
import { routeHref, type BoardFilters, type BoardRoute, type Route } from './route.ts'
import './board.css'

const groupNames: Record<ItemGroup, string> = { planned: 'Planned', 'in-progress': 'In progress', blocked: 'Blocked', done: 'Done' }
const dayMs = 86_400_000
const projectOf = (message: Message) => message.labels.repo?.toLowerCase() ?? ''
const machineOf = (message: Message) => {
  const attachment = attachmentOf(message.labels)
  return attachment?.machine ?? attachment?.env
}
const isClosure = (post: Message | null) => post?.labels.kind === 'done' || post?.labels.kind === 'drop'

function filterItems(items: ThreadSummary[], { project, machine }: Pick<BoardFilters, 'project' | 'machine'>) {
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

/** Look up completion when the summary ends in a later comment, edit, or PR note. */
function useClosures(items: ThreadSummary[] | undefined, cutoff: number | undefined) {
  // Key by the latest reply so a new reply or completion invalidates the cached date.
  const [dates, setDates] = useState(() => new Map<string, string | null>())
  const inFlight = useRef(new Set<string>())
  useEffect(() => {
    function record(id: string, date: string | null) {
      inFlight.current.delete(id)
      setDates((previous) => new Map(previous).set(id, date))
    }

    for (const { message, last } of items ?? []) {
      const rid = message.labels.rid
      if (!rid || !last || groupOf(message.labels) !== 'done' || isClosure(last) ||
        dates.get(last.id) || inFlight.current.has(last.id)) continue
      if (cutoff !== undefined && Date.parse(last.createdAt) < cutoff) continue
      inFlight.current.add(last.id)
      void readThread(rid).then((thread) => {
        const closed = thread?.replies.filter((reply) => !reply.deleted && isClosure(reply)).at(-1)
        record(last.id, closed?.createdAt ?? thread?.root.createdAt ?? null)
      }, () => record(last.id, null))
    }
    // A failed read (null) retries on the next refresh or if the results change.
  }, [items, cutoff])
  return dates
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

type PendingHistory = {
  href: string
  matches: ThreadSummary[]
  matchesBeforeApply: ThreadSummary[] | undefined
  replace: boolean
}

export function BoardView({ view, thread, threads, navigate }: {
  view: BoardRoute; thread: string | null; threads: ThreadSummary[] | undefined
  navigate: (route: Route, options?: { replace?: boolean }) => void
}) {
  const { filters } = view
  const [pendingHistory, setPendingHistory] = useState<PendingHistory | null>(null)
  const href = routeHref({ view, thread })
  const now = useMemo(() => Date.now(), [threads])
  const cutoff = now - 7 * dayMs
  const matching = useBoardSearch(filters, threads)
  const matches = matching?.threads
  const { project, machine } = filters
  const filtered = useMemo(() => matches && filterItems(matches, { project, machine }).sort(byActivity), [matches, project, machine])
  // Show the sheet's matches while the Board is still reading the applied route.
  const items = pendingHistory?.href === href && (!matches || matches === pendingHistory.matchesBeforeApply)
    ? pendingHistory.matches : filtered
  const list = view.page === 'list'
  const recentDone = (!list || view.group === 'status') && !view.allDone
  const closures = useClosures(items, recentDone ? cutoff : undefined)
  const datesFailed = items?.some(({ last, message }) => last && groupOf(message.labels) === 'done' &&
    (!recentDone || Date.parse(last.createdAt) >= cutoff) && closures.get(last.id) === null)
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
  const change = (next: BoardRoute, { historyMatches }: { historyMatches?: ThreadSummary[] | undefined } = {}) => {
    const route = { view: next, thread: null }
    const target = routeHref(route)
    setPendingHistory(historyMatches ? {
      href: target, matches: historyMatches, matchesBeforeApply: matches, replace: location.hash !== target,
    } : null)
    navigate(route)
  }
  const itemLink = (message: Message) => routeHref({ view, thread: message.labels.rid ?? null })
  const selectView = (page: BoardRoute['page']) => change({ ...view, page })
  const selected = items?.filter(({ message }) => groupOf(message.labels) === view.column).length ?? 0

  function doneAt({ message, last }: ThreadSummary) {
    if (!last) return message.createdAt
    return isClosure(last) ? last.createdAt : closures.get(last.id) ?? undefined
  }

  function isRecentDone(item: ThreadSummary) {
    // The completion follows creation, so a recent root stays visible while its date loads.
    return Date.parse(doneAt(item) ?? item.message.createdAt) >= cutoff
  }

  function isHistoricalDone(item: ThreadSummary) {
    // The latest activity bounds the completion date while the closing reply is unknown.
    return Date.parse(doneAt(item) ?? activityAt(item)) < cutoff
  }

  function doneItems(found: ThreadSummary[]) {
    return (recentDone ? found.filter(isRecentDone) : [...found])
      .sort((a, b) => (doneAt(b) ?? '').localeCompare(doneAt(a) ?? ''))
  }

  function emptyGroup(group: ItemGroup, found: ThreadSummary[]) {
    const waitingForDates = group === 'done' && recentDone && found.some(({ last, message }) =>
      last && !isClosure(last) && message.labels.rid && Date.parse(last.createdAt) >= cutoff && !closures.has(last.id))
    return <p className="board-empty" role={waitingForDates ? 'status' : undefined}>
      {waitingForDates ? 'Checking completion dates…' : group === 'done' && recentDone ? 'Nothing done in the last 7 days.' : 'No items.'}
    </p>
  }

  function doneHistory(total: number) {
    return <div className="board-all-done">
      <a href={routeHref({ view: { ...view, column: 'done', allDone: !view.allDone }, thread: null })}>
        {view.allDone ? 'Last 7 days' : `All ${total} done`}
      </a>
    </div>
  }

  // Finish the filter application once its current matches are confirmed historical.
  useEffect(() => {
    if (!pendingHistory) return
    if (location.hash !== pendingHistory.href) {
      setPendingHistory(null)
      return
    }
    if (href !== pendingHistory.href || !items) return
    if (!items.length || items.some((item) => groupOf(item.message.labels) !== 'done' || isRecentDone(item))) {
      setPendingHistory(null)
      return
    }
    if (items.every(isHistoricalDone)) {
      setPendingHistory(null)
      navigate({ view: { ...view, allDone: true }, thread: null }, { replace: pendingHistory.replace })
    }
  })

  function applyPhoneFilters(next: BoardFilters, matches: ThreadSummary[]) {
    if (list) {
      change({ ...view, filters: next })
      return
    }
    const visibleGroups = new Set(matches
      .filter((item) => view.allDone || groupOf(item.message.labels) !== 'done' || isRecentDone(item))
      .map(({ message }) => groupOf(message.labels)))
    if (matches.length > 0 && visibleGroups.size === 0) {
      const historical = matches.every(isHistoricalDone)
      change({ ...view, filters: next, column: 'done', allDone: historical }, { historyMatches: historical ? undefined : matches })
      return
    }
    const column = visibleGroups.has(view.column) ? view.column : itemGroups.find((group) => visibleGroups.has(group)) ?? view.column
    change({ ...view, filters: next, column })
  }

  function itemAnchor(message: Message) {
    return <a href={itemLink(message)} aria-current={thread === message.labels.rid ? 'true' : undefined}>{itemName(message)}</a>
  }

  function cards(group: ItemGroup, found: ThreadSummary[]) {
    const groupItems = group === 'done' ? doneItems(found) : found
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
            {machine ?? (date && <time dateTime={date}>{age(date, now)}</time>)}
            {prs.map(({ key, text }) => <span className="board-pr" key={key}><Icon name="pr" />{text.replace(/^PR /, '')}</span>)}
          </span>
        </a>
      </li>
    })}</ul> : emptyGroup(group, found)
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
            : date && <time dateTime={date}>{age(date, now)}</time>}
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
        const started = group.filter(({ message }) => groupOf(message.labels) === 'in-progress')
        const startedWithoutQuestion = started.filter((item) => !hasQuestion(item))
        const planned = group.filter((item) => !hasQuestion(item) && groupOf(item.message.labels) !== 'in-progress')
        return <ProjectRows key={repo} label={projectLabel(repo)} open={index < 3}
          tally={[asking.length ? `${asking.length} ${asking.length === 1 ? 'needs' : 'need'} you` : '', started.length ? `${started.length} in progress` : ''].filter(Boolean).join(' · ')}
          mix={[asking.length, startedWithoutQuestion.length, planned.length]} items={[...asking, ...startedWithoutQuestion, ...planned]} rows={rows} />
      })}
      {done.length > 0 && <ProjectRows label="Done" items={done} rows={rows} />}
    </>
  }

  return (
    <div className="board-layout">
      <header className="appbar board-appbar">
        <h1>Board</h1>
        <PhoneBoardFilters filters={filters} fields={fields} inventory={threads}
          filterMatches={filterItems} onApply={applyPhoneFilters} />
      </header>
      <div className={list ? 'board-body board-list' : 'board-body'}>
        <header className="board-heading">
          <h1>{projectLabel(filters.project)}</h1>
          <BoardSwitch label="View" value={view.page} options={viewOptions} onChange={selectView} />
        </header>
        <DesktopBoardFilters view={view} fields={fields} onChange={change} />
        {count > 0 && <p className="board-filter-note">Showing {scope}. <Button type="reset" form={desktopBoardFilterForm} data-variant="text">Clear</Button></p>}
        <div className="board-phone-tools">
          {!list && <BoardSwitch label="Column" className="board-column-switch" value={view.column}
            options={itemGroups.map((value) => ({ value, label: groupNames[value] }))}
            onChange={(column) => change({ ...view, column })} />}
          <div className="board-phone-row">
            {list ? <BoardSwitch label="Group by" value={view.group} options={listGroups} onChange={(group) => change({ ...view, group })} />
              : <p><strong>{selected}</strong> {groupNames[view.column].toLowerCase()} · {scope || 'all projects'}</p>}
            <BoardSwitch label="View" value={view.page} options={viewOptions} onChange={selectView} iconsOnly />
          </div>
          {list && scope && <p>{scope}</p>}
        </div>
        {matching?.error && <p role="alert" className="board-empty">{matching.error}</p>}
        <MachineSearchLimit filters={filters} result={matching} />
        {datesFailed && <p role="status" className="board-empty">Some completion dates couldn’t load.</p>}
        {!items && !matching?.error && <p className="board-empty" role="status">Loading items…</p>}
        {items && (items.length === 0 ? <div className="board-no-matches">
          <p className="board-empty" role="status">
            {filters.q ? `No items match "${filters.q}"` : count ? 'No items match these filters' : 'No items.'}
          </p>
          {count > 0 && <Button type="reset" form={desktopBoardFilterForm} data-variant="secondary">Clear filters</Button>}
        </div> : list
          ? view.group === 'project' ? listByProject(items)
            : itemGroups.map((group) => {
              const found = items.filter(({ message }) => groupOf(message.labels) === group)
              const visible = group === 'done' ? doneItems(found) : found
              return found.length > 0 && <section className="board-status-group" key={group} aria-label={groupNames[group]}>
                <h2><StatusDot group={group} />{groupNames[group]} <span className="board-count">{found.length}</span></h2>
                {visible.length > 0 ? <ProjectRows items={visible} rows={rows} /> : emptyGroup(group, found)}
                {group === 'done' && doneHistory(found.length)}
              </section>
            })
          : <div className="board-columns">{itemGroups.map((group) => {
            const found = items.filter(({ message }) => groupOf(message.labels) === group)
            return <section className="board-column" key={group} data-current={view.column === group ? '' : undefined} aria-label={groupNames[group]}>
              <h2><StatusDot group={group} />{groupNames[group]} <span className="board-count">{found.length}</span></h2>
              {cards(group, found)}
              {group === 'done' && found.length > 0 && doneHistory(found.length)}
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
  label?: string; open?: boolean; tally?: string; mix?: number[]; items: ThreadSummary[]; rows: (items: ThreadSummary[]) => ReactNode
}) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const limit = 5
  const preview = <>
    <div id={id}>{rows(expanded ? items : items.slice(0, limit))}</div>
    {items.length > limit && <Button data-variant="text" className="board-show-more" aria-controls={id} aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? 'Show fewer' : `Show ${items.length - limit} more`}<Icon name="chevron" /></Button>}
  </>
  if (label === undefined) return preview
  return (
    <details className="board-project-group" open={open}>
      <summary>
        <Icon name="chevron" /><span className="board-project-name">{label}</span><span className="board-count">{items.length}</span>
        {mix && <span className="board-mix" aria-hidden="true">{mix.map((size, index) =>
          size > 0 && <span key={index} data-part={index} style={{ flexGrow: size }} />)}</span>}
        {tally && <span className="board-tally">{tally}</span>}
      </summary>
      {preview}
    </details>
  )
}
