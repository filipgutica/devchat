import { Button } from '@ui-sdk/react/button'
import { newRid, type ThreadSummary } from './api.ts'
import { attemptWrite, readComposer, stamp, updateComposer, useComposerState, type PendingWrite } from './composer-store.ts'
import { title } from './format.ts'
import { Icon } from './icons.tsx'

/** Needs you may also contain blocked threads without an open question. */
export function openQuestion({ message, turn }: ThreadSummary) {
  const rid = turn?.labels.rid
  if (!rid || message.labels.ask !== 'open' || turn?.labels.kind !== 'ask' || rid !== message.labels.turn) return null
  return { rid, text: turn.text, at: turn.createdAt }
}

export const yesButtonId = (question: string) => `yes-${question}`

type AnswerActionsProps = {
  root: string
  question: string
  text: string
  href: string
  nameQuestion: boolean
  offline: boolean
  onAnswered: () => void
}

export function AnswerActions({ root, question, text, href, nameQuestion, offline, onAnswered }: AnswerActionsProps) {
  const key = `answer:${question}`
  const { status, pending } = useComposerState(key)
  const busy = status.status === 'busy'
  const pendingReaction = pending?.body.kind === 'react' ? pending.body.react : undefined
  const name = (label: string) => nameQuestion ? `${label}: ${title(text)}` : undefined

  async function answer(react: 'up' | 'down', button: HTMLElement) {
    const current = readComposer(key)
    if (offline || current.status.status === 'busy' || current.status.status === 'saved') return
    // If the host's reply was lost, retry that same reaction with its original rid.
    if (current.pending?.body.kind === 'react' && current.pending.body.react !== react) return
    const write: PendingWrite = current.pending ?? { text: '', revision: 0, body: { kind: 'react', root, re: question, react, rid: newRid() } }
    updateComposer(key, () => ({ pending: write }))
    const confirmed = await attemptWrite(key, write, () => ({ status: { status: 'saved', stamp: stamp() } }))
    if (confirmed) onAnswered()
    else button.focus()
  }

  return (
    <>
      <div className="answers">
        {(['up', 'down'] as const).map((react) => {
          const label = react === 'up' ? 'Yes' : 'No'
          const sending = busy && pendingReaction === react
          return (
            <Button key={react} id={react === 'up' ? yesButtonId(question) : undefined} data-size="sm" data-variant="secondary"
              // Busy and saved lock the tapped button with aria-disabled, so it keeps focus until the
              // refreshed list moves it; `answer` ignores a tap on it.
              aria-label={name(label)} aria-busy={sending || undefined} aria-disabled={sending || status.status === 'saved' || undefined}
              disabled={offline || (pendingReaction !== undefined && pendingReaction !== react)}
              onClick={(event) => void answer(react, event.currentTarget)}>
              {label}
            </Button>
          )
        })}
        <a className="reply" href={href} aria-label={name('Reply')}>Reply</a>
      </div>
      {status.status === 'error' && (
        <div className="alert danger" role="alert"><Icon name="alert" /><p>{status.message}</p></div>
      )}
    </>
  )
}
