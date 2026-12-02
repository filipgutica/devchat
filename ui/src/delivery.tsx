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

/**
 * Where the user's message stands (§12, "Honest delivery text"). `fwd` means T3 accepted it. A
 * delivery the bridge holds is uncertain, one whose coordinator thread is gone is not delivered (or
 * could not be confirmed, when T3 may have taken a try before the thread went), and
 * one it took up but has not sent for 10 minutes is not delivered. Only a message the bridge took up
 * can read as not delivered: one from before it was on never will. Otherwise a message in `msg` is
 * saved, or waits while the coordinator is not connected; an answer in a work thread shows a line
 * only once something happened to it. Null for a post the bridge never forwards. Never "seen".
 */
export function deliveryText(message: Message, { t3, states }: Pick<Deliveries, 't3' | 'states'>, now = Date.now()) {
  if (!isUserMessage(message)) return null
  if (message.labels.fwd) return 'Sent to the coordinator'
  const state = message.labels.rid === undefined ? undefined : states[message.labels.rid]
  if (state === 'undeliverable') return 'Not delivered: thread is gone'
  if (state === 'unconfirmed') return 'Thread is gone; delivery could not be confirmed'
  if (state === 'confirming') return 'Waiting for T3 to confirm'
  if (state === 'uncertain') return 'Delivery uncertain'
  if (state === 'sending') return 'Sending again'
  if (state === 'checking') return 'Waiting for T3 to check the earlier send'
  const late = state === 'waiting' && t3 === 'connected' && now - Date.parse(message.createdAt) >= undeliveredAfterMs
  if (late) return 'Not delivered to the coordinator'
  if (message.channel !== 'msg') return null
  if (t3 === 'off' || t3 === 'connected') return 'Saved to the board'
  return 'Coordinator not connected'
}

/** The delivery line in a message's links line, with Send again for a held delivery; nothing for a post the bridge never forwards. */
export function Delivery({ message }: { message: Message }) {
  const deliveries = useContext(DeliveriesInView)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /**
   * A Send again request whose answer was lost, with how many resends the bridge had sent then. A
   * new click sends the same request while that count stands; once it rises, the bridge sent the
   * request, even if no poll saw it queued, so the click is a new request.
   */
  const unsettled = useRef<{ request: string; resends: number } | null>(null)
  const text = deliveryText(message, deliveries)
  if (!text) return null
  const rid = message.labels.rid
  async function sendAgain() {
    if (!rid) return
    setBusy(true)
    setError(null)
    const resends = deliveries.resends[rid] ?? 0
    const request = unsettled.current?.resends === resends ? unsettled.current.request : newRid()
    unsettled.current = { request, resends }
    const outcome = await sendWrite({ kind: 'resend', rid: request, delivery: rid })
    if (outcome.ok || outcome.settled) unsettled.current = null
    setBusy(false)
    if (outcome.ok) await deliveries.onSaved(resendAnnouncement(outcome.state))
    else setError(outcome.message)
  }
  return (
    <>
      <span className="delivery">{message.labels.fwd && <Icon name="check" />}{text}</span>
      {text === 'Delivery uncertain' && (
        <Button data-variant="text" data-size="sm" disabled={deliveries.offline || busy} aria-busy={busy ? 'true' : undefined} onClick={() => void sendAgain()}>
          Send again
        </Button>
      )}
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
