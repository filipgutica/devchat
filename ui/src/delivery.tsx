import { Button } from '@ui-sdk/react/button'
import { createContext, useContext, useRef, useState } from 'react'
import { newRid, sendWrite, type DeliveryState, type Message, type T3State } from './api.ts'
import { Icon } from './icons.tsx'

/** How long a message the bridge took up may wait without `fwd` before the UI says it did not reach the coordinator (§13). */
export const undeliveredAfterMs = 10 * 60_000

/** What the delivery lines read from the page: the coordinator's state, each delivery's state, and how to send one again. */
export type Deliveries = {
  t3: T3State
  /** By message rid: only the messages the bridge took up (`GET /api/ui/deliveries`). */
  states: Record<string, DeliveryState>
  /** By message rid: how many Send again requests the bridge has sent for each held delivery. */
  resends: Record<string, number>
  offline: boolean
  onSaved: (announcement: string) => Promise<void>
}
export const DeliveriesInView = createContext<Deliveries>({ t3: 'off', states: {}, resends: {}, offline: false, onSaved: async () => {} })

/** Whether the bridge forwards this kind of post: the user's message root in `msg`, or the user's answer in `msg` or `work`. */
export const isUserMessage = (message: Message) => message.labels.by === 'user'
  && (message.re === null ? message.channel === 'msg' : message.labels.kind === 'answer' && (message.channel === 'msg' || message.channel === 'work'))

/** The line each delivery state reads, but `waiting`, which reads by the message's age. */
const stateText: Record<Exclude<DeliveryState, 'waiting'>, string> = {
  confirming: 'Waiting for T3 to confirm',
  uncertain: 'Delivery uncertain',
  sending: 'Sending again',
  checking: 'Waiting for T3 to check the earlier send',
  refused: 'Paused: T3 refuses this send',
  undeliverable: 'Not delivered: thread is gone',
  unconfirmed: 'Thread is gone; delivery could not be confirmed',
  'given-up': 'Stopped: T3 refused this send',
  // Stopped while an earlier try was unresolved: a refused resend, or a check that kept failing.
  'given-up-unconfirmed': 'Stopped trying; delivery could not be confirmed',
}

/**
 * Where the user's message stands (§12, "Honest delivery text"). `fwd` means T3 accepted it; a
 * state the bridge reports reads as `stateText` says. A message the bridge took up but has not sent
 * for 10 minutes is not delivered. Only a message the bridge took up can read as not delivered: one
 * from before it was on never will. Otherwise a message in `msg` is saved, or waits while the
 * coordinator is not connected; an answer in a work thread shows a line only once something
 * happened to it. Null for a post the bridge never forwards. Never "seen".
 */
export function deliveryText(message: Message, { t3, states }: Pick<Deliveries, 't3' | 'states'>, now = Date.now()) {
  if (!isUserMessage(message)) return null
  if (message.labels.fwd) return 'Sent to the coordinator'
  const state = message.labels.rid === undefined ? undefined : states[message.labels.rid]
  if (state && state !== 'waiting') return stateText[state]
  const late = state === 'waiting' && t3 === 'connected' && now - Date.parse(message.createdAt) >= undeliveredAfterMs
  if (late) return 'Not delivered to the coordinator'
  if (message.channel !== 'msg') return null
  if (t3 === 'off' || t3 === 'connected') return 'Saved to the board'
  return 'Coordinator not connected'
}

/**
 * The delivery line in a message's links line, with Send again for a held delivery and Stop trying
 * for one T3 refuses, one held, or one whose check keeps failing; nothing for a post the bridge never forwards.
 */
export function Delivery({ message }: { message: Message }) {
  const deliveries = useContext(DeliveriesInView)
  const text = deliveryText(message, deliveries)
  if (!text) return null
  const rid = message.labels.rid
  // A refused send can still have an earlier try T3 may have taken: one the user sent again.
  const mayHaveArrived = text !== stateText.refused || (rid !== undefined && (deliveries.resends[rid] ?? 0) > 0)
  return (
    <>
      <span className="delivery">{message.labels.fwd && <Icon name="check" />}{text}</span>
      {rid && text === stateText.uncertain && <SendAgain delivery={rid} />}
      {rid && (text === stateText.refused || text === stateText.uncertain || text === stateText.checking) && (
        <StopTrying delivery={rid} mayHaveArrived={mayHaveArrived} />
      )}
    </>
  )
}

