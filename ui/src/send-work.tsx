import { Button } from '@ui-sdk/react/button'
import { Dialog, DialogBackdrop, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@ui-sdk/react/dialog'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent } from 'react'
import type { Harness, LaunchWrite } from '../../src/shared/layout.ts'
import { newRid, readLaunchProjects, readSendWork, type LaunchMachine, type LaunchModel, type LaunchProject, type LaunchRead } from './api.ts'
import { attemptWrite, readComposer, stamp, updateComposer, useComposerState, type PendingWrite } from './composer-store.ts'
import { Icon } from './icons.tsx'

/** What opens the sheet filled in: a machine, a repo, and the text, as Start a new thread with this gives them. */
export type SendWorkPrefill = { machine?: string | undefined; repo?: string | undefined; text?: string | undefined; item?: string; anchor?: HTMLElement; fallbackFocus?: HTMLElement | null }

/** The sheet's open state, page-wide, so any view or delivery line can open it: `opened` counts the opens. */
let sheet: { open: boolean; prefill: SendWorkPrefill; opened: number } = { open: false, prefill: {}, opened: 0 }
const listeners = new Set<() => void>()
const setSheet = (next: typeof sheet) => {
  sheet = next
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Opens Send work, filled in with `prefill`: a repo matches the picked machine's list, ignoring case. */
export const openSendWork = (prefill: SendWorkPrefill = {}) => setSheet({ open: true, prefill, opened: sheet.opened + 1 })

/** Where the sheet's draft and unconfirmed write live, so closing it keeps both (D4). */
export const launchStoreKey = (item?: string) => item === undefined ? 'send-work' : 'start-work:' + item

/** An uncertain write keeps its rid. A confirmed refusal can retry with a new ID. */
export async function submitItemStart(body: LaunchWrite) {
  const key = launchStoreKey(body.item)
  const current = readComposer(key)
  if (current.status.status === 'busy') return false
  const write = current.pending ?? { body, text: body.text ?? '', revision: current.revision }
  updateComposer(key, () => ({ pending: write, lastLaunch: body }))
  return attemptWrite(key, write, (state) => ({
    ...(state.revision === write.revision ? { text: '' } : {}),
    status: { status: 'saved', stamp: stamp() },
  }))
}

const harnessNames: Record<Harness, string> = { claude: 'Claude Code', codex: 'Codex', t3: 'T3 Code' }
/** The model part of `<provider instance>/<model>`, as the card's second line shows it. */
const modelName = (model: string) => model.slice(model.indexOf('/') + 1)
/** A repo as the select names it: `<owner>/<name>`, with T3's title when it says more than the name. */
const repoLabel = ({ repo, title }: LaunchProject) => (title.toLowerCase() === repo.slice(repo.indexOf('/') + 1).toLowerCase() ? repo : `${repo} (${title})`)
const machineState: Record<LaunchMachine['state'], string> = { reachable: 'Online', offline: 'Offline', 'link-expired': 'Link expired: link it again in T3' }

/** Why the sheet could not list the machines, or a machine's repos, by the route's `refused`. */
function readProblem(refused: string | undefined, machine?: string) {
  if (refused === 'offline') return `${machine} went offline. Pick another machine.`
  if (refused === 'link-expired') return `The host's link to ${machine} expired. Link it again in T3 Code on the host, or pick another machine.`
  if (refused === 'machine') return `${machine} is no longer in the host's machine map. Pick another machine.`
  if (refused === 'unreachable') return "devchat can't be reached. Try again when it's back."
  return machine ? `T3 didn't list the repos on ${machine}. Try again.` : "T3 didn't list the machines. Try again."
}

type SendWorkSheetProps = {
  offline: boolean
  /** Runs once the board confirmed the new work item: opens its thread and announces it. */
  onStarted: (started: { rid: string; repo: string; machine: string; item?: string }) => Promise<void>
}

/**
 * Send work (hub plan §3.4): a dialog, a bottom sheet on a phone, that starts a T3 thread on one of
 * the host's machines. The user picks a machine (an offline one shows why and can't be picked), a
 * repo from that machine's T3 projects that devchat may show, and a model, and writes the task. The
 * board makes a work item, which the bridge starts and then shows as an ordinary item. Its write is
 * one immutable pending write, as a composer's: a lost answer keeps it until Retry or Discard.
 */
export function SendWorkSheet({ offline, onStarted }: SendWorkSheetProps) {
  const state = useSyncExternalStore(subscribe, () => sheet)
  const item = state.prefill.item !== undefined
  const anchor = state.prefill.anchor?.getBoundingClientRect()
  const position = anchor ? {
    '--start-top': anchor.bottom + 'px', '--start-right': (window.innerWidth - anchor.right) + 'px',
  } as CSSProperties : undefined
  const close = () => {
    if (sheet.opened === state.opened) setSheet({ ...sheet, open: false })
  }
  return (
    <Dialog open={state.open} onOpenChange={(open) => { if (!open) close() }}>
      <DialogBackdrop {...(item ? { className: 'start-work-backdrop' } : {})} />
      <DialogContent className={item ? 'send-work start-work' : 'send-work'}
        {...(item ? { initialFocus: 'textarea', finalFocus: () => {
          const { anchor, fallbackFocus } = state.prefill
          return anchor?.isConnected ? anchor : fallbackFocus
        } } : {})} {...(position ? { style: position } : {})}>
        {/* Keyed by the open, so each open starts from its own prefill. */}
        {state.open && <SendWorkForm key={state.opened} prefill={state.prefill} offline={offline} onRefused={close}
          onStarted={async (started) => {
            close()
            await onStarted(started)
          }} />}
      </DialogContent>
    </Dialog>
  )
}

function SendWorkForm({ prefill, offline, onStarted, onRefused }: { prefill: SendWorkPrefill; onRefused: () => void } & SendWorkSheetProps) {
  const id = useId()
  const item = prefill.item
  const storeKey = launchStoreKey(item)
  const { text, status, pending, lastLaunch } = useComposerState(storeKey)
  const pendingBody = pending?.body.kind === 'launch' ? pending.body : null
  const [offer, setOffer] = useState<LaunchRead<{ machines: LaunchMachine[]; models: LaunchModel[] }>>()
  const [machine, setMachine] = useState<string | null>(pendingBody?.machine ?? lastLaunch?.machine ?? null)
  const [projects, setProjects] = useState<{ machine: string; read: LaunchRead<LaunchProject[]> }>()
  const [projectId, setProjectId] = useState<string | null>(pendingBody?.project ?? lastLaunch?.project ?? null)
  const [model, setModel] = useState<string | null>(pendingBody?.model ?? lastLaunch?.model ?? null)
  const [changing, setChanging] = useState(false)
  /** The fields the last Start found missing; shown until they are filled. */
  const [missing, setMissing] = useState<{ machine?: boolean; text?: boolean }>({})
  /**
   * The search for a machine that has the prefilled repo, when none was named: running, found on none,
   * or found on none while a machine's list could not be read.
   */
  const [search, setSearch] = useState<{ repo: string; state: 'looking' | 'none' | 'failed' } | null>(null)
  /** Counts the machine picks, so only the latest pick's repo read is shown. */
  const projectsRequest = useRef(0)
  const machineGroup = useRef<HTMLFieldSetElement>(null)
  const textField = useRef<HTMLTextAreaElement>(null)
  const busy = status.status === 'busy'
  const error = status.status === 'error' ? status : null

  // A prefilled text replaces the draft, unless a write is still unconfirmed: that one comes first.
  useEffect(() => {
    if (prefill.text !== undefined && !readComposer(storeKey).pending) {
      updateComposer(storeKey, (current) => ({ text: prefill.text ?? '', revision: current.revision + 1, status: { status: 'idle' } }))
    }
  }, [prefill.text])

  async function loadOffer() {
    setOffer(undefined)
    const read = await readSendWork()
    setOffer(read)
    if (!read.ok) return
    setModel((current) => read.value.models.find(({ model }) => model === current)?.model ?? read.value.models[0]?.model ?? null)
    const wanted = machine ?? prefill.machine
    const usable = read.value.machines.find(({ name, state }) => name === wanted && state === 'reachable')
    if (usable) void pickMachine(usable.name)
    else if (item !== undefined || (!wanted && prefill.repo)) void pickMachineWithRepo(read.value.machines, prefill.repo ?? '')
  }

  /**
   * Opened on a repo with no machine, as from a channel: picks the first online machine, in the
   * sheet's order, whose T3 lists that repo, ignoring case, and selects the repo there. It reads one
   * machine's projects at a time and stops at the first match, or as soon as the user picks a machine.
   * A machine whose list it cannot read is passed over, and the search then says so if none matched.
   */
  async function pickMachineWithRepo(machines: LaunchMachine[], repo: string) {
    const request = projectsRequest.current
    const wanted = repo.toLowerCase()
    let failed = false
    if (repo) setSearch({ repo, state: 'looking' })
    for (const { name, state } of machines) {
      if (state !== 'reachable') continue
      const read = await readLaunchProjects(name)
      if (request !== projectsRequest.current) return setSearch(null)
      if (!read.ok) failed = true
      const project = read.ok ? read.value.find((one) => !wanted || one.repo.toLowerCase() === wanted) : undefined
      if (read.ok && project) {
        projectsRequest.current += 1
        setSearch(null)
        setMachine(name)
        setProjects({ machine: name, read })
        setProjectId(project.projectId)
        return
      }
    }
    if (repo) setSearch({ repo, state: failed ? 'failed' : 'none' })
  }
  useEffect(() => void loadOffer(), [])

  // The machines arrive after the sheet opens and focuses its Close button: focus then moves to the
  // picked machine, or the first online one, unless the user already moved it.
  const offerShown = offer?.ok === true
  useEffect(() => {
    if (item !== undefined && !changing) return
    const group = machineGroup.current
    if (!offerShown || !group || (item === undefined && !document.activeElement?.matches('.send-work, .send-work header button'))) return
    const enabled = Array.from(group.querySelectorAll<HTMLInputElement>('input:not(:disabled)'))
    const target = enabled.find((input) => input.checked) ?? enabled[0]
    target?.focus()
  }, [offerShown, item, changing])

  async function pickMachine(name: string) {
    const request = ++projectsRequest.current
    setSearch(null)
    setMachine(name)
    setMissing((current) => ({ ...current, machine: false }))
    setProjects(undefined)
    const read = await readLaunchProjects(name)
    // A machine picked since then has its own read: this answer, and its repo, no longer apply.
    if (request !== projectsRequest.current) return
    setProjects({ machine: name, read })
    if (!read.ok) return setProjectId(null)
    // The repo asked for, the one already picked, or else the first: a select always holds a choice.
    const repo = prefill.repo?.toLowerCase()
    setProjectId((current) => (read.value.find(({ projectId }) => projectId === current)
      ?? read.value.find((project) => project.repo.toLowerCase() === repo) ?? read.value[0])?.projectId ?? null)
  }

  const listed = projects?.machine === machine ? projects.read : undefined
  const project = listed?.ok ? listed.value.find(({ projectId: one }) => one === projectId) : undefined

  async function attempt(write: PendingWrite, started: { rid: string; repo: string; machine: string }) {
    if (item !== undefined && write.body.kind === 'launch') {
      if (await submitItemStart(write.body)) await onStarted({ ...started, item })
      else if (!readComposer(storeKey).pending) onRefused()
      return
    }
    const confirmed = await attemptWrite(storeKey, write, (current) => (current.revision === write.revision ? { text: '' } : {}))
    if (confirmed) await onStarted(started)
  }

  function start(event: FormEvent) {
    event.preventDefault()
    const current = readComposer(storeKey)
    if (busy || offline || current.pending) return
    const lacks = { machine: !machine || !project, text: item === undefined && current.text.trim() === '' }
    setMissing(lacks)
    if (lacks.machine) return machineGroup.current?.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus()
    if (lacks.text) return textField.current?.focus()
    if (!machine || !project || !model) return
    const instructions = item === undefined ? current.text : current.text.trim()
    const body: LaunchWrite = { kind: 'launch', rid: newRid(), machine, project: project.projectId, model,
      ...(instructions ? { text: instructions } : {}), ...(item === undefined ? {} : { item }),
    }
    const write: PendingWrite = Object.freeze({ text: current.text, revision: current.revision, body: Object.freeze(body) })
    if (item === undefined) updateComposer(storeKey, () => ({ pending: write }))
    void attempt(write, { rid: body.rid, repo: project.repo, machine })
  }

  function retry() {
    const { pending: unconfirmed } = readComposer(storeKey)
    if (!unconfirmed || unconfirmed.body.kind !== 'launch' || busy) return
    const { rid, machine: on } = unconfirmed.body
    void attempt(unconfirmed, { rid, machine: on, repo: project?.repo ?? '' })
  }

  const machines = offer?.ok ? offer.value.machines : []
  const models = offer?.ok ? offer.value.models : []
  const textMissing = missing.text === true && text.trim() === ''
  const repoNote = !machine && search?.state === 'looking' ? { text: `Looking for ${search.repo} on your machines…` }
    : !machine && search?.state === 'none' ? { text: `No online machine lists ${search.repo}. Pick a machine to list its repos.` }
    : !machine && search?.state === 'failed' ? { text: `Couldn't check every machine for ${search.repo}. Try again, or pick a machine.`, error: true, retry: true }
    : !machine ? { text: 'Pick a machine to list its repos.' }
    : !listed ? { text: `Loading the repos on ${machine}…` }
    : !listed.ok ? { text: readProblem(listed.refused, machine), error: true, retry: listed.refused === 't3' || listed.refused === 'unreachable' }
    : listed.value.length === 0 ? { text: `${machine} has no repo devchat can use. Add a project for a GitHub repo on the host's allowlist in T3 Code on ${machine}, then try again.`, retry: true }
    : null
  const locked = busy || pending !== null

  const destinationFields = (
    <>
      <fieldset ref={machineGroup} className="radio-cards" aria-describedby={missing.machine ? `${id}-machine-error` : undefined} aria-invalid={missing.machine ? 'true' : undefined}>
        <legend data-slot="field-label">Machine</legend>
        {machines.length === 0 && <p className="field-note">The host's machine map is empty. Add machines with devchat-host install --machine.</p>}
        {machines.map(({ name, state }) => (
          <label key={name} className="radio-card">
            <input type="radio" name={`${id}-machine`} value={name} checked={machine === name} disabled={state !== 'reachable' || locked}
              onChange={() => { if (item !== undefined) setChanging(true); void pickMachine(name) }} />
            <strong>{name}</strong>
            <span>{machineState[state]}</span>
          </label>
        ))}
        {missing.machine && <p className="field-error" id={`${id}-machine-error`}>Pick an online machine with a repo.</p>}
      </fieldset>

      <div data-slot="field">
        <label data-slot="field-label" htmlFor={`${id}-repo`}>{item === undefined ? 'Repo' : 'Project'}</label>
        <span className="select">
          <select id={`${id}-repo`} data-slot="select-trigger" value={project ? project.projectId : ''} disabled={locked || !project}
            aria-describedby={repoNote ? `${id}-repo-note` : undefined} onChange={(event) => setProjectId(event.target.value)}>
            {listed?.ok && listed.value.length > 0
              ? listed.value.map((one) => <option key={one.projectId} value={one.projectId}>{repoLabel(one)}</option>)
              : <option value="">None</option>}
          </select>
        </span>
        {repoNote && (
          <p id={`${id}-repo-note`} data-slot={repoNote.error ? 'field-error' : 'field-description'} role={repoNote.error ? 'alert' : undefined}>
            {repoNote.text}
            {repoNote.retry && (machine || search) && (
              <> <Button data-variant="text" data-size="sm"
                onClick={() => void (machine ? pickMachine(machine) : search && pickMachineWithRepo(machines, search.repo))}>Try again</Button></>
            )}
          </p>
        )}
      </div>

      <fieldset className="radio-cards">
        <legend data-slot="field-label">Model</legend>
        {models.map(({ model: one, harness }) => (
          <label key={one} className="radio-card">
            <input type="radio" name={`${id}-model`} value={one} checked={model === one} disabled={locked} onChange={() => setModel(one)} />
            <strong>{harnessNames[harness]}</strong>
            <span>{modelName(one)}</span>
          </label>
        ))}
      </fieldset>

    </>
  )
  const instructionsField = (
    <div data-slot="field">
      <label data-slot="field-label" htmlFor={`${id}-text`}>{item === undefined ? 'Task' : <>Instructions <span className="quiet">(optional)</span></>}</label>
      <textarea ref={textField} id={`${id}-text`} data-slot="textarea" rows={item === undefined ? 5 : 4} placeholder={item === undefined ? undefined : 'Sent after the item’s text'} value={text} readOnly={locked}
        aria-invalid={textMissing ? 'true' : undefined}
        aria-describedby={textMissing ? `${id}-text-error` : item === undefined ? `${id}-text-note` : undefined}
        onChange={(event) => updateComposer(storeKey, (current) => ({ text: event.target.value, revision: current.revision + 1 }))} />
      {textMissing
        ? <p data-slot="field-error" id={`${id}-text-error`}>Write what the thread should do.</p>
        : item === undefined && <p data-slot="field-description" id={`${id}-text-note`}>The thread's first message. Its first line names the thread.</p>}
    </div>
  )

  return (
    <>
      <header>
        <div>
          <DialogTitle>{item === undefined ? 'Send work' : 'Start work'}</DialogTitle>
          {item === undefined && <DialogDescription>Start a T3 thread on one of your machines. Its answer comes back here.</DialogDescription>}
        </div>
        <DialogClose aria-label="Close"><Icon name="close" /></DialogClose>
      </header>
      <form id={`${id}-form`} className="send-work-body" onSubmit={start} noValidate>
        {item !== undefined && instructionsField}
        {!offer && <p className="quiet" role="status">Loading your machines…</p>}
        {offer && !offer.ok && (
          <div className="alert danger" role="alert">
            <Icon name="alert" />
            <div className="alert-body">
              <p>{readProblem(offer.refused)}</p>
              <p className="alert-actions"><Button data-variant="text" data-size="sm" onClick={() => void loadOffer()}>Try again</Button></p>
            </div>
          </div>
        )}
        {offer?.ok && (
          <>
            {item !== undefined && project && machine && (
              <div className="start-destination">
                <span className="quiet">On</span>
                <strong>{machine} · {project.title} · {harnessNames[models.find((one) => one.model === model)?.harness ?? 't3']}</strong>
                <button type="button" className="item-text-button" disabled={locked}
                  aria-expanded={changing} onClick={() => setChanging(!changing)}>{changing ? 'Keep' : 'Change'}</button>
              </div>
            )}
            {(item === undefined || changing || (!project && search?.state !== 'looking')) && destinationFields}
            {item === undefined && instructionsField}
          </>
        )}
        {error && (
          <div className="alert danger" role="alert">
            <Icon name="alert" />
            <div className="alert-body">
              <p>{error.message}</p>
              {error.retry && pending && (
                <p className="alert-actions">
                  <Button data-variant="text" data-size="sm" disabled={offline || busy} onClick={retry}>Retry</Button>
                  <Button data-variant="text" data-size="sm" disabled={busy} onClick={() => updateComposer(storeKey, () => ({ pending: null, status: { status: 'idle' } }))}>Discard</Button>
                </p>
              )}
            </div>
          </div>
        )}
        {offline && <p className="field-note" role="status">Offline: devchat can't be reached. Starting comes back when it can.</p>}
      </form>
      <footer>
        {item === undefined && <DialogClose render={<Button data-variant="secondary" />}>Cancel</DialogClose>}
        <Button type="submit" form={`${id}-form`} aria-busy={busy ? 'true' : undefined} disabled={!offer?.ok || offline || locked || (item !== undefined && (!project || !model))}>{item === undefined ? 'Start thread' : 'Start'}</Button>
      </footer>
    </>
  )
}
