import { Button } from '@ui-sdk/react/button'
import { createContext, useContext, useRef, useState } from 'react'
import { attachmentOf, isItemLaunch } from '../../src/shared/items.ts'
import type { StartFailureState } from '../../src/shared/delivery.ts'
import { postRefusals } from '../../src/shared/post-refusals.ts'
import { newRid, sendWrite, type DeliveryState, type Message, type T3State } from './api.ts'
import { threadName } from './format.ts'
import { Icon } from './icons.tsx'
import { openSendWork } from './send-work.tsx'

/** How long a message the bridge took up may wait without `fwd` before the UI says it did not reach the coordinator (§13). */
export const undeliveredAfterMs = 10 * 60_000

/** What the delivery lines read from the page: the coordinator's state, each delivery's state, and how to send one again. */
export type Deliveries = {
  t3: T3State
  /** The last read of T3's state answered, and said `off`: false before it answers, or after a failed read. */
  t3Off: boolean
  /** By message rid: only the messages the bridge took up (`GET /api/ui/deliveries`). */
  states: Record<string, DeliveryState>
  /** By message rid: how many Send again requests the bridge has sent for each held delivery. */
  resends: Record<string, number>
  offline: boolean
  onSaved: (announcement: string) => Promise<void>
}
export const DeliveriesInView = createContext<Deliveries>({ t3: 'off', t3Off: false, states: {}, resends: {}, offline: false, onSaved: async () => {} })

/** Whether a root is one the user's Send work made, which the bridge starts as a T3 thread (hub plan §3.4). */
export const isLaunchRoot = (message: Message) => message.re === null && message.channel === 'work' && message.labels.by === 'user' && message.labels.mv === '1'
export const isLaunchReply = (message: Message) => message.re !== null && message.channel === 'work' && isItemLaunch(message.labels)

/**
 * Whether the bridge forwards this kind of post: the user's message root in `msg`, the user's answer
 * in `msg` or `work`, or a Send work root, which it starts.
 */
export const isUserMessage = (message: Message) => message.labels.by === 'user'
  && (message.re === null ? message.channel === 'msg' || isLaunchRoot(message)
    : isLaunchReply(message) || (message.labels.kind === 'answer' && (message.channel === 'msg' || message.channel === 'work')))

/** The states only a delivery to the root's own thread has: not sent while its machine can't be reached, and after T3 took it. */
type OriginState = 'offline' | 'link-expired' | WatchState
/** Where a delivery T3 took to the root's own thread stands while the bridge watches for its answer (hub plan §3.5). */
type WatchState = 'busy' | 'answered' | 'ended' | 'no-answer'
const watchText: Record<WatchState, string> = {
  busy: 'Delivered · waiting for the thread\'s turn',
  answered: 'Answered',
  ended: 'Delivered · the thread\'s turn ended without an answer',
  'no-answer': 'Delivered · no answer yet',
}
const isWatchState = (state: DeliveryState | undefined): state is WatchState => state !== undefined && Object.hasOwn(watchText, state)

/** The line each delivery state reads, but `waiting` and the states only an origin delivery has, which read by where it goes. */
const stateText: Record<Exclude<DeliveryState, 'waiting' | OriginState | StartFailureState>, string> = {
  confirming: 'Waiting for T3 to confirm',
  uncertain: 'Delivery uncertain',
  sending: 'Sending again',
  checking: 'Waiting for T3 to check the earlier send',
  refused: 'Paused: T3 refuses this send',
  // Only a launch: T3 refused before it started anything, so no second-thread warning goes with it.
  'model-unavailable': 'Paused: the model is not available on that machine',
  undeliverable: 'Not delivered: thread is gone',
  unconfirmed: 'Thread is gone; delivery could not be confirmed',
  'given-up': 'Stopped: T3 refused this send',
  // Stopped while an earlier try was unresolved: a refused resend, or a check that kept failing.
  'given-up-unconfirmed': 'Stopped trying; delivery could not be confirmed',
  // Written before devchat could send to its root's thread; the bridge never sends it.
  unsent: 'Not sent: sent before devchat could deliver it. Send it again.',
  // An answer whose root names no thread, with no coordinator set: it stays on the board.
  untargeted: 'Saved. No thread to deliver to.',
}

