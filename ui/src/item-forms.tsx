import { Button } from '@ui-sdk/react/button'
import { Input } from '@ui-sdk/react/input'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { postRefusals } from '../../src/shared/post-refusals.ts'
import { read } from './api.ts'
import { Icon } from './icons.tsx'
import { useItemWrite } from './item-write.ts'

function ItemDialog({ title, locked, onClose, children }: {
  title: string; locked: boolean; onClose: () => void; children: ReactNode
}) {
  const id = useId()
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog || dialog.open) return
    dialog.showModal()
    dialog.querySelector<HTMLElement>('input:enabled, textarea:enabled')?.focus()
  }, [])
  return (
    <dialog ref={ref} className="item-dialog" aria-labelledby={id} onClose={onClose}
      onCancel={(event) => { if (locked) event.preventDefault() }}>
      <header>
        <h2 id={id}>{title}</h2>
        <button className="quiet-action" type="button" aria-label="Close" disabled={locked} onClick={() => ref.current?.close()}><Icon name="close" /></button>
      </header>
      {children}
    </dialog>
  )
}

const otherRepo = 'other'

export function CaptureItem({ repo, repos, offline, onClose, onSaved }: {
  repo: string | null; repos: string[]; offline: boolean; onClose: () => void; onSaved: (repo: string | null) => Promise<void>
}) {
  const { busy, pending, status, save } = useItemWrite('capture-item')
  const pendingItem = pending?.body.kind === 'item' ? pending.body : undefined
  const [pendingTitle, ...pendingDetails] = pendingItem?.text.split('\n\n') ?? []
  const [title, setTitle] = useState(pendingTitle ?? '')
  const [details, setDetails] = useState(() => pendingDetails.join('\n\n'))
  const [hasDetails, setHasDetails] = useState(details !== '')
  const [project, setProject] = useState(pendingItem ? pendingItem.repo ?? '' : repo?.toLowerCase() ?? '')
  const [customRepo, setCustomRepo] = useState('')
  const [eligibleRepos, setEligibleRepos] = useState<string[]>([])
  const options = [...new Set([...repos, ...eligibleRepos, repo, project === otherRepo ? null : project]
    .flatMap((option) => option ? [option.toLowerCase()] : []))].sort()

  useEffect(() => {
    let open = true
    void read<{ repos: string[] }>('item-projects').then(({ repos }) => {
      if (open) setEligibleRepos(repos)
    }, () => {
      // Inbox, named board repos, and manual entry remain available.
    })
    return () => { open = false }
  }, [])

  const selected = (project === otherRepo ? customRepo : project).trim().toLowerCase()
  const locked = busy || pending !== null
  return (
    <ItemDialog title="New item" locked={busy} onClose={onClose}>
      <form onSubmit={async (event) => {
        event.preventDefault()
        const dialog = event.currentTarget.closest('dialog')
        const text = details.trim() ? `${title.trim()}\n\n${details}` : title.trim()
        const write = await save({ kind: 'item', text, ...(selected ? { repo: selected } : {}) })
        if (write?.kind === 'item') {
          dialog?.close()
          await onSaved(write.repo ?? null)
        }
      }}>
        <label>Title<Input required disabled={locked} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
        {hasDetails ? <label>Details <span className="item-meta">Markdown</span>
          <textarea disabled={locked} rows={4} value={details} onChange={(event) => setDetails(event.target.value)} />
        </label> : <button className="item-text-button" type="button" disabled={locked} onClick={() => setHasDetails(true)}>Add details</button>}
        <label>Project<select value={project} disabled={locked} onChange={(event) => setProject(event.target.value)}>
          <option value="">Inbox</option>
          {options.map((option) => <option key={option}>{option}</option>)}
          <option value={otherRepo}>Other…</option>
        </select></label>
        {project === otherRepo && <label>GitHub repo<Input placeholder="owner/repo" required disabled={locked}
          value={customRepo} onChange={(event) => setCustomRepo(event.target.value)} /></label>}
        {status.status === 'error' && <p role="alert">{status.message}</p>}
        <Button type="submit" disabled={offline || busy || (!pending && (!title.trim() || (project === otherRepo && !selected)))}>
          {pending && !busy ? 'Retry' : 'Save item'}
        </Button>
      </form>
    </ItemDialog>
  )
}

export function EditItem({ root, text, base, offline, onClose, onSaved, reload }: {
  root: string; text: string; base: string; offline: boolean; onClose: () => void; onSaved: () => Promise<void>
  reload: () => Promise<{ text: string; base: string }>
}) {
  const { busy, pending, status, save, clearError } = useItemWrite(`edit-item:${root}`)
  const edit = pending?.body.kind === 'edit' ? pending.body : { text, base }
  const [draft, setDraft] = useState({ text: edit.text, base: edit.base })
  const [reloadError, setReloadError] = useState(false)
  const locked = busy || pending !== null
  return (
    <ItemDialog title="Edit item" locked={busy} onClose={onClose}>
      <form onSubmit={async (event) => {
        event.preventDefault()
        const dialog = event.currentTarget.closest('dialog')
        if (await save({ kind: 'edit', root, ...draft })) {
          dialog?.close()
          await onSaved()
        }
      }}>
        <label>Title and details<textarea disabled={locked} rows={8} value={draft.text}
          onChange={(event) => setDraft({ ...draft, text: event.target.value })} /></label>
        {status.status === 'error' && <div role="alert">
          <p>{status.message}</p>
          {status.message === postRefusals.stale[1] && <Button type="button" data-variant="secondary" disabled={offline}
            onClick={async () => {
              setReloadError(false)
              try {
                setDraft(await reload())
                clearError()
              } catch {
                setReloadError(true)
              }
            }}>Reload current text</Button>}
        </div>}
        {reloadError && <p role="alert">Could not load the current text. Try again.</p>}
        <Button type="submit" disabled={offline || busy || (!pending && !draft.text.trim())}>
          {pending && !busy ? 'Retry' : 'Save changes'}
        </Button>
      </form>
    </ItemDialog>
  )
}