/** Send again for a held delivery: one request per held spell, retried as the same request while its answer is unknown. */
function SendAgain({ delivery }: { delivery: string }) {
  const deliveries = useContext(DeliveriesInView)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /**
   * A Send again request whose answer was lost, with how many resends the bridge had sent then. A
   * new click sends the same request while that count stands; once it rises, the bridge sent the
   * request, even if no poll saw it queued, so the click is a new request.
   */
  const unsettled = useRef<{ request: string; resends: number } | null>(null)
  async function sendAgain() {
    setBusy(true)
    setError(null)
    const resends = deliveries.resends[delivery] ?? 0
    const request = unsettled.current?.resends === resends ? unsettled.current.request : newRid()
    unsettled.current = { request, resends }
    const outcome = await sendWrite({ kind: 'resend', rid: request, delivery })
    if (outcome.ok || outcome.settled) unsettled.current = null
    setBusy(false)
    if (outcome.ok) await deliveries.onSaved(resendAnnouncement(outcome.state))
    else setError(outcome.message)
  }
  return (
    <>
      <Button data-variant="text" data-size="sm" disabled={deliveries.offline || busy} aria-busy={busy ? 'true' : undefined} onClick={() => void sendAgain()}>
        Send again
      </Button>
      {error && <span role="alert">{error}</span>}
    </>
  )
}

/**
 * Stop trying for a delivery T3 refuses, one held because its send's answer was lost, or one whose
 * Send again waits on a check that keeps failing: it can't be undone, so it asks once more, and for a
 * try T3 may have taken (`mayHaveArrived`) says the message may have reached T3 already. The request
 * is retried as the same one while its answer is unknown; stopping is final, so a retry says so.
 */
function StopTrying({ delivery, mayHaveArrived }: { delivery: string; mayHaveArrived: boolean }) {
  const deliveries = useContext(DeliveriesInView)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const unsettled = useRef<string | null>(null)
  async function stop() {
    setBusy(true)
    setError(null)
    const request = unsettled.current ?? newRid()
    unsettled.current = request
    const outcome = await sendWrite({ kind: 'stop', rid: request, delivery })
    if (outcome.ok || outcome.settled) unsettled.current = null
    setBusy(false)
    if (!outcome.ok) return setError(outcome.message)
    setAsking(false)
    await deliveries.onSaved(outcome.state === 'sent' ? 'Sent to the coordinator' : 'Stopped trying')
  }
  const disabled = deliveries.offline || busy
  if (!asking) {
    return <Button data-variant="text" data-size="sm" disabled={disabled} onClick={() => setAsking(true)}>Stop trying</Button>
  }
  return (
    <>
      <span>{mayHaveArrived ? 'devchat will stop trying. An earlier try may already have reached T3.' : 'The coordinator will not get this message.'}</span>
      <Button data-variant="text" data-size="sm" disabled={disabled} aria-busy={busy ? 'true' : undefined} onClick={() => void stop()}>Stop trying</Button>
      <Button data-variant="text" data-size="sm" disabled={busy} onClick={() => setAsking(false)}>Keep trying</Button>
      {error && <span role="alert">{error}</span>}
    </>
  )
}

/** What the page announces for a Send again the app took, by what the app says came of it. */
function resendAnnouncement(state: string | undefined) {
  if (state === 'used') return 'That Send again already went; T3 has not confirmed it yet'
  if (state === 'sent') return 'Sent to the coordinator'
  return 'Sending again'
}

/** A post's own links line with its delivery line, for a post shown alone; nothing when it has no delivery line. */
export function DeliveryLine({ message }: { message: Message }) {
  const deliveries = useContext(DeliveriesInView)
  return deliveryText(message, deliveries) ? <p className="msg-links"><Delivery message={message} /></p> : null
}

/** What a composer that writes a message says happens to it, by the coordinator's state. */
export function messageHint(t3: T3State) {
  if (t3 === 'connected') return 'The coordinator gets it from the board.'
  if (t3 === 'off') return 'No coordinator is set up, so it stays on the board.'
  return 'The coordinator is not connected, so it waits on the board.'
}