const startFailureText: Record<StartFailureState, (machine: string) => string> = {
  'start-offline': (machine) => machine + ' is offline.',
  'start-link-expired': () => postRefusals['link-expired'][1],
  'start-project': () => postRefusals.project[1],
  'start-repo': () => postRefusals.repo[1],
  'start-model': () => postRefusals.model[1],
  'start-machine': () => postRefusals.machine[1],
  'start-guard': () => postRefusals.guard[1],
  'start-t3': () => postRefusals.t3[1],
}

export function launchFailure(state: DeliveryState | undefined, machine: string) {
  if (state === 'given-up') return 'Start stopped.'
  if (state === 'given-up-unconfirmed' || state === 'unconfirmed') return 'T3 may have started a thread.'
  return state && Object.hasOwn(startFailureText, state) ? startFailureText[state as StartFailureState](machine) : null
}

/**
 * The thread an answer under this root goes to when the root names its own T3 thread (hub plan
 * §3.1, as the bridge reads it: `thread`, and `env` or a `machine` the host's map names), with the
 * thread's name and the root's machine. Null for any other root, whose messages go to the
 * coordinator. The page has no machine map, so a root whose `machine` the map lacks reads as an
 * origin here too; the bridge reports nothing for its answers when no coordinator is set.
 */
export function originTarget(root: Message) {
  const attachment = attachmentOf(root.labels)
  if (!attachment) return null
  const { thread, env, machine, title } = attachment
  const on = machine ?? env
  return on ? { thread, name: threadName({ thread, title }), machine: on } : null
}

/**
 * The lines of a delivery to the root's own thread (hub plan §3.5): sent, waiting to be sent, and not
 * sent because T3 cannot reach the machine now or the host's link to it expired.
 */
const originText = ({ name, machine }: { name: string; machine: string }) => ({
  sent: `Delivered to ${name} on ${machine}`,
  waiting: `Sending to ${name} on ${machine}…`,
  late: `Not delivered yet to ${name} on ${machine}`,
  offline: `Waiting: ${machine} is offline`,
  'link-expired': `Not sent: the link to ${machine} expired`,
})

/** The line a Send work root's start reads in each state (hub plan §3.5), and once T3 started it. */
const launchStateText: Partial<Record<DeliveryState, string>> = {
  confirming: 'Waiting for T3 to confirm the start',
  uncertain: 'Start uncertain',
  sending: 'Starting again',
  checking: 'Waiting for T3 before starting again',
  refused: 'Paused: T3 refuses this start',
  'given-up': 'Stopped: not started',
  'given-up-unconfirmed': 'Stopped trying; the start could not be confirmed',
  busy: 'Started · waiting for the thread\'s turn',
  answered: 'Answered',
  ended: 'Started · the thread\'s turn ended without an answer',
  'no-answer': 'Started · no answer yet',
}

/**
 * Where a Send work root stands: starting on its machine, waiting while the machine is offline or
 * its link expired, held when T3's answer to the start was lost, and once T3 started it, the thread
 * by its title and the watch of its first turn, as for an answer.
 */
function launchText(root: Message, state: DeliveryState | undefined, t3: T3State, now: number) {
  const attachment = root.labels.att === undefined ? null : originTarget(root)
  if (attachment) return `Started ${attachment.name} on ${attachment.machine}`
  const machine = root.labels.machine ?? 'its machine'
  const { fwd, thread, title } = root.labels
  if (fwd) return (state && launchStateText[state]) ?? `Started ${threadName({ thread: thread ?? fwd, title })} on ${machine}`
  if (state === 'offline') return `Waiting: ${machine} is offline`
  if (state === 'link-expired') return `Not started: the link to ${machine} expired`
  if (state && state !== 'waiting') return launchStateText[state] ?? stateText[state as keyof typeof stateText] ?? null
  if (t3 !== 'connected') return 'Waiting for T3 to connect before it starts'
  const late = state === 'waiting' && now - Date.parse(root.createdAt) >= undeliveredAfterMs
  return late ? `Not started yet on ${machine}` : `Starting on ${machine}…`
}

