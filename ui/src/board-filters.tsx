import { Button } from '@ui-sdk/react/button'
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@ui-sdk/react/dialog'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { readItems, type ThreadSummary } from './api.ts'
import { Icon } from './icons.tsx'
import { emptyBoardFilters, type BoardFilters, type BoardRoute } from './route.ts'

export type FilterOption = { value: string; name: string }
type SearchQuery = Pick<BoardFilters, 'q' | 'project'>
type SearchResult = SearchQuery & { threads?: ThreadSummary[] | undefined; error?: string }
type FilterFields = { projects: FilterOption[]; machines: FilterOption[] }
const searchPauseMs = 180
export const desktopBoardFilterForm = 'board-desktop-filter-form'

export const filterCount = ({ project, machine, q }: BoardFilters) =>
  Number(project !== null) + Number(machine !== null) + Number(Boolean(q))

/** The server searches reply bodies and old revisions, which the item summaries don't carry. */
export function useBoardSearch({ q, project }: SearchQuery, inventory: ThreadSummary[] | undefined, delay = 0): SearchResult | undefined {
  const [result, setResult] = useState<SearchResult>({ q, project })
  // Leaving a query invalidates its results, including when the same search is started again.
  if (result.q !== q || result.project !== project) setResult({ q, project })
  useEffect(() => {
    if (!q || !inventory) return
    let current = true
    const timer = window.setTimeout(() => {
      void readItems(project === null ? { q } : { q, repo: project }).then(
        (threads) => { if (current) setResult({ q, project, threads }) },
        (error: unknown) => {
          if (current) setResult((previous) => ({
            q, project,
            ...(previous.q === q && previous.project === project && previous.threads ? { threads: previous.threads } : {}),
            error: error instanceof Error ? error.message : String(error),
          }))
        },
      )
    }, delay)
    return () => { current = false; window.clearTimeout(timer) }
  }, [q, project, inventory, delay])
  return q ? result.q === q && result.project === project ? result : undefined : { q, project, threads: inventory }
}

// The item endpoint caps text search within the selected project before the client can filter by machine.
const searchLimit = 50
export function MachineSearchLimit({ filters, result }: { filters: BoardFilters; result: SearchResult | undefined }) {
  if (filters.machine === null || !result?.q || result.threads?.length !== searchLimit) return null
  return <p className="board-empty" role="status">Search checks up to {searchLimit} matches before filtering by machine.</p>
}

// An empty filter value matches Inbox or items without a thread. Machine options carry a prefix
// so an older root's free-form label cannot collide with the option for any machine.
const any = '*'

function FilterSelect({ name, options, value, onChange, showLabel = false, active = false }: {
  name: string; options: FilterOption[]; value: string; onChange: (value: string) => void; showLabel?: boolean; active?: boolean
}) {
  return (
    <label className="board-select">
      <span className={showLabel ? undefined : 'sr-only'}>{name}</span>
      <span className="board-select-field">
        <select data-slot="select-trigger" data-active={active ? '' : undefined} value={value} onChange={(event) => onChange(event.currentTarget.value)}>
          {options.map((option) => <option key={option.value} value={option.value}>{option.name}</option>)}
        </select>
        <Icon name="chevron" />
      </span>
    </label>
  )
}

function FilterSelects({ filters, projects, machines, onChange, showLabels }: FilterFields & {
  filters: BoardFilters; onChange: (filters: BoardFilters) => void; showLabels?: boolean
}) {
  return <>
    <FilterSelect name="Project" options={[{ value: any, name: 'All projects' }, ...projects]} value={filters.project ?? any} active={filters.project !== null}
      onChange={(value) => onChange({ ...filters, project: value === any ? null : value })} showLabel={showLabels ?? false} />
    <FilterSelect name="Machine" options={[{ value: any, name: 'Any machine' }, ...machines.map(({ value, name }) => ({ value: `machine:${value}`, name }))]}
      value={filters.machine === null ? any : `machine:${filters.machine}`} active={filters.machine !== null}
      onChange={(value) => onChange({ ...filters, machine: value === any ? null : value.slice('machine:'.length) })} showLabel={showLabels ?? false} />
  </>
}

