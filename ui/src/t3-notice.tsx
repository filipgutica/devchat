import { Button } from '@ui-sdk/react/button'
import { Input } from '@ui-sdk/react/input'
import { useState, type FormEvent } from 'react'
import { reconnectBefore } from '../../src/server/t3-port.ts'
import { connectT3, type T3Info } from './api.ts'
import { Icon } from './icons.tsx'

/** T3's own names for the access levels, as its Sharing & access page shows them (P4 Q2). */
const levelNames: Record<string, string> = {
  'read-only': 'Read only',
  'approval-required': 'Supervised',
  'auto-accept-edits': 'Auto-accept edits',
  auto: 'Auto',
  'full-access': 'Full access',
}
const levelName = (access: string | undefined) => (access && levelNames[access]) ?? 'the level devchat-host set'

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** What the notice says about the connection, and whether a new approval code fixes it; null when nothing needs saying. */
export function t3Notice({ state, expiresAt, access, reason }: T3Info, now = Date.now()): { text: string; connect: boolean } | null {
  const ends = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt)
  // T3 did not answer, and the token has not ended: a new code would not help.
  if (state === 'not-connected' && reason === 'unanswered' && !(ends <= now)) {
    return { text: "T3 isn't answering, so messages wait on the board. devchat tries again on its own.", connect: false }
  }
  if (state === 'not-connected') {
    return {
      text: expiresAt !== undefined && ends <= now
        ? `devchat's connection to T3 ended on ${day(expiresAt)}. Messages wait on the board until you connect it again.`
        : "devchat isn't connected to T3, so messages wait on the board.",
      connect: true,
    }
  }
  if (state === 'mode-denied') {
    return {
      text: `T3 refuses to send to the coordinator's thread: it runs in a mode above devchat's ${levelName(access)} access. Lower that thread's mode in T3 and messages go on.`,
      connect: false,
    }
  }
  if (state === 'connected' && expiresAt !== undefined && ends - now <= reconnectBefore) {
    return { text: `devchat's connection to T3 ends on ${day(expiresAt)}. Connect it again before then, so messages keep reaching the coordinator.`, connect: true }
  }
  return null
}

/**
 * The T3 connection's notice (§13, P4): not connected, T3 not answering, refused for its mode, or
 * ending within 3 days. Where a new approval code fixes it, it takes one: the code is made in T3 and used once, so the
 * field keeps no draft of it.
 */
export function T3Notice({ info, offline, onConnected }: { info: T3Info; offline: boolean; onConnected: (announcement: string) => Promise<void> }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const notice = t3Notice(info)
  if (!notice) return null
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!code.trim()) return setError('Paste the code T3 made.')
    setBusy(true)
    setError(null)
    const failed = await connectT3(code.trim())
    setBusy(false)
    if (failed) return setError(failed)
    setCode('')
    await onConnected('Connected to T3')
  }
  return (
    <div className="alert warning t3-notice" role="status">
      <Icon name="alert" />
      <div className="alert-body">
        <p>{notice.text}</p>
        {notice.connect && (
          <>
            <p className="t3-steps">
              In T3, open Settings, Sharing &amp; access, Use T3 Code in another app (MCP). Choose {levelName(info.access)}, then Get code, and paste it here.
            </p>
            <form className="alert-actions t3-connect" onSubmit={(event) => void submit(event)}>
              <Input data-size="sm" aria-label="T3 approval code" placeholder="Approval code" autoComplete="off" spellCheck={false}
                value={code} onChange={(event) => setCode(event.target.value)} aria-invalid={error ? 'true' : undefined} />
              <Button type="submit" data-size="sm" disabled={offline || busy} aria-busy={busy ? 'true' : undefined}>Connect</Button>
            </form>
            {error && <p className="field-error" role="alert">{error}</p>}
          </>
        )}
      </div>
    </div>
  )
}
