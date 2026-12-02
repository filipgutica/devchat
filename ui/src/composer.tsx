import { Button } from '@ui-sdk/react/button'
import { useEffect, useId, useRef, useState } from 'react'
import type { UserWrite } from '../../src/shared/layout.ts'
import { newRid, type Draft } from './api.ts'
import { attemptWrite, readComposer, updateComposer, useComposerState, type ComposerState, type PendingWrite } from './composer-store.ts'
import { formats, useComposerEditor } from './editor.ts'
import { Icon } from './icons.tsx'
import { usePinnedFoot } from './pinned-foot.ts'

/** The question a reply answers now: the post `turn` names while `ask=open`. */
export type Question = { rid: string; text: string }

type ComposerProps = {
  /** Where this composer's draft and write live: a channel tab or a thread, stable across visits. */
  storeKey: string
  /** Names the field for where the text goes, such as "New todo in #global". */
  label: string
  /** What the reader should know before sending, such as "Waiting for the agent."; none by default. */
  hint?: string | undefined
  offline: boolean
  /** The write a draft stands for, given the question it answers (`re`), if any. */
  toDraft: (text: string, re: string | undefined) => Draft
  /** In a thread: the question that waits now. A draft binds to the one it started under. */
  question?: Question | undefined
  /** Runs after the board confirms a write: reads the board again. Sending does not wait for it. */
  onSaved: () => Promise<void>
}

const offlineHint = "Offline: devchat can't be reached. Sending comes back when it can."
const blockedByPending = 'Not sent: the earlier text may already be on the board. Retry it, or discard it to send this text.'
const shortcutModifier = /Mac|iPhone|iPad|iPod/.test(navigator.platform) || /iPhone|iPad|iPod/.test(navigator.userAgent)
  ? 'Meta'
  : 'Control'

/**
 * One auto-growing field with an inline send button and a hint (components.md, Composer). Enter
 * sends and Shift+Enter starts a new line. It owns its writes under the D4 contract: each send makes
 * one immutable pending write, which stays until the board answers for it or the user discards it,
 * even if the composer closes meanwhile; Send stays locked from the click until the confirmed draft
 * is cleared; and a reply bound to one question is never sent as the answer to another without the
 * user's say-so.
 */