export function DesktopBoardFilters({ view, fields, onChange }: {
  view: BoardRoute; fields: FilterFields; onChange: (view: BoardRoute) => void
}) {
  const { filters } = view
  const [appliedQuery, setAppliedQuery] = useState(filters.q)
  const [submittedQuery, setSubmittedQuery] = useState<string | null>(null)
  const [draft, setDraft] = useState(filters.q)
  const query = draft.trim()
  if (appliedQuery !== filters.q) {
    setAppliedQuery(filters.q)
    setSubmittedQuery(null)
    // A local submission updates the URL without replacing the text the user is typing.
    if (submittedQuery !== filters.q) setDraft(filters.q)
  }
  const setFilters = (next: BoardFilters) => onChange({ ...view, filters: next })
  const applyQuery = (q: string) => {
    if (q === filters.q) return
    setSubmittedQuery(q)
    setFilters({ ...filters, q })
  }
  const applyPausedQuery = useEffectEvent(applyQuery)
  useEffect(() => {
    if (query === filters.q) return
    const timer = window.setTimeout(() => applyPausedQuery(query), searchPauseMs)
    return () => window.clearTimeout(timer)
  }, [query, filters.q])

  return (
    <form id={desktopBoardFilterForm} role="search" className="board-filters" onSubmit={(event) => {
      event.preventDefault()
      applyQuery(query)
    }} onReset={(event) => {
      event.preventDefault()
      setDraft('')
      setSubmittedQuery(null)
      setFilters(emptyBoardFilters)
    }}>
      <div className="search">
        <Icon name="search" />
        <Input type="search" aria-label="Search items" placeholder="Search titles, notes, and replies"
          value={draft} maxLength={200} onChange={(event) => {
            const value = event.currentTarget.value
            setDraft(value)
            if (!value) applyQuery('')
          }} />
      </div>
      <FilterSelects filters={filters} {...fields} onChange={setFilters} />
      {view.page === 'list' && <FilterSelect name="Group by" value={view.group}
        options={[{ value: 'status', name: 'Group: Status' }, { value: 'project', name: 'Group: Project' }]}
        onChange={(value) => onChange({ ...view, group: value === 'project' ? 'project' : 'status' })} />}
    </form>
  )
}

export function PhoneBoardFilters({ filters, fields, inventory, filterMatches, onApply }: {
  filters: BoardFilters
  fields: FilterFields
  inventory: ThreadSummary[] | undefined
  filterMatches: (threads: ThreadSummary[], draft: BoardFilters) => ThreadSummary[]
  onApply: (value: BoardFilters, matches: ThreadSummary[]) => void
}) {
  const [draft, setDraft] = useState<BoardFilters>()
  const [find, setFind] = useState(false)
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const filterTrigger = useRef<HTMLButtonElement>(null)
  const active = filterCount(filters)
  const { q, project } = draft ?? emptyBoardFilters
  const preview = useBoardSearch({ q: q.trim(), project }, inventory, searchPauseMs)
  const matches = draft && preview?.threads ? filterMatches(preview.threads, draft) : undefined
  const count = matches?.length
  const apply = () => {
    if (!draft || !matches?.length || preview?.error) return
    onApply({ ...draft, q: draft.q.trim() }, matches)
    setDraft(undefined)
  }

  return (
    <Dialog open={Boolean(draft)} onOpenChange={(open) => { if (!open) setDraft(undefined) }}>
      <DialogTrigger ref={searchTrigger} className="quiet-action" aria-label="Search" onClick={() => {
        setFind(true)
        setDraft(filters)
      }}><Icon name="search" /></DialogTrigger>
      <DialogTrigger ref={filterTrigger} className="quiet-action board-filter-trigger" aria-label={active ? `Filters, ${active} active` : 'Filters'}
        onClick={() => { setFind(false); setDraft(filters) }}>
        <Icon name="filter" />
        {active > 0 && <span className="board-filter-badge" aria-hidden="true">{active}</span>}
      </DialogTrigger>
      <DialogBackdrop />
      <DialogContent className="board-filter-sheet" initialFocus={find ? '#board-sheet-search' : 'auto'}
        finalFocus={() => (find ? searchTrigger : filterTrigger).current}>
        <header><DialogTitle>Filters</DialogTitle><DialogClose aria-label="Close"><Icon name="close" /></DialogClose></header>
        {draft && <>
          <form id="board-filter-form" onSubmit={(event) => { event.preventDefault(); apply() }}>
            <label className="board-select">
              <span>Search</span>
              <Input id="board-sheet-search" type="search" placeholder="Titles, notes, and replies" maxLength={200} value={draft.q}
                onChange={(event) => setDraft({ ...draft, q: event.currentTarget.value })} />
            </label>
            <FilterSelects filters={draft} {...fields} onChange={setDraft} showLabels />
            {preview?.error && <p className="board-filter-error" role="alert">{preview.error}</p>}
            <MachineSearchLimit filters={draft} result={preview} />
          </form>
          <footer>
            <Button data-variant="secondary" onClick={() => setDraft(emptyBoardFilters)}>Clear</Button>
            <Button type="submit" form="board-filter-form" disabled={!count || Boolean(preview?.error)}>
              {count === undefined ? 'Finding items…' : count === 0 ? 'No matches' : `Show ${count} ${count === 1 ? 'item' : 'items'}`}
            </Button>
          </footer>
        </>}
      </DialogContent>
    </Dialog>
  )
}
