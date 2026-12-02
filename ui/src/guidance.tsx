import { Button } from '@ui-sdk/react/button'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { newRid, readGuide, ReadError, sendGuideWrite, Unreachable, type GuideOutcome, type GuideRead, type GuideRecord, type GuideWriteBody } from './api.ts'
import { calendarDay } from './format.ts'
import { Icon } from './icons.tsx'
import { routeHref } from './route.ts'

/** The most UTF-16 code units a guidance record holds (`guideTextMax`). */
const textMax = 400

/** A guidance channel's name: Global, or its repo. */
export const guideChannelName = (channel: string) => (channel === 'guide/global' ? 'Global' : channel.slice('guide/gh/'.length))

const stateNames: Record<string, string> = { candidate: 'Candidate', withdrawn: 'Retired', archived: 'Archived', superseded: 'Replaced' }
const isCurrent = (record: GuideRecord) => record.labels.state === 'active' || record.labels.state === 'candidate'
/** Pinned first, then newest first. */
const byPinThenAge = (a: GuideRecord, b: GuideRecord) =>
  Number(b.labels.pin === '1') - Number(a.labels.pin === '1') || b.createdAt.localeCompare(a.createdAt)
const textId = (rid: string) => `guide-text-${rid}`

/** A guidance write without its rid, which belongs to the write's lifetime. */
type Write = GuideWriteBody extends infer W ? (W extends unknown ? Omit<W, 'rid'> : never) : never

type GuidanceViewProps = {
  channel: string | null
  offline: boolean
  /** When the page last read the board: the view reads its records again then, as the other views do. */
  refreshed: string | null
  onSaved: (announcement: string) => Promise<void>
}

/**
 * The Guidance tab (D3.2): one guidance channel's records, with Edit, Retire, Undo, and Pin. A write
 * the board finds stale reloads the records and says so on the record. No action here adds
 * authority: the app writes only lifecycle labels and the edited text as a new record (§6, §13).
 */