/**
 * Where the user's message stands (§12, "Honest delivery text"). `fwd` means T3 accepted it; a
 * state the bridge reports reads as `stateText` says. A message the bridge took up but has not sent
 * for 10 minutes is not delivered. Only a message the bridge took up can read as not delivered: one
 * from before it was on never will. Otherwise a message in `msg` is saved, or waits while the
 * coordinator is not connected; an answer in a work thread with nothing else to show reads Saved to
 * the board, so it never shows no line. One the bridge reports has nowhere to go (`untargeted`)
 * says so, as does one whose root names no thread once T3 says it is off, and one written before devchat could send it (`unsent`) says to send it again. An answer under a root with its own thread (`originTarget` of `root`, the
 * message's root) names that thread and its machine instead of the coordinator: `fwd` equal to the
 * root's thread reads Delivered, and an older answer that went to the coordinator still reads so.
 * Once delivered there, the bridge's watch of its turn can say more: waiting for the thread's turn,
 * answered, the turn ended without an answer, or no answer yet (`watchText`). Null for a post the
 * bridge never forwards. Never "seen".
 */
export function deliveryText(message: Message, { t3, t3Off, states }: Pick<Deliveries, 't3' | 't3Off' | 'states'>, root: Message = message, now = Date.now()) {
  if (!isUserMessage(message)) return null
  if (message.labels.local === '1') return 'Saved to the board'
  if (isLaunchRoot(message)) return launchText(message, message.labels.rid === undefined ? undefined : states[message.labels.rid], t3, now)
  if (isLaunchReply(message)) {
    const state = states[message.labels.rid ?? '']
    if (message.labels.fwd) return state && launchStateText[state] || 'Thread started'
    return launchFailure(state, message.labels.machine ?? 'The machine') || (state && launchStateText[state]) || 'Start requested'
  }
  // An answer under Send work's item goes only to the thread it starts, never to the coordinator.
  if (isLaunchRoot(root) && !attachmentOf(root.labels)) {
    const start = root.labels.rid === undefined ? undefined : states[root.labels.rid]
    return start === 'given-up' || start === 'given-up-unconfirmed' ? 'Not sent: the start was stopped' : 'Sent once the thread starts'
  }
  const target = originTarget(root)
  const origin = target && originText(target)
  const state = message.labels.rid === undefined ? undefined : states[message.labels.rid]
  if (message.labels.fwd) {
    if (!origin || message.labels.fwd !== target.thread) return 'Sent to the coordinator'
    if (isWatchState(state)) return watchText[state]
    return attachmentOf(root.labels)?.rid?.startsWith('ui-') ? 'Sent to ' + target.name + ' on ' + target.machine : origin.sent
  }
  if (state === 'offline' || state === 'link-expired') return origin ? origin[state] : null
  if (isWatchState(state)) return null
  if (state && state !== 'waiting' && Object.hasOwn(stateText, state)) return stateText[state as keyof typeof stateText]
  const late = state === 'waiting' && t3 === 'connected' && now - Date.parse(message.createdAt) >= undeliveredAfterMs
  if (origin && state) return late ? origin.late : origin.waiting
  if (late) return 'Not delivered to the coordinator'
  // An answer in a work thread always says where it stands. Once T3 says it is off nothing reads
  // deliveries, and no answer under a root that names no thread can go anywhere.
  if (message.channel !== 'msg') return t3Off && !target ? stateText.untargeted : 'Saved to the board'
  if (t3 === 'off' || t3 === 'connected') return 'Saved to the board'
  return 'Coordinator not connected'
}

/**
 * The delivery line in a message's links line, with Send again for a held delivery and Stop trying
 * for one T3 refuses, one held, or one whose check keeps failing; nothing for a post the bridge never
 * forwards. `root` is the message's thread root, which names where an answer goes; a root by default.
 */
