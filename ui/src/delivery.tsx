import type { Message, T3State } from './api.ts'
import { Icon } from './icons.tsx'

/** How long a message may wait without `fwd` before the UI says it did not reach the coordinator (§13). */
export const undeliveredAfterMs = 10 * 60_000

/**
 * Where the user's message stands (§12, "Honest delivery text"): `fwd` means T3 accepted it. A
 * message the bridge has not marked is saved, or not delivered after 10 minutes, or waits because the
 * coordinator is not connected. With no coordinator configured it is only saved. Null for a post the
 * bridge never forwards: only the user's message roots and answers in `msg` get a line, since a reply
 * in a work thread from before the bridge was on is never forwarded (first enable) and would read as
 * lost. The UI never says "seen".
 */
export function deliveryText(message: Message, t3: T3State, now = Date.now()) {
  const isMessage = message.re === null || message.labels.kind === 'answer'
  if (message.channel !== 'msg' || message.labels.by !== 'user' || !isMessage) return null
  if (message.labels.fwd) return 'Sent to the coordinator'
  if (t3 === 'off') return 'Saved to the board'
  if (t3 !== 'connected') return 'Coordinator not connected'
  return now - Date.parse(message.createdAt) >= undeliveredAfterMs ? 'Not delivered to the coordinator' : 'Saved to the board'
}

/** The delivery line in a message's links line; nothing for a post the bridge never forwards. */
export function Delivery({ message, t3 }: { message: Message; t3: T3State }) {
  const text = deliveryText(message, t3)
  if (!text) return null
  return <span className="delivery">{message.labels.fwd && <Icon name="check" />}{text}</span>
}

/** What a composer that writes a message says happens to it, by the coordinator's state. */
export function messageHint(t3: T3State) {
  if (t3 === 'connected') return 'The coordinator gets it from the board.'
  if (t3 === 'off') return 'No coordinator is set up, so it stays on the board.'
  return 'The coordinator is not connected, so it waits on the board.'
}