export function GuidanceView({ channel, offline, refreshed, onSaved }: GuidanceViewProps) {
  const [read, setRead] = useState<{ asked: string | null; value: GuideRead }>()
  const [error, setError] = useState<{ asked: string | null; message: string; unlisted: boolean; unreachable: boolean }>()
  /** What a refused write says on its record, by rid, until the next write on it. */
  const [notices, setNotices] = useState<Record<string, Notice>>({})
  /** The record being edited, its draft, and its `act` when the edit began: a save holds on that, not on a later poll's. */
  const [editing, setEditing] = useState<{ rid: string; text: string; act: string | null } | null>(null)
  const [replacedOpen, setReplacedOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [focusRid, setFocusRid] = useState<string | null>(null)
  /** A write whose answer never came, kept with its rid so a retry of the same write cannot write it twice. */
  const unsettled = useRef(new Map<string, GuideWriteBody>())
  const latest = useRef(0)

  const load = useCallback(async () => {
    const run = ++latest.current
    try {
      const value = await readGuide(channel)
      if (run !== latest.current) return
      setRead({ asked: channel, value })
      setError(undefined)
    } catch (failed) {
      if (run !== latest.current) return
      // The records already read stay shown under the alert.
      const unlisted = failed instanceof ReadError && failed.status === 400
      const unreachable = failed instanceof Unreachable
      setError({ asked: channel, unlisted, unreachable, message: failed instanceof Error ? failed.message : String(failed) })
    }
  }, [channel])

  useEffect(() => void load(), [load, refreshed])

  // After a write, focus the record it acted on, wherever the reload put it.
  useLayoutEffect(() => {
    if (!focusRid) return
    const target = document.getElementById(textId(focusRid))
    if (!target) return
    target.focus()
    setFocusRid(null)
  }, [focusRid, read])

  const shown = read?.asked === channel ? read.value : undefined
  // While the whole page is offline, its notice says so; a failure of this read alone shows here.
  const failed = error?.asked === channel && !(offline && error.unreachable) ? error : undefined
  const name = guideChannelName(shown?.channel ?? channel ?? 'guide/global')

  async function act(record: GuideRecord, write: Write, done: string) {
    const rid = record.labels.rid!
    const key = `${write.kind}:${rid}`
    const kept = unsettled.current.get(key)
    const retry = kept && JSON.stringify({ ...kept, rid: '' }) === JSON.stringify({ ...write, rid: '' })
    const body = (retry ? kept : { ...write, rid: newRid() }) as GuideWriteBody
    setBusy(rid)
    setNotices(({ [rid]: _, ...rest }) => rest)
    let outcome: GuideOutcome
    try {
      outcome = await sendGuideWrite(body)
    } finally {
      setBusy(null)
    }
    if (!outcome.ok && !outcome.settled) unsettled.current.set(key, body)
    else unsettled.current.delete(key)
    if (outcome.ok) {
      // Close only this save's own draft: another record's editor may have opened since.
      if (write.kind === 'guide-edit') setEditing((open) => (open?.rid === rid ? null : open))
      await load()
      setFocusRid(outcome.record.labels.rid ?? rid)
      await onSaved(done)
      return
    }
    if (write.kind === 'guide-edit' && outcome.refused === 'incomplete') {
      // Part of the edit is on the board: its editor closes, the reload shows both records, and the
      // notice on the edited record keeps the draft, so the user can copy it into the one to keep.
      setEditing((open) => (open?.rid === rid ? null : open))
      setNotices((current) => ({ ...current, [rid]: { message: outcome.message, draft: write.text } }))
      await load()
      setFocusRid(rid)
      return
    }
    setNotices((current) => ({ ...current, [rid]: { message: outcome.message } }))
    // A stale or changed record: show it as it is now. The edit keeps its draft, and a save from here
    // holds on the record the user has now been shown.
    const now = outcome.record
    if (now) {
      // Only the edited record's own act: a conflict on the replacement carries that record instead.
      if (write.kind === 'guide-edit' && now.labels.rid === rid) setEditing((open) => (open?.rid === rid ? { ...open, act: now.labels.act ?? null } : open))
      await load()
    }
  }

  function edit(record: GuideRecord) {
    setNotices(({ [record.labels.rid!]: _, ...rest }) => rest)
    setEditing({ rid: record.labels.rid!, text: record.text, act: record.labels.act ?? null })
  }

  const records = shown?.records ?? []
  const current = records.filter(isCurrent).sort(byPinThenAge)
  const retired = records.filter((record) => record.labels.state === 'withdrawn' || record.labels.state === 'archived').sort(byPinThenAge)
  const replaced = records.filter((record) => record.labels.state === 'superseded').sort(byPinThenAge)
  const item = (record: GuideRecord) => (
    <GuideItem key={record.id} record={record} offline={offline} busy={busy === record.labels.rid} locked={busy !== null} notice={notices[record.labels.rid!]}
      editing={editing !== null && editing.rid === record.labels.rid ? editing.text : null}
      onDraft={(text) => setEditing((open) => open && { ...open, text })}
      onCancel={() => {
        setEditing(null)
        setNotices(({ [record.labels.rid!]: _, ...rest }) => rest)
        setFocusRid(record.labels.rid!)
      }}
      onEdit={() => edit(record)}
      onSave={(text) => act(record, { kind: 'guide-edit', channel: record.channel, target: record.labels.rid!, act: editing?.act ?? null, text }, 'Saved the edit as a new record')}
      onRetire={() => act(record, { kind: 'guide-retire', channel: record.channel, target: record.labels.rid!, act: record.labels.act ?? null }, 'Retired')}
      onUndo={() => act(record, { kind: 'guide-undo', channel: record.channel, target: record.labels.rid!, act: record.labels.act ?? null }, 'Restored')}
      onPin={(pin) => act(record, { kind: 'guide-pin', channel: record.channel, target: record.labels.rid!, pin: pin ? 1 : 0 }, pin ? 'Pinned' : 'Unpinned')} />
  )

  return (
    <>
      <header className="toolbar">
        <h1>Guidance</h1>
        {shown && (
          <label className="guide-picker">
            <span>Scope</span>
            <span className="select">
              <select data-slot="select-trigger" data-size="sm" value={shown.channel}
                onChange={(event) => { location.hash = routeHref({ view: { kind: 'guidance', channel: event.target.value === 'guide/global' ? null : event.target.value }, thread: null }) }}>
                {shown.channels.map((one) => <option key={one} value={one}>{guideChannelName(one)}</option>)}
              </select>
            </span>
          </label>
        )}
      </header>
      <div className="view-body">
        {failed && (
          <div className="alert danger" role="alert">
            <Icon name="alert" />
            <p>
              {failed.unlisted ? <>devchat doesn't list this guidance channel: its owner may be off the allowlist. </> : <>{failed.message} </>}
              {failed.unlisted && <a href={routeHref({ view: { kind: 'guidance', channel: null }, thread: null })}>Show Global guidance</a>}
            </p>
          </div>
        )}
        {!shown && !failed && <p className="quiet">Loading…</p>}
        {shown && records.length === 0 && (
          <p className="quiet">No guidance in {name} yet. Agents add it as they learn how you work, and it shows here.</p>
        )}
        {current.length > 0 && <ul className="guide-records" aria-label={`Guidance in ${name}`}>{current.map(item)}</ul>}
        {shown && records.length > 0 && current.length === 0 && <p className="quiet">No guidance in {name} is in use.</p>}
        {retired.length > 0 && (
          <section aria-labelledby="guide-retired">
            <h2 id="guide-retired" className="guide-heading">Retired</h2>
            <ul className="guide-records" aria-label={`Retired guidance in ${name}`}>{retired.map(item)}</ul>
          </section>
        )}
        {replaced.length > 0 && (
          // Drawn as Needs you's answered disclosure: replaced records stay out of the way until asked for.
          <details className="answered" onToggle={(event) => setReplacedOpen(event.currentTarget.open)}
            open={replacedOpen || replaced.some((record) => record.labels.rid === editing?.rid || notices[record.labels.rid!] !== undefined)}>
            <summary>Replaced by an edit · {replaced.length}</summary>
            <ul className="guide-records" aria-label={`Replaced guidance in ${name}`}>{replaced.map(item)}</ul>
          </details>
        )}
      </div>
    </>
  )
}

/** What a write's answer tells the user on its record; `draft` is an edit's text when only part of it saved. */
type Notice = { message: string; draft?: string }

type GuideItemProps = {
  record: GuideRecord
  offline: boolean
  /** This record's write is in flight. */
  busy: boolean
  /** Any write is in flight: every action waits for it, so its answer meets the page it was sent from. */
  locked: boolean
  notice: Notice | undefined
  /** The draft while this record is being edited, else null. */
  editing: string | null
  onDraft: (text: string) => void
  onEdit: () => void
  onCancel: () => void
  onSave: (text: string) => Promise<void>
  onRetire: () => Promise<void>
  onUndo: () => Promise<void>
  onPin: (pin: boolean) => Promise<void>
}

/** One record: its text, its state, subject, origin, and pin, and the actions its state allows. */
function GuideItem({ record, offline, busy, locked, notice, editing, onDraft, onEdit, onCancel, onSave, onRetire, onUndo, onPin }: GuideItemProps) {
  const { labels } = record
  const rid = labels.rid!
  const state = labels.state ?? ''
  const pinned = labels.pin === '1'
  const disabled = offline || locked
  return (
    <li className="guide-record" aria-busy={busy || undefined}>
      <p id={textId(rid)} className="guide-text" tabIndex={-1}>{record.text}</p>
      <p className="guide-meta">
        {stateNames[state] && <span className={state === 'candidate' ? 'badge info' : 'badge'}>{stateNames[state]}</span>}
        {pinned && <span className="badge">Pinned</span>}
        <span>{labels.subject}</span>
        <span>{labels.origin === 'explicit' ? 'Set by you' : 'Inferred'}</span>
        {labels.created && <span>Since <time dateTime={labels.created}>{calendarDay(labels.created)}</time></span>}
      </p>
      {notice && (
        <div className="alert warning" role="status">
          <Icon name="alert" />
          <div>
            <p>{notice.message}</p>
            {notice.draft !== undefined && <p className="guide-draft">Your edit: “{notice.draft}”</p>}
          </div>
        </div>
      )}
      {editing !== null ? (
        <EditForm rid={rid} text={editing} disabled={disabled} saving={busy} onDraft={onDraft} onCancel={onCancel} onSave={onSave} />
      ) : (
        <div className="guide-actions">
          {isCurrent(record) && (
            <>
              <Button data-size="sm" data-variant="text" aria-describedby={textId(rid)} disabled={disabled} onClick={onEdit}>Edit</Button>
              <Button data-size="sm" data-variant="text" aria-describedby={textId(rid)} disabled={disabled} onClick={() => void onRetire()}>Retire</Button>
            </>
          )}
          {!isCurrent(record) && <Button data-size="sm" data-variant="text" aria-describedby={textId(rid)} disabled={disabled} onClick={() => void onUndo()}>Undo</Button>}
          {(pinned || isCurrent(record)) && (
            <Button data-size="sm" data-variant="text" aria-describedby={textId(rid)} disabled={disabled} onClick={() => void onPin(!pinned)}>{pinned ? 'Unpin' : 'Pin'}</Button>
          )}
        </div>
      )}
    </li>
  )
}

/** The edit field: the record's text, a count against the 400-character limit, Save, and Cancel. */
function EditForm({ rid, text, disabled, saving, onDraft, onCancel, onSave }: {
  rid: string; text: string; disabled: boolean
  /**
   * While Save is in flight the field is read-only and Cancel and Escape wait, so no keystroke lands in
   * a draft the save then closes, and a save that fails still finds its draft.
   */
  saving: boolean
  onDraft: (text: string) => void; onCancel: () => void; onSave: (text: string) => Promise<void>
}) {
  const field = useRef<HTMLTextAreaElement>(null)
  const over = text.length > textMax
  const blank = text.trim() === ''
  const marker = text.includes('[confirmed]')
  const id = `guide-edit-${rid}`
  // Announce only crossing the limit, not every keystroke.
  const [crossed, setCrossed] = useState('')
  const wasOver = useRef(over)
  useEffect(() => {
    if (over !== wasOver.current) setCrossed(over ? `Over the ${textMax}-character limit` : `Within the ${textMax}-character limit`)
    wasOver.current = over
  }, [over])
  useEffect(() => field.current?.focus(), [])

  function submit(event: FormEvent) {
    event.preventDefault()
    // A script's `requestSubmit()` reaches here even while Save is disabled.
    if (!disabled && !over && !blank && !marker) void onSave(text)
  }

  const problem = over ? `${text.length} of ${textMax} characters: shorten it by ${text.length - textMax}.`
    : marker ? 'Guidance can’t hold the marker [confirmed]. Remove it to save.'
    : null
  return (
    <form className="guide-edit" onSubmit={submit} onKeyDown={(event) => { if (event.key === 'Escape' && !saving) onCancel() }}>
      <div data-slot="field">
        <label data-slot="field-label" htmlFor={id}>Edit guidance</label>
        <textarea ref={field} id={id} data-slot="textarea" value={text} readOnly={saving} onChange={(event) => onDraft(event.target.value)}
          aria-describedby={`${id}-note ${id}-count`} aria-invalid={problem ? true : undefined} />
        <p data-slot="field-description" id={`${id}-note`}>Saving keeps this wording as replaced and adds yours as a new record.</p>
        {problem
          ? <p data-slot="field-error" id={`${id}-count`}>{problem}</p>
          : <p data-slot="field-description" id={`${id}-count`}>{text.length} of {textMax} characters</p>}
      </div>
      <p className="sr-only" role="status">{crossed}</p>
      <div className="guide-actions">
        <Button type="submit" data-size="sm" disabled={disabled || over || blank || marker} focusableWhenDisabled>Save</Button>
        <Button type="button" data-size="sm" data-variant="secondary" disabled={saving} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