export function Delivery({ message, root = message }: { message: Message; root?: Message }) {
  const deliveries = useContext(DeliveriesInView)
  const text = deliveryText(message, deliveries, root)
  const target = originTarget(root)
  const launch = isLaunchReply(message) || (isLaunchRoot(message) && message.labels.att === undefined)
  const machine = message.labels.machine ?? 'its machine'
  const attachment = attachmentOf(root.labels)
  // A saved record can predate the attachment. The reply alone cannot identify its target.
  const recipient = launch ? { name: machine, sent: `Started on ${machine}` }
    : attachment?.rid !== undefined ? { sent: 'Delivered to T3' }
      : target ? { name: target.name, sent: originText(target).sent } : { name: 'The coordinator', sent: 'Sent to the coordinator' }
  if (!text) return null
  const rid = message.labels.rid
  const state = rid === undefined ? undefined : deliveries.states[rid]
  // A launch's buttons follow its state; a message's its line, which names the state.
  const held = launch ? !message.labels.fwd && state === 'uncertain' : text === stateText.uncertain
  const stoppable = launch ? !message.labels.fwd && (state === 'uncertain' || state === 'refused' || state === 'model-unavailable' || state === 'checking')
    : text === stateText.refused || text === stateText.uncertain || text === stateText.checking
  // A refused send can still have an earlier try T3 may have taken: one the user sent again.
  const mayHaveArrived = (launch ? state !== 'refused' && state !== 'model-unavailable' : text !== stateText.refused) || (rid !== undefined && (deliveries.resends[rid] ?? 0) > 0)
  // Offer a new thread only when the destination of the failed send is known.
  const restartMachine = attachment?.rid === undefined ? attachment?.machine : undefined
  const restart = message !== root && (state === 'undeliverable' || state === 'unconfirmed') && restartMachine !== undefined && root.labels.repo !== undefined
  return (
    <>
      <span className="delivery">{message.labels.fwd && <Icon name="check" />}{text}</span>
      {launch && held && <span>Sending again may start a second thread.</span>}
      {rid && held && <SendAgain delivery={rid} sent={recipient.sent} />}
      {rid && stoppable && <StopTrying delivery={rid} mayHaveArrived={mayHaveArrived} recipient={recipient} launch={launch} />}
      {restart && (
        <Button data-variant="text" data-size="sm" disabled={deliveries.offline}
          onClick={() => openSendWork({ machine: restartMachine, repo: root.labels.repo, text: message.text })}>
          Start a new thread with this
        </Button>
      )}
    </>
  )
}

/** Send again for a held delivery: one request per held spell, retried as the same request while its answer is unknown. */
function SendAgain({ delivery, sent }: { delivery: string; sent: string }) {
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
    if (outcome.ok) await deliveries.onSaved(resendAnnouncement(outcome.state, sent))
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
function StopTrying({ delivery, mayHaveArrived, recipient, launch = false }: { delivery: string; mayHaveArrived: boolean; recipient: { name?: string; sent: string }; launch?: boolean }) {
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
    await deliveries.onSaved(outcome.state === 'sent' ? recipient.sent : 'Stopped trying')
  }
  const disabled = deliveries.offline || busy
  if (!asking) {
    return <Button data-variant="text" data-size="sm" disabled={disabled} onClick={() => setAsking(true)}>Stop trying</Button>
  }
  const alreadyTried = launch ? 'devchat will stop trying. T3 may already have started a thread.'
    : 'devchat will stop trying. An earlier try may already have reached T3.'
  const stopped = launch ? `devchat will not start this work on ${recipient.name}.`
    : recipient.name === undefined ? 'devchat will stop trying to send this message.' : `${recipient.name} will not get this message.`
  return (
    <>
      <span>{mayHaveArrived ? alreadyTried : stopped}</span>
      <Button data-variant="text" data-size="sm" disabled={disabled} aria-busy={busy ? 'true' : undefined} onClick={() => void stop()}>Stop trying</Button>
      <Button data-variant="text" data-size="sm" disabled={busy} onClick={() => setAsking(false)}>Keep trying</Button>
      {error && <span role="alert">{error}</span>}
    </>
  )
}

/** What the page announces for a Send again the app took, by what the app says came of it; `sent` once it is delivered. */
function resendAnnouncement(state: string | undefined, sent: string) {
  if (state === 'used') return 'That Send again already went; T3 has not confirmed it yet'
  if (state === 'sent') return sent
  return 'Sending again'
}

/** A post's own links line with its delivery line, for a post shown alone; nothing when it has no delivery line. */
export function DeliveryLine({ message, root = message }: { message: Message; root?: Message }) {
  const deliveries = useContext(DeliveriesInView)
  return deliveryText(message, deliveries, root) ? <p className="msg-links"><Delivery message={message} root={root} /></p> : null
}

/** What a composer that writes a message says happens to it, by the coordinator's state. */
export function messageHint(t3: T3State) {
  if (t3 === 'connected') return 'The coordinator gets it from the board.'
  if (t3 === 'off') return 'No coordinator is set up, so it stays on the board.'
  return 'The coordinator is not connected, so it waits on the board.'
}
