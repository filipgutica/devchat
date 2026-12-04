import { board, type Board, type MessageView } from '@vercel/board'
import { createHash, randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { attemptKey, attemptLine, dataLine, deliveryRecord, envelopeLine, localDate, startFailureReasons, type DeliveryState, type StartFailureReason } from '../shared/delivery.ts'
import { boardMarker, boardTextLimit, channels, isItemLaunch, isStorable, parseDeliveryId } from '../shared/layout.ts'
import { createBoardPort, type BoardPort } from './board-port.ts'
import { guardReason } from './guard.ts'
import { attachmentOf } from '../shared/items.ts'
import type { SendWork } from './send-work.ts'
import { launchTitle, titleLabel } from './origins.ts'
import { linkState, T3Error, type T3Link, type T3Message, type T3Port, type T3Status } from './t3-port.ts'
import { canMirrorRepo, channelPages, findOwn, foldThread, isAllowlisted, originEnv, readWholeThread, setLabelsUnlessDeleted, withDigest, type StateWriter } from './writer.ts'

/** The channels whose posts can be messages to the coordinator (§13): a todo or a schedule's root never is. */
const messageChannels = [channels.work, channels.msg] as const

/** One send of a delivery: the time just before it, and the attempt key its envelope carries. */
const trySchema = z.object({ at: z.iso.datetime(), key: attemptKey })
type Try = z.infer<typeof trySchema>

/**
 * Where the watch of a delivery T3 took stands (hub plan §3.3, §3.5): `watching`, its run has not
 * finished; `busy`, its run waits behind another (`queued`); `completed`, a run saw its run complete,
 * and the next run mirrors its answer; `answered`, its answer is on the board, mirrored or the
 * thread's own; `ended`, its run ended without an answer to mirror; `no-answer`, 24 hours passed with
 * no completed run.
 */
const watchStates = ['watching', 'busy', 'completed', 'answered', 'ended', 'no-answer'] as const
type WatchState = typeof watchStates[number]
const watchSchema = z.object({
  /** The rid of the work root the delivery's message is under. */
  root: z.string(),
  /** The thread the delivery went to, and the machine it is on. */
  thread: z.string(),
  env: z.string(),
  /** When the try T3 took was sent: the watch reads the thread for 24 hours from then. */
  sentAt: z.iso.datetime(),
  /** The run the envelope started, as T3 answered the send or showed the envelope. */
  runId: z.string().optional(),
  /** Without `runId`: the key of the try T3 took, by which a read finds the envelope and so its run. */
  keys: z.array(attemptKey).optional(),
  /**
   * A search that goes back one read a run: the `beforePosition` the next read takes, and whether a
   * newer page held the run's messages. Without it the next read takes the newest page.
   */
  back: z.object({ before: z.number().int(), ours: z.boolean() }).optional(),
  state: z.enum(watchStates),
})
type Watch = z.infer<typeof watchSchema>

/**
 * The bridge's own state, beside the writer's: the `epoch` it ran under; a Board read cursor per
 * message channel up to which every post is settled or `pending`; the messages a definite failure
 * left to retry, in log order, with the Board ID of their root (`pending`); and each delivery not
 * settled after a send (`attempts`, by delivery ID), with every try whose fate T3 has not shown.
 */
const bridgeStateSchema = z.object({
  epoch: z.string().nullable(),
  cursor: z.record(z.string(), z.string()),
  pending: z.array(z.object({
    rid: z.string(),
    root: z.string(),
    /** T3 refused this message's send, as opposed to it waiting behind another in its thread. */
    refused: z.literal(true).optional(),
    /** Why T3 refused it, when T3 said: a launch whose model the machine does not offer. */
    refusal: z.literal('model-unavailable').optional(),
    /** Its origin thread's machine was not reachable at the last try, so nothing was sent (hub plan §3.2). */
    unreachable: z.enum(['offline', 'link-expired']).optional(),
  })).default([]),
  attempts: z.record(z.string(), z.object({
    /** The tries T3 may have taken, oldest first. Only a definite failure removes one. */
    tries: z.array(trySchema),
    /** A run found a send's fate unknown: the bridge never sends it again on its own. */
    held: z.literal(true).optional(),
    /** The user asked to send it again (UI route, `resend`): the next run sends a new try. */
    resend: z.literal(true).optional(),
    /** The last read for the tries failed, so a queued resend waits for T3 to check them first. */
    unchecked: z.literal(true).optional(),
    /**
     * The rid of the latest Send again request taken for this delivery, and no other delivery's:
     * a replay of it asks for nothing more. A click while one is queued keeps no rid of its own.
     */
    request: z.string().optional(),
    /** How many Send again requests the bridge has sent, so the UI can tell its request went. */
    resends: z.number().int().nonnegative().default(0),
    /** T3 refused the last resend, while an earlier try is unresolved or the request stays queued. */
    refused: z.literal(true).optional(),
    /** Why T3 refused it, as for a pending message. */
    refusal: z.literal('model-unavailable').optional(),
    /**
     * A launch T3 answered: the thread it started and the try it took, saved before the root's
     * labels, so a run that failed to set them sets them from this, with no second launch.
     */
    started: z.object({ threadId: z.string(), runId: z.string().optional(), status: z.string().optional(), accepted: trySchema }).optional(),
  })),
  /** Each Stop trying request's rid, bound to the delivery it gave up. */
  stops: z.record(z.string(), z.string()).default({}),
  /**
   * The origin deliveries whose answer the bridge watches for, by delivery ID (hub plan §3.3): each
   * one T3 took under an allowlisted work root. A finished one stays a week, so its line shows.
   */
  watches: z.record(z.string(), watchSchema).default({}),
})
type BridgeState = z.infer<typeof bridgeStateSchema>
type Attempt = BridgeState['attempts'][string]

/**
 * What one message came to in a run. All but `settled` keep the later messages of its thread waiting.
 * `retry`: T3 refused its send; `model-unavailable`: T3 refused a launch's model. `offline` and `link-expired`: its origin thread's machine is not
 * reachable, so nothing was sent; `unlinked`: the links read failed, so the run could not tell;
 * `no-cutover`: its root's `env` is derived and the bridge has no cutover for the board's epoch, so the run cannot tell whether it is `unsent`.
 */
type Outcome = 'settled' | 'retry' | 'model-unavailable' | 'held' | Unreachable | 'unlinked' | 'no-cutover'
type Unreachable = 'offline' | 'link-expired'
type Pending = BridgeState['pending'][number]
/** The thread a send or read acts on, and the machine it is on when it is not the host's coordinator thread. */
type Target = { threadId: string; environmentId?: string }
/** T3 shows one of a delivery's tries (`accepted`): the run its envelope started, when T3 says. */
type Found = { runId: string | undefined; accepted: Try }
/**
 * The try T3 took, the run its envelope started, and that run's status then, as far as T3 says; for
 * a launch, the thread T3 started.
 */
type Taken = { accepted: Try; runId?: string | undefined; status?: string | undefined; threadId?: string | undefined }

/** The pending entry for a message whose delivery waits: what kept it, when anything did. */
const pendingEntry = (rid: string, root: string, outcome: Outcome): Pending => ({
  rid, root,
  ...(outcome === 'retry' || outcome === 'model-unavailable' ? { refused: true as const } : {}),
  ...(outcome === 'model-unavailable' ? { refusal: outcome } : {}),
  ...(outcome === 'offline' || outcome === 'link-expired' ? { unreachable: outcome } : {}),
})

/**
 * Whether a post is a work root the user's Send work made, which the bridge starts as a T3 thread
 * (hub plan §3.4): `by=user`, `mv=1`, with the machine's `env`, the `project`, and the `model`. It
 * is a message to deliver until it names its thread; a deleted one is not.
 */
export const isLaunchRoot = (post: MessageView) => !post.deleted && post.re === null && post.channel === channels.work
  && post.labels.by === 'user' && post.labels.mv === '1' && post.labels.rid !== undefined
  && post.labels.env !== undefined && post.labels.project !== undefined && post.labels.model !== undefined

async function readBridgeState(file: string): Promise<BridgeState | null> {
  try {
    return bridgeStateSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * The cutover, `bridge-cutover.json` beside the bridge state: the board `epoch` and the head of each
 * message channel (`heads`, a Board read cursor) when the app last started under that epoch, before
 * it took any write. Board's log orders every post across channels, whatever the clock says, so a
 * message at or before its channel's head was written before that start, and one after it since.
 * A fresh bridge state starts its cursors there. A user's message at or before the head, under a
 * root whose `env` is derived from the machine map (`originEnv`), is never delivered: it was written
 * when devchat had nowhere to send it, and reads `unsent`. It is kept apart from the bridge state.
 */
const cutoverSchema = z.object({ epoch: z.string(), heads: z.object({ [channels.work]: z.string(), [channels.msg]: z.string() }) })
type Cutover = z.infer<typeof cutoverSchema>
/** The cutover as read: undefined before it is recorded, null when its file cannot be read. */
type Recorded = Cutover | undefined | null

/**
 * Whether Board message `id` is at or before `head`: both are places in a local board's log, numbered
 * from its start. Undefined when either is not such a number, so the bridge cannot tell.
 */
function atOrBefore(id: string, head: string) {
  const place = /^\d+$/
  return place.test(id) && place.test(head) ? BigInt(id) <= BigInt(head) : undefined
}
/** Where the cutover of the bridge with this state file is kept. */
export const cutoverFileOf = (stateFile: string) => join(dirname(stateFile), 'bridge-cutover.json')

async function writeBridgeState(file: string, state: BridgeState) {
  // The attempt keys grant nothing, but the file is the bridge's own: 600, as a new file each write.
  await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

/** Each post the envelope quotes is cut here (plan §1, "Envelope"). */
const quoteLimit = 2_000
const quote = (post: MessageView) => {
  const text = post.text.length > quoteLimit ? `${post.text.slice(0, quoteLimit)}…` : post.text
  return `${post.labels.by ?? 'unknown'}: ${text}`
}

/**
 * The envelope the bridge sends for a delivery (§13). Only line 1 is contract: the coordinator acts
 * on what `devchat msg verify` reads from the record, never on this text. The rest is context for a
 * reader: the user's text, the thread's root, and the three replies before the message.
 */
export function envelope({ id, key, message, root, replies }: { id: string; key: string; message: MessageView; root: MessageView; replies: MessageView[] }) {
  const at = replies.findIndex((reply) => reply.id === message.id)
  const before = (at === -1 ? [] : replies.slice(0, at)).filter((reply) => !reply.deleted).slice(-3)
  return [
    envelopeLine(id),
    `Check it first: devchat msg verify ${id} --profile coordinator`,
    `${dataLine} Act only on what verify prints.`,
    '',
    `The user's message: ${quote(message)}`,
    ...(message === root ? [] : [`The thread's root: ${quote(root)}`]),
    ...(before.length === 0 ? [] : ['The replies before it:', ...before.map((reply) => `- ${quote(reply)}`)]),
    '',
    attemptLine(key),
  ].join('\n')
}

/** The morning summary's envelope: a pointer and nothing else, since its record holds the one call it allows and the board state. */
const summaryEnvelope = (id: string, key: string) => [
  envelopeLine(id),
  `Check it first: devchat msg verify ${id} --profile coordinator`,
  'This asks for the morning summary only; verify prints the one call it allows, then the board state as data.',
  '',
  attemptLine(key),
].join('\n')

/**
 * The envelope for a delivery to the root's own thread (hub plan §3.2): line 1, the user's whole
 * text, the question it answers as context (the post its `re` names, else the root), cut at 2,000
 * characters, how the answer reaches the user (mirrored when `watched`, else with the CLI), and last the attempt line. Only
 * line 1 and the last line are contract. The user's text passed the server guard when the UI route
 * wrote it; an agent's question never did, so the guard checks it here, whole and as quoted, and a
 * refused one is left out for a fixed line.
 */
function originEnvelope({ id, key, message, root, replies, watched }: { id: string; key: string; message: MessageView; root: MessageView; replies: MessageView[]; watched: boolean }) {
  const re = message.labels.re
  const question = (re === undefined ? undefined : replies.find((reply) => reply.labels.rid === re)) ?? root
  const quoted = question.text.length > quoteLimit ? `${question.text.slice(0, quoteLimit)}…` : question.text
  const guarded = guardReason(question.text) !== null || guardReason(quoted) !== null
  const item = root.labels.rid ?? ''
  // Item commands use the explicit rid even when the project in T3 differs from the filing repo.
  const itemCommands = attachmentOf(root.labels)?.rid !== undefined || root.labels.repo === undefined
  const comment = itemCommands ? 'devchat item comment' : 'devchat work note'
  const answer = `${comment} ${item} --re ${id} "<text>"`
  const done = itemCommands ? `devchat item update ${item} --done` : `devchat work done ${item}`
  return [
    envelopeLine(id),
    'The user answered in devchat:',
    message.text,
    '',
    'For context, the question it answers:',
    guarded ? 'The question is held by devchat\'s guard; read it in devchat.' : quoted,
    '',
    watched
      ? `Answer in this thread: devchat shows your final message to the user. Use \`${comment} --ask\` only for a new question. To close the item when the work is complete, post your answer with \`${answer}\` instead, then run \`${done}\`.`
      : `Answer with ${answer}; use --ask only for a new question. Run ${done} when the work is complete.`,
    '',
    attemptLine(key),
  ].join('\n')
}

/** How long the bridge reads a thread for the answer to a delivery, from the try T3 took (hub plan §3.3). */
const watchFor = 24 * 60 * 60 * 1000
/** How long a finished watch stays, from the try T3 took, so its line still shows. */
const keepWatchFor = 7 * 24 * 60 * 60 * 1000
/** T3 reads one run makes at most for the watches, so they never hold up the writer for long. */
const watchReads = 20
/** Messages per watch read: the newest ones hold a run that just finished. */
const watchPage = 20
/** Runs per watch read: T3's most, so a busy thread's later runs can't hide the delivery's. */
const watchRuns = 50
/** The run statuses with which T3 ends a run without completing it. */
const unfinished = new Set(['failed', 'cancelled', 'interrupted', 'rolled_back'])

/** The note the app writes when the server guard refuses a thread's answer, T3 cut it, or Board could not store it. */
export const heldAnswer = 'The thread answered, but devchat held the text. Open the thread in T3.'
/** The line after an answer cut at Board's limit. */
export const cutAnswer = 'devchat cut this answer here. Open the thread in T3 for the rest.'

/**
 * The text the app writes for a thread's answer (hub plan §3.3): the whole text, or cut so it and the
 * cut line fit Board's 10,000 characters, between code points. The server guard checks the text
 * whole and as written; a refusal, or text Board cannot store, writes `heldAnswer`. So does a text T3
 * cut: the guard never saw the rest. Null for a blank answer, which has nothing to mirror.
 */
export function mirrorText({ text, truncated }: Pick<T3Message, 'text' | 'truncated'>) {
  if (text.trim() === '') return null
  // T3 offers the rest (`itemId` and `textOffset`), 20,000 characters a read, but Board shows at
  // most 10,000: more reads only to guard a tail nobody sees would break one read a watch a run.
  if (truncated) return heldAnswer
  let shown = text
  if (text.length > boardTextLimit) {
    let end = Math.min(text.length, boardTextLimit - cutAnswer.length - 2)
    // A high surrogate last would split a code point.
    const last = text.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end -= 1
    shown = `${text.slice(0, end)}\n\n${cutAnswer}`
  }
  return guardReason(text) !== null || guardReason(shown) !== null || !isStorable(shown) ? heldAnswer : shown
}

/** The rid of the note that mirrors a delivery's answer: one per delivery, so no retry writes a second. */
const mirrorRid = (id: string) => `t3-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`

/** Whether a delivery ID is a morning summary's, `summary@<date>`. */
const isSummaryId = (id: string) => parseDeliveryId(id)?.kind === 'summary'

/** Minutes since local midnight for `HH:MM`, or for a time. */
const minuteOfDay = (time: string | Date) => (typeof time === 'string'
  ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
  : time.getHours() * 60 + time.getMinutes())

type BridgeOptions = {
  t3: T3Port
  /** A file in the app's state directory; the writer keeps its own. The cutover (`cutover`) goes beside it. */
  stateFile: string
  /**
   * The coordinator thread for a date, started when the day has none (§13, bridge step 2). S2.2
   * starts it with the brief; a failed start is a `T3Error`. It is the `to` of a message whose root
   * names no T3 thread. Without it (hub plan §3.6: the coordinator is off) such a message is not
   * delivered, and the bridge delivers only to the roots' own threads.
   */
  coordinatorThread?: (date: string) => Promise<string>
  /**
   * The morning summary: `time`, the host's local `HH:MM` from which each day's summary is due
   * (`coordinator.summaryTime`), and `state`, the board state its record carries for a date (the
   * coordinator's `summaryState`), read when the record is written. Without it the bridge sends no summary.
   */
  summary?: { time: string; state: (date: string) => Promise<string> }
  openBoard?: () => Board
  now?: () => Date
  /** Milliseconds between the app's start's tries to read Board for its cutover. */
  cutoverRetry?: number
  /** Messages per reconciliation read; T3 answers at most 100. */
  readLimit?: number
  /** Reads one reconciliation makes at most before it counts as failed: 50 pages of 100 hold any day's coordinator thread. */
  readPages?: number
  /** Posts per channel one deliveries read scans past the cursor for messages a run has not reached. */
  scanLimit?: number
  /**
   * Mirrors a thread's answer onto the board (hub plan §3.3): the writer's `mirror`, and the host's
   * allowlist, whose roots' deliveries are watched. Without it the bridge watches nothing.
   */
  mirror?: { write: StateWriter['mirror']; allowlist: readonly string[] }
  /** The host's machine map: a root with `machine` and `thread` but no `env` is delivered to the machine it names (`originEnv`). */
  machines?: Readonly<Record<string, string>>
  /** Item requests repeat the route's check and project their attachment through the writer. */
  itemLaunch?: { check: SendWork['check']; serialize: StateWriter['serialize']; allowlist: readonly string[] }
}

/** The newest undeliverable records one deliveries read adds, asked for or not. */
const standingLimit = 100

/**
 * The bridge (§13): one loop in the app, after the state writer's pass, that forwards the user's
 * messages. For each post in `work` and `msg` after its cursor, in log order, it keeps the user's
 * messages: a root in `msg` and a reply with `kind=answer`, a typed answer or an accepted reaction,
 * without `fwd`. A message under a root that names its T3 thread (`env` and `thread`) goes to that
 * thread, on the root's machine, once the host's links show the machine reachable (hub plan §3.1,
 * §3.2); any other goes to the day's coordinator thread, and only while a coordinator is set. For each
 * it writes the delivery record `out:<rid>` once, sends
 * the envelope to the record's `to`, sets `fwd=<to>` on the message, and only then moves past it. A
 * message it cannot settle waits among the held attempts or the pending retries, and holds back the
 * later messages of its own thread, so two replies to one root arrive in order.
 *
 * Two guarantees are kept apart (plan §1): `fwd` says T3 accepted the send. The bridge records an
 * attempt before each send; a delivery with an attempt and no `fwd` is uncertain, and before a
 * resend the bridge reads the record's `to` thread back to its start for a message sent into it
 * whose last line carries the attempt's key. Found: it marks and sends nothing. A definite
 * failure clears the attempt and is retried.
 */
export function createBridge({ t3, stateFile, coordinatorThread, summary, openBoard = () => board(), now = () => new Date(), cutoverRetry = 2_000, readLimit = 100, readPages = 50, scanLimit = 500, mirror, machines = {}, itemLaunch }: BridgeOptions) {
  /**
   * The T3 thread a message under this root is answered in (hub plan §3.1): the root's own `thread`,
   * on the machine its `env` names, or for an older root without `env`, the machine map's entry for
   * its `machine` (`originEnv`). Null when the root lacks either, as a message root in `msg` does.
   */
  const originOf = (root: MessageView) => {
    const attachment = attachmentOf(root.labels)
    if (!attachment) return null
    const env = originEnv(attachment, machines)
    return env === undefined ? null : { ...attachment, env }
  }

  /** Whether a message under this root goes to its own thread on a machine the map gives, as the root names no `env`. */
  const derived = (root: MessageView) => attachmentOf(root.labels)?.env === undefined && originOf(root) !== null

  /**
   * Whether `message` was written before the app's start that recorded `boundary`. Undefined when the
   * bridge cannot tell: no cutover for the board's epoch, or a Board ID it cannot order.
   */
  const beforeCutover = (boundary: Cutover | null, message: MessageView) => {
    const head = boundary?.heads[message.channel as keyof Cutover['heads']]
    return head === undefined ? undefined : atOrBefore(message.id, head)
  }

  /**
   * Whether `message` came `beforeCutover` under a root whose `env` is derived: then devchat had
   * nowhere to send it, so it is never sent now (`unsent`), and the user sends it again.
   */
  const predates = (boundary: Cutover | null, message: MessageView, root: MessageView) => derived(root) ? beforeCutover(boundary, message) : false

  const cutoverFile = cutoverFileOf(stateFile)

  /** Whether the bridge logged that it cannot read the cutover file, so it says so once, not on every run. */
  let unreadableLogged = false

  /**
   * The cutover; undefined before `cutover` wrote it; null when the file is there but cannot be read
   * as one, which is logged once. The file is read again each time, so a fixed one counts at once.
   */
  async function readCutover(): Promise<Recorded> {
    try {
      return cutoverSchema.parse(JSON.parse(await readFile(cutoverFile, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      // The reason only: a parse error would quote the file.
      const reason = (error as NodeJS.ErrnoException).code ?? (error instanceof SyntaxError ? 'not JSON' : 'not a cutover')
      if (!unreadableLogged) console.error(`devchat: bridge: cannot read ${cutoverFile} (${reason}); replies under a root without env wait until it is fixed`)
      unreadableLogged = true
      return null
    }
  }

  /** The cutover for the board's `epoch`: null when none is recorded for it, or its file cannot be read. */
  async function boundaryFor(epoch: string | null) {
    const recorded = await readCutover()
    return recorded && recorded.epoch === epoch ? recorded : null
  }

  /**
   * The app's start, before it takes any write (`main.ts`): records the cutover when none is recorded
   * for the board's epoch, and answers it. It waits for the board marker's epoch, reads each message
   * channel's head, and reads the epoch again; when the epoch changed meanwhile, it reads both again.
   * While Board does not answer, as when the host starts before Board has written the token the app
   * reads, it tries again every `cutoverRetry` ms, with a new client each time, and logs each new
   * reason once. A start whose cutover matches the epoch reads no head. A file it cannot read is left
   * for the user to fix, with no Board read, and answers null: the app still starts, and only the
   * messages the cutover decides wait (`no-cutover`), or every message while the bridge has no state.
   */
  async function cutover(): Promise<Cutover | null> {
    const recorded = await readCutover()
    if (recorded === null) return null
    let logged: string | undefined
    const retry = async (reason: string) => {
      if (reason !== logged) console.error(`devchat: bridge: cannot record the cutover yet (${reason}); the app starts once it can`)
      logged = reason
      await delay(cutoverRetry)
    }
    for (;;) {
      let read: Cutover
      try {
        const port = createBoardPort(openBoard())
        const epoch = await boardEpoch(port)
        if (epoch === null) {
          await retry('the board marker has no epoch')
          continue
        }
        if (recorded?.epoch === epoch) return recorded
        read = { epoch, heads: { [channels.work]: await headOf(port, channels.work), [channels.msg]: await headOf(port, channels.msg) } }
        if (await boardEpoch(port) !== epoch) continue
      } catch (error) {
        await retry(error instanceof Error ? error.message : String(error))
        continue
      }
      await writeFile(`${cutoverFile}.tmp`, JSON.stringify(read), { mode: 0o600 })
      await rename(`${cutoverFile}.tmp`, cutoverFile)
      return read
    }
  }

  /** The place in Board's log a read of the channel answers now: every message it has is at or before it, every later one after. */
  const headOf = async (port: BoardPort, channel: string) => (await port.readChannel(channel, { limit: 1 })).cursor

  /** The cutover for the run in progress, which `deliver` compares against: null when the board's epoch has none. */
  let runBoundary: Cutover | null = null

  let status: T3Status = { state: 'not-connected' }
  /**
   * The day's coordinator thread, the `to` of a record whose root names no T3 thread. Only a message
   * with such a root reaches it, and without `coordinatorThread` none is delivered (`recordFor`), so
   * this throws only if that rule breaks.
   */
  const dayThread = (date: string) => {
    if (!coordinatorThread) throw new Error('the bridge has no coordinator thread to deliver to')
    return coordinatorThread(date)
  }
  /** The summary records the bridge said it cannot use, so each is logged once, not on every run that day. */
  const unusableSummaries = new Set<string>()

  /**
   * Whether the record's `to` thread holds the envelope of any of these tries, and the run it started: a message sent into
   * the thread (`role: 'user'`; the agent may quote one) whose last line carries a try's key. Only the
   * key counts, never a time, so T3's clock can't make a delivered envelope read as absent; each key is
   * random and used once. Line 1 alone proves nothing: another sender, or an older send, can repeat it.
   * It reads back a page at a time from each page's `earlierPosition` to the thread's start, which T3
   * marks with a null one, at most `readPages` pages: `unknown` past them, or when a page does not
   * move back past the last, so a misbehaving read ends rather than loops. A page with messages must
   * name its oldest one's position as `earlierPosition`: any other cursor could skip a message, so
   * it is `unknown`. An empty page with a numeric `earlierPosition` reads on from it; only a peer that
   * gives none ends at an empty page. Only an intact message matches; with no match, a message sent
   * into the thread whose text T3 cut makes the read `unknown`, since it may be a try.
   */
  async function sentSince({ threadId, environmentId }: Target, tries: Try[]): Promise<Found | 'absent' | 'unknown'> {
    const keys = new Map(tries.map((one) => [attemptLine(one.key), one]))
    const shows = ({ role, text, truncated }: T3Message) => role === 'user' && !truncated && keys.has(text.split('\n').at(-1) ?? '')
    // A message sent into the thread whose text T3 cut may be one of the tries: without a match, the read proves nothing.
    let cut = false
    const absent = () => (cut ? 'unknown' : 'absent')
    let beforePosition: number | undefined
    for (let page = 0; page < readPages; page += 1) {
      const { messages, earlierPosition } = await t3.read({ threadId, limit: readLimit, ...(beforePosition === undefined ? {} : { beforePosition }), ...(environmentId === undefined ? {} : { environmentId }) })
      const shown = messages.find(shows)
      const accepted = shown && keys.get(shown.text.split('\n').at(-1) ?? '')
      if (shown && accepted) return { runId: shown.runId, accepted }
      cut ||= messages.some(({ role, truncated }) => role === 'user' && truncated)
      if (earlierPosition === null) return absent()
      const oldest = messages[0]?.position
      if (oldest !== undefined && earlierPosition !== undefined && earlierPosition !== oldest) return 'unknown'
      const next = earlierPosition ?? oldest
      if (next === undefined) return absent()
      if (beforePosition !== undefined && next >= beforePosition) return 'unknown'
      beforePosition = next
    }
    return 'unknown'
  }

  /**
   * Whether T3 shows one of the tries: found, with the run its envelope started, `absent`, `gone`
   * when a read confirms the thread does not exist, or `unknown` when the read failed otherwise. A
   * lost connection throws.
   */
  async function reconcile(target: Target, tries: Try[]): Promise<Found | 'absent' | 'gone' | 'unknown'> {
    try {
      return await sentSince(target, tries)
    } catch (error) {
      if (!(error instanceof T3Error) || error.state) throw error
      noteTimeout(target.environmentId, error)
      return error.kind === 'definite' && await threadMissing(target) ? 'gone' : 'unknown'
    }
  }

  /**
   * The delivery record for this message, written once with a new nonce: `env` is set when its `to`
   * is the root's own thread, read from the record (`to` equals its `thread`), so an existing record
   * keeps the target it was written with. Null when the record cannot be used; `untargeted` when no
   * record exists and the message has nowhere to go: its root names no thread and no coordinator is set;
   * `unsent` when no record exists and the message `predates` this release under a derived `env`;
   * `no-cutover` when it could, but the bridge cannot tell: no cutover for the board's epoch.
   */
  async function recordFor(port: BoardPort, id: string, message: MessageView, root: MessageView, boundary: Cutover | null) {
    const existing = await findOwn(port, `out:${id}`)
    if (existing) {
      const { to, thread, env } = existing.labels
      const usable = !existing.deleted && existing.channel === channels.out && existing.re === null && to !== undefined && existing.labels.kind !== 'launch'
      return usable ? { id: existing.id, to, ...(to === thread && env !== undefined ? { env } : {}), undeliverable: existing.labels.undeliverable !== undefined } : null
    }
    if (!targeted(root, message)) return 'untargeted'
    const before = predates(boundary, message, root)
    if (before === undefined) return 'no-cutover'
    if (before) return 'unsent'
    const origin = originOf(root)
    const date = localDate(now())
    const to = origin ? origin.thread : await dayThread(date)
    // The record keeps the `env` it was sent to, derived or not, so a later run sends to the same machine.
    const { repo, dest } = root.labels
    const { machine, thread, env } = origin ?? attachmentOf(root.labels) ?? (root.labels.item === '1' ? {} : root.labels)
    const { channel, ...record } = deliveryRecord({
      id,
      kind: message === root ? 'order' : 'answer',
      src: id,
      root: root.labels.rid ?? id,
      ...(message !== root && message.labels.re !== undefined ? { re: message.labels.re } : {}),
      date,
      to,
      nonce: randomBytes(16).toString('hex'),
      ...Object.fromEntries(Object.entries({ repo, machine, env, thread, dest }).filter(([, value]) => value !== undefined)),
    })
    const posted = await port.post(channel, withDigest(record))
    return { id: posted.id, to, ...(origin ? { env: origin.env } : {}), undeliverable: false }
  }

  /**
   * The host's links, read once per run when a delivery to a root's own thread first needs them
   * (`reach`); `run` resets it. Null when the read failed in a way that says nothing of the connection.
   */
  let links: Promise<{ host: string; links: Map<string, T3Link> } | null> | undefined
  /**
   * The machines where a send or read ran out of time in this run (`run` resets it): one that links as
   * reachable but does not answer then costs one timeout a run, not one per delivery, while the writer waits.
   */
  const timedOut = new Set<string>()
  /** Notes a call on another machine that ran out of time; its other deliveries wait for the next run. */
  const noteTimeout = (environmentId: string | undefined, error: T3Error) => {
    if (environmentId !== undefined && error.reason === 'timeout') timedOut.add(environmentId)
  }

  /**
   * Whether T3 can reach the machine `env` names now (hub plan §3.2), matched by environment ID,
   * never by a machine's name: the host's own environment is reachable without a link; a link T3
   * says expired, or whose `expiresAt` passed, is `link-expired`; any other link not `reachable`, or
   * an environment the host neither is nor links to, is `offline`. `unlinked` when the links read
   * failed, or a call there ran out of time earlier in this run; a lost connection throws, which ends the run.
   */
  async function reach(env: string): Promise<'reachable' | Unreachable | 'unlinked'> {
    links ??= t3.links().then(
      (read) => ({ host: read.environmentId, links: new Map(read.links.map((link) => [link.environmentId, link])) }),
      (error: unknown) => {
        if (!(error instanceof T3Error) || error.state) throw error
        console.error('devchat: bridge: T3 did not list the host\'s links; deliveries to other machines wait for the next run')
        return null
      },
    )
    const known = await links
    if (!known || timedOut.has(env)) return 'unlinked'
    return linkState({ env, host: known.host, links: [...known.links.values()], now: now() })
  }

  /** The `environmentId` a call on `env` takes: none on the host's own machine, as T3 asks ("Omit for this one"). Read after `reach`. */
  async function onMachine(env: string) {
    return (await links)?.host === env ? {} : { environmentId: env }
  }

  /**
   * Whether `message` under `root` has somewhere to go: its root's own thread, the thread a launch
   * root starts, or the coordinator while one is set. An answer under a launch root goes only to the
   * thread it started: before that it waits behind the root, and once the launch stopped it has none.
   */
  const isLaunchReply = (message: MessageView) => !message.deleted && message.re !== null
    && message.channel === channels.work && isItemLaunch(message.labels)

  const targeted = (root: MessageView, message: MessageView = root) => isLaunchReply(message) || originOf(root) !== null
    || (isLaunchRoot(root) ? message === root : coordinatorThread !== undefined)

  /** Whether `message` may be a message to deliver, from its own labels alone: a launch root is one until T3 started its thread. */
  const isCandidate = (message: MessageView) => !message.deleted && message.labels.by === 'user'
    && message.labels.local !== '1' && message.labels.fwd === undefined && message.labels.rid !== undefined
    && (message.re === null ? message.channel === channels.msg || (isLaunchRoot(message) && !attachmentOf(message.labels)) : message.labels.kind === 'answer' || isLaunchReply(message))

  /**
   * Whether T3 confirms the thread is gone: a read that answers `thread-missing`. Any other
   * failure, a timeout among them, proves nothing; a connection failure ends the run.
   */
  async function threadMissing({ threadId, environmentId }: Target) {
    try {
      await t3.read({ threadId, limit: 1, ...(environmentId === undefined ? {} : { environmentId }) })
      return false
    } catch (error) {
      if (!(error instanceof T3Error) || error.state) throw error
      noteTimeout(environmentId, error)
      return error.reason === 'thread-missing'
    }
  }

  /**
   * The message as its thread shows it now, if it can be delivered: the page a run read may predate
   * a deletion. A message that is gone, whose root is gone, or whose bound question is no live
   * question in its thread cannot pass `verify`.
   */
  async function liveMessage(port: BoardPort, message: MessageView) {
    if (!isCandidate(message)) return null
    const { root, replies } = await readWholeThread(port, message.re ?? message.id)
    const shown = message.re === null ? root : replies.find((reply) => reply.id === message.id)
    const asked = shown?.labels.re === undefined
      || replies.some((reply) => !reply.deleted && reply.labels.rid === shown.labels.re && reply.labels.kind === 'ask')
    if (root.deleted || !shown || !isCandidate(shown) || !asked) return null
    return { shown, root, replies }
  }

  /**
   * Forwards one post if it is a message not yet forwarded. `settled`: forwarded, not a message, or
   * never deliverable. `held`: T3 may have a try, so the bridge sends nothing more on its own.
   * `retry`: a definite failure that a later run retries. A connection failure throws, so the run
   * stops before the message.
   */
  async function deliver(port: BoardPort, state: BridgeState, message: MessageView): Promise<Outcome> {
    const live = await liveMessage(port, message)
    if (!live) return 'settled'
    const id = message.labels.rid ?? ''
    if ((live.shown === live.root && isLaunchRoot(live.root)) || isLaunchReply(live.shown)) {
      return launch({ port, state, message: live.shown, root: live.root })
    }
    const record = await recordFor(port, id, live.shown, live.root, runBoundary)
    if (record === 'untargeted' || record === 'unsent') return 'settled'
    if (record === 'no-cutover') return record
    if (!record) {
      console.error(`devchat: bridge: out:${id} is not a record the app can use; message ${id} is not forwarded`)
      return 'settled'
    }
    if (record.undeliverable) return 'settled'
    // One check decides both what the envelope says and whether the bridge watches for the answer.
    const { to, env } = record
    const watched = env !== undefined && mirrors(live.root)
    const write = env === undefined ? envelope : originEnvelope
    const target: Target = { threadId: to, ...(env === undefined ? {} : { environmentId: env }) }
    return forward({
      port, state, id, record: record.id, env, target,
      call: (key) => t3.send({ ...target, message: write({ id, key, message: live.shown, root: live.root, replies: live.replies, watched }), clientRequestId: id }),
      mark: () => setLabelsUnlessDeleted(port, message.id, { set: { fwd: to } }),
      ...(watched && env !== undefined ? { watch: () => ({ root: live.root.labels.rid ?? '', thread: to, env }) } : {}),
    })
  }

  /**
   * Starts the T3 thread of a launch root (hub plan §3.4): the record `out:<rid>` (kind `launch`)
   * once, then `t3_thread_launch` on the root's machine, in its `project`, with its `model`, the
   * user's text as the first message, and `clientRequestId` the rid, so a retry in the same token
   * session starts no second thread. The first message ends with the attempt line, so a watch whose
   * launch answer named no run finds the run by it. Once T3 answers the thread's ID, the root gets
   * `thread`, devchat's `title` for it, and `fwd`, in one update, and the bridge watches its first
   * turn for the report (§3.3). A launch answer that was lost holds it: no read can find a thread
   * T3 may have started, so only Send again launches again, and that may start a second thread.
   */
  async function launch({ port, state, message, root }: { port: BoardPort; state: BridgeState; message: MessageView; root: MessageView }): Promise<Outcome> {
    const id = message.labels.rid ?? ''
    const rootRid = root.labels.rid ?? ''
    const { env = '', project = '', model = '', machine } = message.labels
    const { repo } = root.labels
    const item = isLaunchReply(message) ? itemLaunch : undefined
    if (message !== root && !item) throw new Error('item launches require the state writer and route check')
    const existing = await findOwn(port, `out:${id}`)
    let record: string
    if (existing) {
      if (existing.deleted || existing.channel !== channels.out || existing.re !== null || existing.labels.kind !== 'launch') {
        console.error(`devchat: bridge: out:${id} is not a record the app can use; ${id} is not started`)
        return 'settled'
      }
      if (existing.labels.undeliverable !== undefined) return 'settled'
      record = existing.id
    } else {
      const { channel, ...input } = deliveryRecord({
        id, kind: 'launch', src: id, root: rootRid, date: localDate(now()), nonce: randomBytes(16).toString('hex'),
        ...Object.fromEntries(Object.entries({ repo, machine, env }).filter(([, value]) => value !== undefined)),
      })
      record = (await port.post(channel, withDigest(input))).id
    }
    const attempt = state.attempts[id]
    // A held attempt gets no second dispatch check until the user asks to try again.
    if (item && !attempt?.started && (!attempt?.tries.length || attempt.resend)) {
      const checked = repo !== undefined && !isAllowlisted(repo, item.allowlist) ? { refused: 'repo' }
        : guardReason(message.text) ? { refused: 'guard' } : await item.check({ machine: machine ?? '', project, model })
      const reason = 'refused' in checked ? checked.refused : checked.env !== env ? 'machine' : null
      if (reason) {
        await port.setLabels(record, { set: { undeliverable: reason, ...(attempt?.tries.length ? { unconfirmed: '1' } : {}) } })
        return 'settled'
      }
    }
    const title = item
      ? titleLabel(`${launchTitle(message.text)} · ${repo ?? 'Inbox'}`) ?? launchTitle(message.text)
      : launchTitle(message.text)
    return forward({
      port, state, id, record, env, target: null,
      call: async (key) => t3.launch({ title, projectId: project, model, message: `${message.text}\n\n${attemptLine(key)}`, clientRequestId: id, ...await onMachine(env) }),
      mark: async ({ threadId }) => {
        if (!threadId) throw new Error('T3 answered a launch without a thread ID')
        if (!item) return setLabelsUnlessDeleted(port, root.id, { set: { thread: threadId, title, fwd: threadId } })
        await item.serialize(async () => {
          const fresh = await findOwn(port, `app:${id}`)
          if (!fresh || fresh.deleted) return
          if (fresh.labels.fwd !== threadId || fresh.labels.title !== title) {
            await setLabelsUnlessDeleted(port, message.id, { set: { title, fwd: threadId } })
          }
          const projected = await foldThread(port, root.id)
          if (projected.att !== id) {
            const current = await findOwn(port, `app:${id}`)
            if (current && !current.deleted) throw new Error('the launch attachment was not projected')
          }
        })
      },
      ...(mirrors(root) ? { watch: ({ threadId }: Taken) => ({ root: rootRid, thread: threadId ?? '', env }) } : {}),
    })
  }

  /**
   * Whether the bridge watches for the answer to a delivery under this root (hub plan §3.3): with a
   * mirror set, a work root whose repo is on the allowlist. A thread devchat started itself is H4's.
   */
  const mirrors = (root: MessageView) => mirror !== undefined && root.channel === channels.work && root.labels.rid !== undefined
    && canMirrorRepo(root.labels.repo, mirror.allowlist)

  /**
   * Sends a try of a delivery whose record is written and usable, or settles it from its earlier
   * tries: the part of a delivery a message, a launch, and the morning summary share. `call` sends one
   * try with its attempt key; `mark` records that T3 took it (`fwd`, and for a launch the thread).
   */
  async function forward({ port, state, id, record, env, target, call, mark: setTaken, watch }: {
    port: BoardPort; state: BridgeState; id: string
    /** The record's Board ID, which a confirmed gone thread marks. */
    record: string
    /** The machine a delivery to a root's own thread, or a launch, goes to: checked for reachability first. None for the coordinator. */
    env: string | undefined
    /**
     * The thread the tries go to: a run reads it for their keys, and checks whether it is gone when
     * a send fails. Null for a launch, which has no thread before T3 answers.
     */
    target: Target | null
    call: (key: string) => Promise<Omit<Taken, 'accepted'>>
    mark: (taken: Taken) => Promise<void>
    /** The delivery's answer is watched for once T3 takes it: its root and the thread it went to. */
    watch?: (taken: Taken) => Pick<Watch, 'root' | 'thread' | 'env'>
  }): Promise<Outcome> {
    const save = () => writeBridgeState(stateFile, state)
    // The watch is saved before `fwd`, so no crash leaves a delivery T3 took unwatched; until the
    // attempt goes, the watch waits, and one whose message never gets `fwd` is dropped (`runWatches`).
    // The 24 hours start at the try T3 took, not the first: an earlier one may have timed out.
    // Without a run, a send's watch looks for the try T3 showed; a launch's for each of its tries,
    // since T3 answers a retry with the thread an earlier try may have started (`clientRequestId`).
    const mark = async (taken: Taken) => {
      const { accepted, runId, status, threadId } = taken
      const attempt = state.attempts[id]
      const started = !target && attempt !== undefined && threadId !== undefined
      if (started) attempt.started = { ...taken, threadId }
      if (watch) {
        const keys = target ? [accepted.key] : (attempt?.tries ?? [accepted]).map(({ key }) => key)
        state.watches[id] = {
          ...watch(taken), sentAt: accepted.at, ...(runId ? { runId } : { keys }), state: status === 'queued' ? 'busy' : 'watching',
        }
      }
      if (started || watch) await save()
      await setTaken(taken)
      delete state.attempts[id]
      await save()
      return 'settled' as const
    }
    // The record keeps its `to` and is never written again: only a read that confirms the thread is
    // gone marks it, so a later run skips it and the thread's later messages go on. With a try T3
    // may have taken before the thread went, `unconfirmed=1` goes in the same update, so no crash
    // can drop it.
    const gone = async () => {
      const unresolved = (state.attempts[id]?.tries.length ?? 0) > 0
      await port.setLabels(record, { set: { undeliverable: 'to-missing', ...(unresolved ? { unconfirmed: '1' } : {}) } })
      delete state.attempts[id]
      await save()
      console.error(`devchat: bridge: the thread out:${id} goes to is gone; it is not delivered`)
      return 'settled' as const
    }
    const hold = async (attempt: Attempt) => {
      if (!attempt.held) console.error(`devchat: bridge: out:${id} may have reached T3; it is held until T3 shows it or the user sends it again`)
      attempt.held = true
      await save()
      return 'held' as const
    }

    const attempt = state.attempts[id]
    // A launch T3 answered whose root a run did not label: only Board is left to write, so whether
    // T3 reaches the machine now does not matter.
    if (attempt?.started) return mark(attempt.started)
    // A root's own thread on a machine T3 cannot reach now: nothing is sent or read there this run.
    // A delivery the bridge already tried stays as it stands; a new one waits, and says why. Its
    // earlier tries go unchecked, so a queued Send again reads `checking`, which Stop trying ends.
    if (env !== undefined) {
      const reached = await reach(env)
      if (reached !== 'reachable') {
        if (!attempt) return reached
        if (attempt.tries.length > 0 && !attempt.unchecked) {
          attempt.unchecked = true
          await save()
        }
        return 'held'
      }
    }
    // A launch's tries: no thread to read, so only the user's Send again launches again.
    if (attempt && attempt.tries.length > 0 && !target) {
      delete attempt.unchecked
      if (!attempt.resend) return hold(attempt)
    }
    // Tries whose fate is unknown: a lost answer, or a run that died after recording one. Only a
    // try's key in the `to` thread marks the delivery; otherwise it is held and never sent again on
    // its own, since T3 may still show a try later. Each run reads again, before any send.
    if (attempt && attempt.tries.length > 0 && target) {
      const check = await reconcile(target, attempt.tries).catch(async (error: unknown) => {
        // A lost connection stops the run, and the check did not happen either way.
        attempt.unchecked = true
        await save()
        throw error
      })
      if (typeof check === 'object') return mark(check)
      if (check === 'gone') return gone()
      if (check === 'unknown') attempt.unchecked = true
      else delete attempt.unchecked
      if (check === 'unknown' || !attempt.resend) return hold(attempt)
    }
    return sendTry({ id, env, call, state, attempt: attempt ?? { tries: [], resends: 0 }, mark, gone: target ? { target, mark: gone } : null, hold })
  }

  /**
   * Sends one new try, recorded before the send. A lost answer holds the delivery. A definite
   * failure removes only this try: with earlier tries still unresolved, or a resend the user asked
   * for, the delivery stays held and the request stays queued; otherwise it is retried next run.
   */
  async function sendTry({ id, env, call, state, attempt, mark, gone, hold }: {
    id: string; env: string | undefined; call: (key: string) => Promise<Omit<Taken, 'accepted'>>; state: BridgeState; attempt: Attempt
    mark: (taken: Taken) => Promise<Outcome>; hold: (attempt: Attempt) => Promise<Outcome>
    /** The thread a refused send went to, read to tell whether it is gone, and what then; null for a launch. */
    gone: { target: Target; mark: () => Promise<Outcome> } | null
  }): Promise<Outcome> {
    const resent = attempt.resend === true
    if (resent) attempt.resends += 1
    const sent: Try = { at: now().toISOString(), key: randomBytes(16).toString('hex') }
    attempt.tries.push(sent)
    delete attempt.resend
    state.attempts[id] = attempt
    await writeBridgeState(stateFile, state)
    let taken: Omit<Taken, 'accepted'>
    try {
      taken = await call(sent.key)
    } catch (error) {
      if (!(error instanceof T3Error)) throw error
      noteTimeout(env, error)
      if (error.kind === 'uncertain') {
        delete attempt.refused
        delete attempt.refusal
        await hold(attempt)
        if (error.state) throw error
        return 'held'
      }
      // T3 certainly did not take this try: only it goes, also when the connection is lost.
      attempt.tries = attempt.tries.filter((one) => one !== sent)
      if (resent) attempt.resend = true
      const unresolved = resent || attempt.tries.length > 0
      if (!unresolved) delete state.attempts[id]
      await writeBridgeState(stateFile, state)
      // A root's own thread that runs above the token's level refuses only its own sends (hub plan
      // §3.5), and a launch above it only itself: it pauses like any refused send, and the connection
      // and the other threads go on.
      const threadRefusal = error.state === 'mode-denied' && env !== undefined
      if (error.state && !threadRefusal) throw error
      if (gone && await threadMissing(gone.target)) return gone.mark()
      console.error(`devchat: bridge: T3 refused out:${id}; retrying next run: ${error.message}`)
      const model = error.reason === 'model-unavailable'
      if (!unresolved) return model ? 'model-unavailable' : 'retry'
      attempt.refused = true
      if (model) attempt.refusal = 'model-unavailable'
      else delete attempt.refusal
      return hold(attempt)
    }
    // A send that went through proves the connection; the status check's `expiresAt` still holds.
    if (status.state !== 'connected') status = { state: 'connected' }
    return mark({ ...taken, accepted: sent })
  }

  /** The board's epoch, from its marker; null before one is set. */
  const boardEpoch = async (port: BoardPort) => (await findOwn(port, boardMarker.id))?.labels.epoch ?? null

  /** The bridge state if it belongs to the board's current epoch: an older one says nothing about this board. */
  async function currentState(port: BoardPort) {
    const state = await readBridgeState(stateFile)
    return state !== null && state.epoch === await boardEpoch(port) ? state : null
  }

  /** Whether the bridge logged that it cannot start its state without a cutover for the epoch, so it says so once. */
  let unstartedLogged = false

  /**
   * The bridge state under the board's `epoch`. With none saved, or one from another epoch, each
   * channel's cursor starts at the head the cutover recorded for this epoch, at the app's start: the
   * first run, whenever it comes, skips only what came before that start, and a message the app took
   * since always goes, whatever the clock says. Null, with nothing saved, while the epoch has no
   * cutover: its file cannot be read, or the epoch changed while the app runs. A fixed file starts the
   * state on the next run; a new epoch, at the app's next start, which records its cutover. A restore
   * changes the epoch only with the app stopped; a change under a running app is unsupported, and a
   * run already under way may still send what the restored board took.
   */
  async function loadState(epoch: string | null, boundary: Cutover | null) {
    const state = await readBridgeState(stateFile)
    if (state !== null && state.epoch === epoch) return state
    if (boundary === null) {
      if (!unstartedLogged) console.error(`devchat: bridge: no message is sent until the app restarts, or ${cutoverFile} is fixed: the bridge starts its cursor from the cutover the app records at its start, and it has none for the board's epoch`)
      unstartedLogged = true
      return null
    }
    const fresh: BridgeState = { epoch, cursor: { ...boundary.heads }, pending: [], attempts: {}, stops: {}, watches: {} }
    await writeBridgeState(stateFile, fresh)
    return fresh
  }

  /**
   * Attempts first: each run reads again for a held send, and sends one the user asked to send
   * again. A delivery still held, or one to retry, blocks the later messages of its thread. One that
   * ended, also in a run that died before it saved (forwarded, deleted, or undeliverable), is retired.
   */
  async function runAttempts(port: BoardPort, state: BridgeState, blocked: Set<string>) {
    const retire = async (id: string) => {
      if (!(id in state.attempts)) return
      delete state.attempts[id]
      await writeBridgeState(stateFile, state)
    }
    for (const id of Object.keys(state.attempts)) {
      // A summary delivers no message: `runSummary` settles its attempts.
      if (isSummaryId(id)) continue
      const message = await findOwn(port, `app:${id}`)
      if (!message) {
        await retire(id)
        continue
      }
      const root = message.re ?? message.id
      if (blocked.has(root)) continue
      const outcome = await deliver(port, state, message)
      if (outcome === 'settled') {
        await retire(id)
        continue
      }
      blocked.add(root)
      // Only a message whose attempt went waits among the pending; a held one stays an attempt.
      if (outcome !== 'held') {
        state.pending.push(pendingEntry(id, root, outcome))
        await writeBridgeState(stateFile, state)
      }
    }
  }

  /** The messages a definite failure left, in log order; one that fails again blocks its thread. */
  async function runPending(port: BoardPort, state: BridgeState, blocked: Set<string>) {
    for (const item of [...state.pending]) {
      if (blocked.has(item.root)) continue
      const message = await findOwn(port, `app:${item.rid}`)
      const outcome = message ? await deliver(port, state, message) : 'settled'
      if (outcome !== 'settled') blocked.add(item.root)
      // A message that still waits stays here, with what keeps it now; a held one waits among the attempts.
      state.pending = outcome === 'settled' || outcome === 'held'
        ? state.pending.filter((other) => other !== item)
        : state.pending.map((other) => (other === item ? pendingEntry(item.rid, item.root, outcome) : other))
      await writeBridgeState(stateFile, state)
    }
  }

  /** The posts after the cursor, in log order; a message in a blocked thread waits in `pending`. */
  async function runChannels(port: BoardPort, state: BridgeState, blocked: Set<string>) {
    for (const channel of messageChannels) {
      for await (const page of channelPages(port, channel, state.cursor[channel] ?? '0')) {
        for (const message of page.messages) {
          const root = message.re ?? message.id
          const outcome = blocked.has(root) && isCandidate(message) ? 'behind' : await deliver(port, state, message)
          if (outcome !== 'settled') blocked.add(root)
          if (outcome === 'behind') state.pending.push({ rid: message.labels.rid ?? '', root })
          else if (outcome !== 'settled' && outcome !== 'held') state.pending.push(pendingEntry(message.labels.rid ?? '', root, outcome))
          state.cursor[channel] = message.id
          await writeBridgeState(stateFile, state)
        }
      }
    }
  }

  /**
   * The morning summary (§13, DC-38), once `summary.time` has passed on the host's date: the record
   * `out:summary@<date>` once, with the board state of that moment, its pointer sent like any
   * message's, and then `fwd` on the record. An
   * existing record keeps its `to`. A day the bridge missed gets no summary late, and an earlier
   * day's unsettled tries are dropped: the record stays, and nothing sends it again.
   */
  async function runSummary(port: BoardPort, state: BridgeState, restoredOn?: string) {
    if (summary === undefined) return
    const date = localDate(now())
    // The old epoch may already have sent this day's summary after the backup.
    if (date === restoredOn) return
    const id = `summary@${date}`
    const stale = Object.keys(state.attempts).filter((other) => isSummaryId(other) && other !== id)
    if (stale.length > 0) {
      for (const other of stale) delete state.attempts[other]
      await writeBridgeState(stateFile, state)
    }
    if (minuteOfDay(now()) < minuteOfDay(summary.time)) return
    const existing = await findOwn(port, `out:${id}`)
    if (existing && (existing.labels.fwd !== undefined || existing.labels.undeliverable !== undefined)) {
      if (id in state.attempts) {
        delete state.attempts[id]
        await writeBridgeState(stateFile, state)
      }
      return
    }
    let record: { id: string; to: string }
    if (existing) {
      const { to } = existing.labels
      if (existing.deleted || existing.channel !== channels.out || existing.re !== null || existing.labels.kind !== 'summary' || to === undefined) {
        if (!unusableSummaries.has(id)) console.error(`devchat: bridge: out:${id} is not a record the app can use; no morning summary today`)
        unusableSummaries.add(id)
        return
      }
      record = { id: existing.id, to }
    } else {
      const to = await dayThread(date)
      const { channel, ...input } = deliveryRecord({ id, kind: 'summary', date, to, nonce: randomBytes(16).toString('hex'), state: await summary.state(date) })
      record = { id: (await port.post(channel, withDigest(input))).id, to }
    }
    // A definite failure leaves no try, so the next run sends again; nothing else waits behind it.
    const target: Target = { threadId: record.to }
    await forward({
      port, state, id, record: record.id, env: undefined, target,
      call: (key) => t3.send({ ...target, message: summaryEnvelope(id, key), clientRequestId: id }),
      mark: () => setLabelsUnlessDeleted(port, record.id, { set: { fwd: record.to } }),
    })
  }

  /** When each watch was last read in this process, so each run reads the ones read least recently first. */
  const lastRead = new Map<string, number>()
  let reads = 0

  /**
   * Watches each origin delivery T3 took for its answer (hub plan §3.3), after the sends, so they
   * never wait behind it. For each watch, least recently read first: a live reply by someone other
   * than the user with `re` the delivery ID is its answer, the thread's own `work note --re` or a
   * mirror, and nothing more is read. Otherwise, within 24 hours of the try T3 took, or later once its
   * run was seen complete, and while its machine is reachable, it reads the thread on that machine,
   * once a run for each watch and at most `watchReads` reads a run in all, and follows the run the
   * envelope started. A run seen complete is mirrored on the next run:
   * a state writer pass runs between, and ingests any `work note --re` the thread posted before its
   * run ended, so the thread's own answer wins. A watch whose message lost `fwd` is dropped.
   */
  async function runWatches(port: BoardPort, state: BridgeState) {
    if (!mirror) return
    const save = () => writeBridgeState(stateFile, state)
    const at = now().getTime()
    const stale = Object.entries(state.watches).filter(([, watch]) => at - Date.parse(watch.sentAt) >= keepWatchFor)
    if (stale.length > 0) {
      for (const [id] of stale) delete state.watches[id]
      await save()
    }
    for (const id of lastRead.keys()) if (!(id in state.watches)) lastRead.delete(id)
    let budget = watchReads
    const order = Object.keys(state.watches).sort((a, b) => (lastRead.get(a) ?? -1) - (lastRead.get(b) ?? -1))
    for (const id of order) {
      const watch = state.watches[id]
      // Not settled yet: the delivery's attempt goes once `fwd` is set.
      if (!watch || id in state.attempts || watch.state === 'answered') continue
      const settle = async (next: WatchState | null) => {
        if (next === null) delete state.watches[id]
        else if (watch.state === next) return
        else watch.state = next
        await save()
      }
      const message = await findOwn(port, `app:${id}`)
      const root = await findOwn(port, `app:${watch.root}`)
      // A root no longer eligible, such as one whose repo left the allowlist, ends the watch unread.
      if (!message || message.deleted || message.labels.fwd === undefined || !root || root.deleted || !mirrors(root)) {
        await settle(null)
        continue
      }
      const { replies } = await readWholeThread(port, root.id)
      if (replies.some(({ deleted, labels }) => !deleted && labels.re === id && labels.by !== 'user')) {
        await settle('answered')
        continue
      }
      if (watch.state === 'ended' || watch.state === 'no-answer') continue
      // A run already seen complete had its answer in time: it is mirrored even past the 24 hours.
      if (at - Date.parse(watch.sentAt) >= watchFor && watch.state !== 'completed') {
        await settle('no-answer')
        continue
      }
      if (budget === 0 || await reach(watch.env) !== 'reachable') continue
      budget -= 1
      lastRead.set(id, reads += 1)
      const seen = await watchRun({ watch, save })
      if (seen.next === undefined) continue
      if (seen.next !== 'mirror' || !seen.answer) {
        await settle(seen.next === 'mirror' ? 'ended' : seen.next)
        continue
      }
      const text = mirrorText(seen.answer)
      if (text === null) {
        await settle('ended')
        continue
      }
      const { machine, harness } = attachmentOf(root.labels) ?? {}
      const written = await mirror.write({ root: watch.root, re: id, rid: mirrorRid(id), by: `${machine ?? 'devchat'}-${harness ?? 't3'}`, text })
      if (written === 'refused') console.error(`devchat: bridge: the board refused the answer to out:${id}; it is not mirrored`)
      await settle(written === 'refused' ? null : 'answered')
    }
  }

  /**
   * One watch's one read of its thread (hub plan §3.3): what its run's status means for the watch
   * (`next`); none when the read failed or the run or its answer is not found yet. Its `runId` is
   * learnt from the envelope's item when the send's answer did not give it. A run first seen complete
   * makes the watch `completed`, with no search, so the next run's writer pass can ingest the
   * thread's own note first. A `completed` watch then looks for the run's last assistant message on
   * the newest page that has any of the run's messages, one page a run: `back` keeps where the next
   * read goes on, and whether a newer page held the run's messages. Found, it mirrors it (`mirror`);
   * a page that starts before the run, after its messages and with no assistant message among them,
   * or the thread's start, ends the watch. A search for the envelope goes back the same way, and
   * starts over from the newest page at the thread's start. A read that fails is tried next run, and
   * one that runs out of time skips the machine for this run. A lost connection throws.
   */
  async function watchRun({ watch, save }: { watch: Watch; save: () => Promise<void> }): Promise<{ next?: WatchState | 'mirror'; answer?: T3Message }> {
    const target: Target = { threadId: watch.thread, environmentId: watch.env }
    const keys = new Set((watch.keys ?? []).map(attemptLine))
    const isEnvelope = ({ role, text, truncated }: T3Message) => role === 'user' && !truncated && keys.has(text.split('\n').at(-1) ?? '')
    const before = watch.back?.before
    let page: Awaited<ReturnType<T3Port['read']>>
    try {
      page = await t3.read({ ...target, limit: watchPage, runLimit: watchRuns, ...(before === undefined ? {} : { beforePosition: before }) })
    } catch (error) {
      if (!(error instanceof T3Error) || error.state) throw error
      noteTimeout(target.environmentId, error)
      console.error('devchat: bridge: T3 did not show a thread a delivery went to; reading it again next run')
      return {}
    }
    const earlier = page.earlierPosition
    // The thread's start, or a peer that does not move back: nothing older to read.
    const atStart = earlier === null || earlier === undefined || (before !== undefined && earlier >= before)
    /** Where the next read goes: on back from this page, or from the newest page without `back`. */
    const goOn = async (back: Watch['back']) => {
      if (back) watch.back = back
      else delete watch.back
      await save()
    }
    if (watch.runId === undefined) {
      const found = page.messages.find(isEnvelope)?.runId
      if (found === undefined) {
        await goOn(atStart ? undefined : { before: earlier, ours: false })
        return {}
      }
      watch.runId = found
      delete watch.keys
      await goOn(undefined)
    }
    const status = page.runs?.find(({ runId }) => runId === watch.runId)?.status
    if (status === undefined) return {}
    if (status === 'queued') return { next: 'busy' }
    if (status !== 'completed') return { next: unfinished.has(status) ? 'ended' : 'watching' }
    if (watch.state !== 'completed') return { next: 'completed' }
    const ours = page.messages.filter(({ runId }) => runId === watch.runId)
    const answer = ours.filter(({ role }) => role === 'assistant').at(-1)
    if (answer) return { next: 'mirror', answer }
    const seenRun = watch.back?.ours === true || ours.length > 0
    // An empty page shows nothing of where the run starts: the search reads on back.
    const beforeRun = seenRun && page.messages.length > 0 && page.messages[0]?.runId !== watch.runId
    if (beforeRun || atStart) return { next: 'ended' }
    await goOn({ before: earlier, ours: seenRun })
    return {}
  }

  /**
   * One run. On first enable, with no state or under a new `epoch`, the cursor starts at the cutover
   * the app recorded at its start (`loadState`): nothing older is forwarded, so release 1 replies get
   * no record and pending roots stay pending, while a message the app took since is never skipped.
   * The run only reads the cutover; only the app's start records one. Then the held and resent deliveries, the messages a definite failure left,
   * and the posts after the cursor, in log order. A message held or to retry blocks the later
   * messages of its own thread, which wait behind it in `pending`, so a thread's messages arrive in
   * order; other threads go on. A connection failure stops the run and keeps the cursor before the message.
   */
  async function run() {
    const port = createBoardPort(openBoard())
    const boardLabels = (await findOwn(port, boardMarker.id))?.labels
    const epoch = boardLabels?.epoch ?? null
    runBoundary = await boundaryFor(epoch)
    const state = await loadState(epoch, runBoundary)
    links = undefined
    timedOut.clear()
    try {
      if (state !== null) await recoverItemLaunches(port, state)
      status = await t3.status()
      if (status.state !== 'connected' || state === null) return
      const blocked = new Set<string>()
      await runAttempts(port, state, blocked)
      await runPending(port, state, blocked)
      await runChannels(port, state, blocked)
      await runSummary(port, state, boardLabels?.['restored-on'])
      await runWatches(port, state)
    } catch (error) {
      stopped(error)
    }
  }

  /** Complete accepted item launches even when both Board cursors already passed their request. */
  async function recoverItemLaunches(port: BoardPort, state: BridgeState) {
    for (const [id, attempt] of Object.entries(state.attempts)) {
      if (!attempt.started) continue
      const message = await findOwn(port, `app:${id}`)
      if (!message || message.re === null || !isLaunchReply(message)) continue
      const { message: root } = await port.readThread(message.re, { limit: 1 })
      if (!root.deleted) await launch({ port, state, message, root })
      if (id in state.attempts) {
        delete state.attempts[id]
        await writeBridgeState(stateFile, state)
      }
    }
  }

  /** A run that a T3 failure stopped: what it says about the connection, and one fixed log line. */
  function stopped(error: unknown) {
    if (!(error instanceof T3Error)) throw error
    if (error.state) status = { state: error.state, ...(error.reason === 'unanswered' ? { reason: 'unanswered' as const } : {}) }
    console.error(`devchat: bridge: T3 ${error.kind === 'definite' ? 'refused' : 'did not answer'} a call; retrying next run: ${error.message}`)
  }

  // Runs and resend requests take turns, so neither writes the state file over the other.
  let queue: Promise<unknown> = Promise.resolve()
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }

  /**
   * The user's "Send again" for a held delivery (UI route `resend`), as request `request`: the next
   * run sends it with a new try, to the record's `to`. What came of it:
   * - `resend`: taken; the next run sends it.
   * - `queued`: a replay of the queued request, or another click while one is queued; nothing more is asked.
   * - `used`: a replay of a request the bridge already sent; nothing more is asked.
   * - `sent`: the message already carries `fwd`.
   * - `conflict`: the rid names another delivery's request.
   * - `refused`: the delivery is not held, or the state file is from another epoch.
   */
  async function resend(delivery: string, request: string): Promise<'resend' | 'queued' | 'used' | 'sent' | 'conflict' | 'refused'> {
    const port = createBoardPort(openBoard())
    const state = await currentState(port)
    if (state && (boundElsewhere(state, request, delivery) || request in state.stops)) return 'conflict'
    const message = await findOwn(port, `app:${delivery}`)
    if (message && !message.deleted && message.labels.fwd !== undefined) return 'sent'
    if (!state) return 'refused'
    const attempt = state.attempts[delivery]
    if (!attempt) return 'refused'
    if (attempt.resend) return 'queued'
    if (attempt.request === request) return 'used'
    // T3 answered a try with the thread it started: the next run finishes the root from that answer.
    if (!attempt.held || attempt.started) return 'refused'
    attempt.request = request
    attempt.resend = true
    await writeBridgeState(stateFile, state)
    return 'resend'
  }

  /** Whether `request` is another delivery's Send again request. */
  const boundElsewhere = (state: BridgeState, request: string, delivery: string) =>
    Object.entries(state.attempts).some(([id, other]) => id !== delivery && other.request === request)

  /** Whether `request` already names another delivery's Stop trying, or any Send again request. */
  function stopConflicts(state: BridgeState, request: string, delivery: string) {
    const bound = state.stops[request]
    return (bound !== undefined && bound !== delivery) || boundElsewhere(state, request, delivery) || state.attempts[delivery]?.request === request
  }

  /**
   * Whether the user may stop trying this delivery: T3 refuses its send (a refused retry, or a refused
   * resend while a try is unresolved), a send held as `uncertain`, which T3 may never show, or a Send
   * again that waits on reads of the earlier tries that keep failing (`checking`). No run can end any
   * of these on its own.
   */
  const isStoppable = (state: BridgeState, delivery: string) => {
    const attempt = state.attempts[delivery]
    // A launch T3 started is not given up: the next run sets its root's labels from the saved answer.
    if (attempt?.started) return false
    return attempt?.refused === true || (attempt?.held === true && attempt.resend !== true) || (attempt?.resend === true && attempt.unchecked === true)
      || state.pending.some(({ rid, refused }) => rid === delivery && refused)
  }

  /**
   * The user's "Stop trying" for a delivery T3 refuses, one held `uncertain`, or one stuck `checking` (UI route `stop`), as request `request`: the
   * record gets `undeliverable=given-up`, with `unconfirmed=1` while a try is unresolved, in one
   * update, and its thread's later messages go on. What came of it:
   * - `stopped`: given up now.
   * - `replay`: already given up; stopping is final, so any request for it says so.
   * - `sent`: the message already carries `fwd`.
   * - `conflict`: the rid names another delivery's Stop trying or Send again request.
   * - `refused`: the delivery is not refused, uncertain, or checking, or the state file is from another epoch.
   */
  async function stop(delivery: string, request: string): Promise<'stopped' | 'replay' | 'sent' | 'conflict' | 'refused'> {
    const port = createBoardPort(openBoard())
    const state = await currentState(port)
    if (state && stopConflicts(state, request, delivery)) return 'conflict'
    const message = await findOwn(port, `app:${delivery}`)
    if (message && !message.deleted && message.labels.fwd !== undefined) return 'sent'
    const record = await findOwn(port, `out:${delivery}`)
    if (record?.labels.undeliverable === 'given-up') return 'replay'
    if (!state || !record || record.deleted || !isStoppable(state, delivery)) return 'refused'
    const unresolved = (state.attempts[delivery]?.tries.length ?? 0) > 0
    await port.setLabels(record.id, { set: { undeliverable: 'given-up', ...(unresolved ? { unconfirmed: '1' } : {}) } })
    state.pending = state.pending.filter(({ rid }) => rid !== delivery)
    delete state.attempts[delivery]
    state.stops[request] = delivery
    await writeBridgeState(stateFile, state)
    console.error(`devchat: bridge: the user stopped trying to deliver out:${delivery}`)
    return 'stopped'
  }

  /** How many Send again requests the bridge has sent per delivery still held, under the current epoch. */
  async function resends() {
    const state = await currentState(createBoardPort(openBoard()))
    return Object.fromEntries(Object.entries(state?.attempts ?? {}).filter(([, attempt]) => attempt.resends > 0).map(([id, attempt]) => [id, attempt.resends]))
  }

  /** A recorded delivery's state, from its record's labels and the bridge's attempt. */
  function recordedState(id: string, labels: Record<string, string>, state: BridgeState): DeliveryState {
    const unconfirmed = labels.unconfirmed === '1'
    if (labels.undeliverable === 'given-up') return unconfirmed ? 'given-up-unconfirmed' : 'given-up'
    if (unconfirmed && labels.undeliverable !== undefined) return 'unconfirmed'
    const failure = startFailureReasons.find((reason): reason is StartFailureReason => reason === labels.undeliverable)
    if (failure) return `start-${failure}`
    if (labels.undeliverable !== undefined) return 'undeliverable'
    const attempt = state.attempts[id]
    // T3 started the launch's thread; only the root's labels wait for the next run.
    if (attempt?.started) return 'confirming'
    if (attempt?.refused) return attempt.refusal ?? 'refused'
    if (attempt?.resend) return attempt.unchecked ? 'checking' : 'sending'
    if (attempt?.held) return 'uncertain'
    // A try T3 has not answered yet, in flight or left by a run that died: not late, only unconfirmed.
    return (attempt?.tries.length ?? 0) > 0 ? 'confirming' : 'waiting'
  }

  /** Whether the message `app:<id>` can have a delivery state: a forwarded or deleted one has none, whatever the state file still says. */
  async function unforwarded(port: BoardPort, id: string) {
    const message = await findOwn(port, `app:${id}`)
    return message !== null && !message.deleted && message.labels.fwd === undefined
  }

  /** Whether a post is a record a message's delivery state can be read from: a live root in `out`, not a summary's. */
  const isMessageRecord = (record: MessageView) =>
    !record.deleted && record.channel === channels.out && record.re === null && record.labels.kind !== 'summary'

  /**
   * The asked messages' states from their records and attempts; answers the ones that have neither.
   * A message with no record the bridge never sends reads as `unrecordedState` says.
   */
  async function askedStates(port: BoardPort, state: BridgeState, rids: string[], found: Record<string, DeliveryState>) {
    const boundary = await boundaryFor(state.epoch)
    const unrecorded: string[] = []
    for (const id of rids) {
      const message = await findOwn(port, `app:${id}`)
      if (message === null || message.deleted || message.labels.fwd !== undefined) continue
      // A record alone says nothing about this epoch: only its label, an attempt, a pending retry,
      // or a place past the cursor shows the bridge still has the message.
      const record = await findOwn(port, `out:${id}`)
      const usable = record !== null && isMessageRecord(record)
      if (usable && (record.labels.undeliverable !== undefined || id in state.attempts)) found[id] = recordedState(id, record.labels, state)
      else {
        const never = record === null ? await unrecordedState(port, boundary, message) : undefined
        if (never) found[id] = never
        else unrecorded.push(id)
      }
    }
    return unrecorded
  }

  /**
   * The state of a message with no record that the bridge never sends: `unsent` when it `predates`
   * the cutover under a derived `env`; `untargeted` for an answer in `work` with nowhere to go, its
   * root naming no thread the bridge can reach while no coordinator is set (`targeted`). An answer
   * under a Send work root is never `untargeted`: it waits for the thread its root starts. Reads the
   * root only when one of them could apply.
   */
  async function unrecordedState(port: BoardPort, boundary: Cutover | null, message: MessageView): Promise<DeliveryState | undefined> {
    if (!isCandidate(message) || isLaunchReply(message)) return undefined
    const old = beforeCutover(boundary, message) === true
    const answer = message.re !== null && message.channel === channels.work && coordinatorThread === undefined
    if (!old && !answer) return undefined
    const root = message.re === null ? message : (await port.readThread(message.re, { limit: 1 })).message
    if (old && derived(root)) return 'unsent'
    if (answer && !isLaunchRoot(root) && !targeted(root, message)) return 'untargeted'
    return undefined
  }

  /**
   * Which unrecorded messages wait: a retry of it is pending, or it is past the cursor, where a run
   * that stopped early left it. The scan reads at most `scanLimit` posts per channel and stops once
   * every message is found; a message beyond it, or one with nowhere to go, gets no state, never `waiting`. While T3 is not
   * connected the UI shows no state, and runs leave the cursor behind, so no scan runs then.
   */
  async function waitingStates(port: BoardPort, state: BridgeState, unrecorded: string[], found: Record<string, DeliveryState>) {
    const pending = new Map(state.pending.map(({ rid, refused, refusal, unreachable }): [string, DeliveryState] => [rid, refused ? refusal ?? 'refused' : unreachable ?? 'waiting']))
    const left = new Set(unrecorded.filter((id) => !pending.has(id)))
    for (const id of unrecorded) {
      const waits = pending.get(id)
      if (waits) found[id] = waits
    }
    if (left.size === 0 || status.state !== 'connected') return
    for (const channel of messageChannels) {
      for await (const message of pastCursor(port, channel, state.cursor[channel] ?? '0')) {
        const id = message.labels.rid ?? ''
        if (isCandidate(message) && left.delete(id)) {
          // A message with nowhere to go is never delivered (`recordFor`), so it has no state.
          const root = message.re === null ? message : (await port.readThread(message.re, { limit: 1 })).message
          if (targeted(root, message)) found[id] = 'waiting'
        }
        if (left.size === 0) return
      }
    }
  }

  /** The first `scanLimit` posts of a channel after `cursor`, oldest first. */
  async function* pastCursor(port: BoardPort, channel: string, cursor: string) {
    let seen = 0
    for await (const page of channelPages(port, channel, cursor)) {
      for (const message of page.messages) {
        if (++seen > scanLimit) return
        yield message
      }
    }
  }

  /**
   * Every held, resent, or undeliverable delivery, asked for or not: the UI asks about a bounded
   * number of messages, and these must show however old they are. Undeliverable ones are the
   * newest `standingLimit` records with that label. Each watched delivery with a line of its own
   * too: the UI asks only about messages without `fwd`.
   */
  async function standingStates(port: BoardPort, state: BridgeState, found: Record<string, DeliveryState>) {
    // The record's `undeliverable` wins over the state file: a run or a Stop trying that died after
    // the Board update, before it saved, leaves the attempt or the pending retry behind.
    const marked = async (id: string) => {
      const record = await findOwn(port, `out:${id}`)
      return record !== null && isMessageRecord(record) && record.labels.undeliverable !== undefined ? recordedState(id, record.labels, state) : null
    }
    for (const [id, attempt] of Object.entries(state.attempts)) {
      if (found[id] || !(attempt.held || attempt.resend) || !await unforwarded(port, id)) continue
      found[id] = await marked(id) ?? recordedState(id, {}, state)
    }
    for (const { rid: id, refused, refusal } of state.pending) {
      if (!refused || found[id] || !await unforwarded(port, id)) continue
      found[id] = await marked(id) ?? refusal ?? 'refused'
    }
    // A watched delivery T3 took: its line once its run waits, is answered, ended, or found no answer.
    for (const [id, { state: watched }] of Object.entries(state.watches)) {
      if (found[id] || watched === 'watching' || watched === 'completed' || id in state.attempts) continue
      found[id] = watched
    }
    const { threads } = await port.threads({ channel: channels.out, label: ['undeliverable'], limit: standingLimit })
    for (const { message: record } of threads) {
      const id = record.labels.rid
      if (id === undefined || found[id] || !isMessageRecord(record) || !await unforwarded(port, id)) continue
      found[id] = recordedState(id, record.labels, state)
    }
  }

  /** Where each delivery stands, for the UI: see `DeliveryState`. A message the bridge never took up is left out. */
  async function deliveries(rids: string[]) {
    const port = createBoardPort(openBoard())
    const state = await currentState(port)
    if (!state) return {}
    const found: Record<string, DeliveryState> = {}
    const unrecorded = await askedStates(port, state, rids, found)
    await waitingStates(port, state, unrecorded, found)
    await standingStates(port, state, found)
    return found
  }

  return {
    run: () => exclusive(run),
    cutover,
    deliveries,
    resend: (delivery: string, request: string) => exclusive(() => resend(delivery, request)),
    stop: (delivery: string, request: string) => exclusive(() => stop(delivery, request)),
    resends,
    /** The T3 connection as the last run found it, for `/devchat.json`. */
    status: (): T3Status => status,
  }
}

export type Bridge = ReturnType<typeof createBridge>