export function Composer({ storeKey, label, hint, offline, toDraft, question, onSaved }: ComposerProps) {
  const id = useId()
  const { text, bound, status, pending } = useComposerState(storeKey)
  /** Set after the board confirms this composer's write, and cleared once the user types again (§12). */
  const [saved, setSaved] = useState(false)
  const [focused, setFocused] = useState(false)
  const [formatsOpen, setFormatsOpen] = useState(false)
  const update = (change: (state: ComposerState) => Partial<ComposerState>) => updateComposer(storeKey, change)
  const root = useRef<HTMLDivElement>(null)
  usePinnedFoot(root)

  const busy = status.status === 'busy'
  const error = status.status === 'error' ? status : null
  const hasDraft = text.trim() !== ''
  // The question changed since the draft started: a new one arrived, or the one it answers closed.
  // Not while this draft is in flight: a read can show its own answer before the board confirms it.
  const moved = !busy && hasDraft && bound !== null && bound.rid !== question?.rid
  const shownHint = offline ? offlineHint : [saved && 'Saved to the board.', hint].filter(Boolean).join(' ')
  const active = focused || text !== ''
  const formatRowId = `${id}-formatting`
  const { mount, editor } = useComposerEditor({
    text,
    label,
    busy,
    offline,
    describedBy: [moved && `${id}-moved`, shownHint && `${id}-hint`].filter(Boolean).join(' '),
    errorId: error ? `${id}-error` : '',
    onChange(next) {
      setSaved(false)
      // A new draft binds to the question in view; an emptied one lets go.
      update((current) => ({
        text: next,
        revision: current.revision + 1,
        bound: next.trim() === '' ? null : current.bound ?? { rid: question?.rid },
      }))
    },
    onSend: send,
  })

  useEffect(() => {
    if (!active) setFormatsOpen(false)
  }, [active])

  async function attempt(write: PendingWrite) {
    // One change clears the confirmed draft and ends the busy state, so Send can't resend it. A draft
    // edited since keeps its text and the question it is bound to.
    const confirmed = await attemptWrite(storeKey, write, (current) => (current.revision === write.revision ? { text: '', bound: null } : {}))
    if (!confirmed) return
    setSaved(true)
    editor.current?.focus()
    void onSaved()
  }

  function send() {
    const current = readComposer(storeKey)
    if (current.status.status === 'busy' || offline || current.text.trim() === '') return
    // Nothing new is sent past an unconfirmed write: the user retries or discards it first.
    if (current.pending) {
      if (current.pending.text !== current.text) update(() => ({ status: { status: 'error', message: blockedByPending, retry: true } }))
      return
    }
    if (current.bound && current.bound.rid !== question?.rid) return
    const re = current.bound ? current.bound.rid : question?.rid
    const write: PendingWrite = Object.freeze({ text: current.text, revision: current.revision, body: Object.freeze({ ...toDraft(current.text, re), rid: newRid() } as UserWrite) })
    update(() => ({ pending: write }))
    void attempt(write)
  }

  function retry() {
    const { pending, status: now } = readComposer(storeKey)
    if (pending && now.status !== 'busy') void attempt(pending)
  }

  function discard() {
    update(() => ({ pending: null, status: { status: 'idle' } }))
    editor.current?.focus()
  }

  return (
    <div
      ref={root}
      className={active ? 'composer is-active' : 'composer'}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      <div className="composer-box">
        <div className="md-field" ref={mount} />
        <button
          className="quiet-action format-toggle"
          type="button"
          aria-label="Formatting"
          aria-expanded={active && formatsOpen}
          aria-controls={formatRowId}
          disabled={offline}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setFormatsOpen((open) => !open)}
        >
          <span aria-hidden="true">Aa</span>
        </button>
        <Button data-size="sm" data-icon-only aria-label="Send" aria-busy={busy ? 'true' : undefined} disabled={offline || busy || moved} onClick={send}>
          <Icon name="send" />
        </Button>
      </div>
      <div className="format-row" id={formatRowId} role="group" aria-label="Formatting">
        {formats.map((format) => (
          <button
            key={format.icon}
            className="quiet-action"
            type="button"
            aria-label={format.label}
            aria-keyshortcuts={'shortcut' in format ? `${shortcutModifier}+${format.shortcut.toUpperCase()}` : undefined}
            disabled={offline || busy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => editor.current?.format(format)}
          >
            <Icon name={format.icon} />
          </button>
        ))}
        <span className="format-hint">Markdown</span>
      </div>
      {moved && (
        <div className="composer-note" id={`${id}-moved`}>
          <p>{question ? `A new question arrived: “${question.text}” Your reply is kept.` : 'The question you were answering is no longer open. Your reply is kept.'}</p>
          {/* An unconfirmed write keeps the draft on its question until it is retried or discarded. */}
          {!pending && (
            <Button data-variant="text" data-size="sm" onClick={() => update((current) => (current.pending ? {} : { bound: { rid: question?.rid } }))}>
              {question ? 'Answer this question' : 'Send as a reply'}
            </Button>
          )}
        </div>
      )}
      {error && (
        <div className="composer-note">
          <p className="field-error" id={`${id}-error`}>{error.message}</p>
          {error.retry && (
            <>
              <Button data-variant="text" data-size="sm" disabled={offline || busy} onClick={retry}>Retry</Button>
              <Button data-variant="text" data-size="sm" disabled={busy} onClick={discard}>Discard</Button>
            </>
          )}
        </div>
      )}
      {shownHint && <p className="composer-hint" id={`${id}-hint`}>{shownHint}</p>}
    </div>
  )
}
