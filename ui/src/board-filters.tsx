import { Button } from '@ui-sdk/react/button'
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@ui-sdk/react/dialog'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useRef, useState } from 'react'
import { readItems, type ThreadSummary } from './api.ts'
import { Icon } from './icons.tsx'
import { emptyBoardFilters, type BoardFilters, type BoardRoute } from './route.ts'

export type FilterOption = { value: string; name: string }
type SearchResult = { q: string; threads?: ThreadSummary[] | undefined; error?: string }
type FilterFields = { projects: FilterOption[]; machines: FilterOption[] }

export const filterCount = ({ project, machine, q }: BoardFilters) =>
  Number(project !== null) + Number(machine !== null) + Number(Boolean(q))

/** The server searches reply bodies and old revisions, which the item summaries don't carry. */
export function useBoardSearch(q: string, inventory: ThreadSummary[] | undefined): SearchResult | undefined {
  const [result, setResult] = useState<SearchResult>()
  useEffect(() => {
    if (!q || !inventory) return
    let current = true
    // A pause coalesces typing in the filter sheet into one read.
    const timer = window.setTimeout(() => {
      void readItems({ q }).then(
        (threads) => { if (current) setResult({ q, threads }) },
        (error: unknown) => {
          if (current) setResult((previous) => ({
            q,
            ...(previous?.q === q && previous.threads ? { threads: previous.threads } : {}),
            error: error instanceof Error ? error.message : String(error),
          }))
        },
      )
    }, 180)
    return () => { current = false; window.clearTimeout(timer) }
  }, [q, inventory])
  return q ? result?.q === q ? result : undefined : { q, threads: inventory }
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
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (search.current) search.current.value = filters.q
  }, [filters.q])
  const setFilters = (next: BoardFilters) => onChange({ ...view, filters: next })

  return (
    <form role="search" className="board-filters" onSubmit={(event) => {
      event.preventDefault()
      setFilters({ ...filters, q: search.current?.value.trim() ?? '' })
    }}>
      <div className="search">
        <Icon name="search" />
        <Input type="search" ref={search} aria-label="Search items" placeholder="Search titles, notes, and replies"
          defaultValue={filters.q} maxLength={200} onChange={(event) => {
            if (!event.currentTarget.value && filters.q) setFilters({ ...filters, q: '' })
          }} />
      </div>
      <FilterSelects filters={filters} {...fields} onChange={setFilters} />
      {view.page === 'list' && <FilterSelect name="Group by" value={view.group}
        options={[{ value: 'status', name: 'Group: Status' }, { value: 'project', name: 'Group: Project' }]}
        onChange={(value) => onChange({ ...view, group: value === 'project' ? 'project' : 'status' })} />}
    </form>
  )
}

export function PhoneBoardFilters({ filters, fields, inventory, count, onApply }: {
  filters: BoardFilters
  fields: FilterFields
  inventory: ThreadSummary[] | undefined
  count: (threads: ThreadSummary[], draft: BoardFilters) => number
  onApply: (value: BoardFilters) => void
}) {
  const [draft, setDraft] = useState<BoardFilters>()
  const [find, setFind] = useState(false)
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const filterTrigger = useRef<HTMLButtonElement>(null)
  const active = filterCount(filters)
  const preview = useBoardSearch(draft?.q.trim() ?? '', inventory)
  const matches = draft && preview?.threads ? count(preview.threads, draft) : undefined
  const apply = () => {
    if (!draft || matches === undefined || preview?.error) return
    onApply({ ...draft, q: draft.q.trim() })
    setDraft(undefined)
  }

  return (
    <Dialog open={Boolean(draft)} onOpenChange={(open) => { if (!open) setDraft(undefined) }}>
      <DialogTrigger ref={searchTrigger} className="quiet-action" aria-label="Search" onClick={() => {
        setFind(true)
        setDraft(filters)
      }}><Icon name="search" /></DialogTrigger>
      <DialogTrigger ref={filterTrigger} className="quiet-action board-filter-trigger" aria-label={active ? `Filters (${active} active)` : 'Filters'}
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
          </form>
          <footer>
            <Button data-variant="secondary" onClick={() => setDraft(emptyBoardFilters)}>Clear</Button>
            <Button type="submit" form="board-filter-form" disabled={matches === undefined || Boolean(preview?.error)}>
              {matches === undefined ? 'Finding items…' : `Show ${matches} ${matches === 1 ? 'item' : 'items'}`}
            </Button>
          </footer>
        </>}
      </DialogContent>
    </Dialog>
  )
}
