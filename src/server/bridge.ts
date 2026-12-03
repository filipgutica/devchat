import { board, type Board, type MessageView } from '@vercel/board'
import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { attemptKey, attemptLine, dataLine, deliveryRecord, envelopeLine, type DeliveryState } from '../shared/delivery.ts'
import { boardMarker, channels, parseDeliveryId } from '../shared/layout.ts'
import { createBoardPort, type BoardPort } from './board-port.ts'
import { T3Error, type T3Message, type T3Port, type T3Status } from './t3-port.ts'
import { channelPages, findOwn, readWholeThread, setLabelsUnlessDeleted, withDigest } from './writer.ts'

/** The channels whose posts can be messages to the coordinator (§13): a todo or a schedule's root never is. */
const messageChannels = [channels.work, channels.msg] as const

/** One send of a delivery: the time just before it, and the attempt key its envelope carries. */
const trySchema = z.object({ at: z.iso.datetime(), key: attemptKey })
type Try = z.infer<typeof trySchema>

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
  })),
  /** Each Stop trying request's rid, bound to the delivery it gave up. */
  stops: z.record(z.string(), z.string()).default({}),
})
type BridgeState = z.infer<typeof bridgeStateSchema>
type Attempt = BridgeState['attempts'][string]

/** What one message came to in a run: `held` and `retry` keep the later messages of its thread waiting. */
type Outcome = 'settled' | 'retry' | 'held'

async function readBridgeState(file: string): Promise<BridgeState | null> {
  try {
    return bridgeStateSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeBridgeState(file: string, state: BridgeState) {
  // The attempt keys grant nothing, but the file is the bridge's own: 600, as a new file each write.
  await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

/** The host's calendar date, `YYYY-MM-DD`: a record's `date`, and the day of the coordinator thread. */
export const localDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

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

/** Whether a delivery ID is a morning summary's, `summary@<date>`. */
const isSummaryId = (id: string) => parseDeliveryId(id)?.kind === 'summary'

/** Minutes since local midnight for `HH:MM`, or for a time. */
const minuteOfDay = (time: string | Date) => (typeof time === 'string'
  ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
  : time.getHours() * 60 + time.getMinutes())

type BridgeOptions = {
  t3: T3Port
  /** A file in the app's state directory; the writer keeps its own. */
  stateFile: string
  /**
   * The coordinator thread for a date, started when the day has none (§13, bridge step 2). S2.2
   * starts it with the brief; a failed start is a `T3Error`. Without it the bridge delivers nothing
   * (hub plan §3.6: the coordinator is off): a run checks the connection's state and stops, before
   * it reads or writes its state file or the board, and Send again and Stop trying are refused, and no delivery has a state or a resend.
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
  /** Messages per reconciliation read; T3 answers at most 100. */
  readLimit?: number
  /** Reads one reconciliation makes at most before it counts as failed: 50 pages of 100 hold any day's coordinator thread. */
  readPages?: number
  /** Posts per channel one deliveries read scans past the cursor for messages a run has not reached. */
  scanLimit?: number
}

/** The newest undeliverable records one deliveries read adds, asked for or not. */
const standingLimit = 100

/**
 * The bridge (§13): one loop in the app, after the state writer's pass, that forwards the user's
 * messages to the coordinator. For each post in `work` and `msg` after its cursor, in log order, it
 * keeps the user's messages: a root in `msg` and a reply with `kind=answer`, a typed answer or an
 * accepted reaction, without `fwd`. For each it writes the delivery record `out:<rid>` once, sends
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
export function createBridge({ t3, stateFile, coordinatorThread, summary, openBoard = () => board(), now = () => new Date(), readLimit = 100, readPages = 50, scanLimit = 500 }: BridgeOptions) {
  let status: T3Status = { state: 'not-connected' }
  /**
   * The day's coordinator thread, the `to` of every record. Only a run that delivers reaches it, and
   * without `coordinatorThread` no run delivers (`run`), so this throws only if that rule breaks.
   */
  const dayThread = (date: string) => {
    if (!coordinatorThread) throw new Error('the bridge has no coordinator thread to deliver to')
    return coordinatorThread(date)
  }
  /** The summary records the bridge said it cannot use, so each is logged once, not on every run that day. */
  const unusableSummaries = new Set<string>()

  /**
   * Whether the record's `to` thread holds the envelope of any of these tries: a message sent into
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
  async function sentSince(threadId: string, tries: Try[]): Promise<'found' | 'absent' | 'unknown'> {
    const keys = new Set(tries.map(({ key }) => attemptLine(key)))
    const shows = ({ role, text, truncated }: T3Message) => role === 'user' && !truncated && keys.has(text.split('\n').at(-1) ?? '')
    // A message sent into the thread whose text T3 cut may be one of the tries: without a match, the read proves nothing.
    let cut = false
    const absent = () => (cut ? 'unknown' : 'absent')
    let beforePosition: number | undefined
    for (let page = 0; page < readPages; page += 1) {
      const { messages, earlierPosition } = await t3.read({ threadId, limit: readLimit, ...(beforePosition === undefined ? {} : { beforePosition }) })
      if (messages.some(shows)) return 'found'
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
   * Whether T3 shows one of the tries: `found`, `absent`, `gone` when a read confirms the thread
   * does not exist, or `unknown` when the read failed otherwise. A lost connection throws.
   */
  async function reconcile(threadId: string, tries: Try[]): Promise<'found' | 'absent' | 'gone' | 'unknown'> {
    try {
      return await sentSince(threadId, tries)
    } catch (error) {
      if (!(error instanceof T3Error) || error.state) throw error
      return error.kind === 'definite' && await threadMissing(threadId) ? 'gone' : 'unknown'
    }
  }

  /** The delivery record for this message, written once with a new nonce; null when it cannot be delivered. */
  async function recordFor(port: BoardPort, id: string, message: MessageView, root: MessageView) {
    const existing = await findOwn(port, `out:${id}`)
    if (existing) {
      const { to } = existing.labels
      const usable = !existing.deleted && existing.channel === channels.out && existing.re === null && to !== undefined
      return usable ? { id: existing.id, to, undeliverable: existing.labels.undeliverable !== undefined } : null
    }
    const date = localDate(now())
    const to = await dayThread(date)
    const { repo, machine, env, thread, dest } = root.labels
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
    return { id: posted.id, to, undeliverable: false }
  }

  /** Whether `message` may be a message to the coordinator, from its own labels alone. */
  const isCandidate = (message: MessageView) => !message.deleted && message.labels.by === 'user'
    && message.labels.fwd === undefined && message.labels.rid !== undefined
    && (message.re === null ? message.channel === channels.msg : message.labels.kind === 'answer')

  /**
   * Whether T3 confirms the thread is gone: a read that answers `thread-missing`. Any other
   * failure, a timeout among them, proves nothing; a connection failure ends the run.
   */
  async function threadMissing(threadId: string) {
    try {
      await t3.read({ threadId, limit: 1 })
      return false
    } catch (error) {
      if (!(error instanceof T3Error) || error.state) throw error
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
    if (root.deleted || !shown || shown.deleted || shown.labels.fwd !== undefined || !asked) return null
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
    const record = await recordFor(port, id, live.shown, live.root)
    if (!record) {
      console.error(`devchat: bridge: out:${id} is not a record the app can use; message ${id} is not forwarded`)
      return 'settled'
    }
    if (record.undeliverable) return 'settled'
    return forward({
      port, state, id, record,
      text: (key) => envelope({ id, key, message: live.shown, root: live.root, replies: live.replies }),
      mark: (to) => setLabelsUnlessDeleted(port, message.id, { set: { fwd: to } }),
    })
  }

  /**
   * Sends the envelope of a delivery whose record is written and usable, or settles it from its
   * earlier tries: the part of a delivery a message and the morning summary share. `mark` records
   * that T3 took it (`fwd`); `text` builds the envelope for an attempt key.
   */
  async function forward({ port, state, id, record, text, mark: setFwd }: {
    port: BoardPort; state: BridgeState; id: string; record: { id: string; to: string }
    text: (key: string) => string; mark: (to: string) => Promise<void>
  }): Promise<Outcome> {
    const { to } = record
    const save = () => writeBridgeState(stateFile, state)
    const mark = async () => {
      await setFwd(to)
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
      await port.setLabels(record.id, { set: { undeliverable: 'to-missing', ...(unresolved ? { unconfirmed: '1' } : {}) } })
      delete state.attempts[id]
      await save()
      console.error(`devchat: bridge: the coordinator thread of out:${id} is gone; it is not delivered`)
      return 'settled' as const
    }
    const hold = async (attempt: Attempt) => {
      if (!attempt.held) console.error(`devchat: bridge: out:${id} may have reached T3; it is held until T3 shows it or the user sends it again`)
      attempt.held = true
      await save()
      return 'held' as const
    }

    // Tries whose fate is unknown: a lost answer, or a run that died after recording one. Only a
    // try's key in the `to` thread marks the delivery; otherwise it is held and never sent again on
    // its own, since T3 may still show a try later. Each run reads again, before any send.
    const attempt = state.attempts[id]
    if (attempt && attempt.tries.length > 0) {
      const check = await reconcile(to, attempt.tries).catch(async (error: unknown) => {
        // A lost connection stops the run, and the check did not happen either way.
        attempt.unchecked = true
        await save()
        throw error
      })
      if (check === 'found') return mark()
      if (check === 'gone') return gone()
      if (check === 'unknown') attempt.unchecked = true
      else delete attempt.unchecked
      if (check === 'unknown' || !attempt.resend) return hold(attempt)
    }
    return sendTry({ id, to, text, state, attempt: attempt ?? { tries: [], resends: 0 }, mark, gone, hold })
  }

  /**
   * Sends one new try, recorded before the send. A lost answer holds the delivery. A definite
   * failure removes only this try: with earlier tries still unresolved, or a resend the user asked
   * for, the delivery stays held and the request stays queued; otherwise it is retried next run.
   */
  async function sendTry({ id, to, text, state, attempt, mark, gone, hold }: {
    id: string; to: string; text: (key: string) => string; state: BridgeState; attempt: Attempt
    mark: () => Promise<Outcome>; gone: () => Promise<Outcome>; hold: (attempt: Attempt) => Promise<Outcome>
  }): Promise<Outcome> {
    const resent = attempt.resend === true
    if (resent) attempt.resends += 1
    const sent: Try = { at: now().toISOString(), key: randomBytes(16).toString('hex') }
    attempt.tries.push(sent)
    delete attempt.resend
    state.attempts[id] = attempt
    await writeBridgeState(stateFile, state)
    try {
      await t3.send({ threadId: to, message: text(sent.key), clientRequestId: id })
    } catch (error) {
      if (!(error instanceof T3Error)) throw error
      if (error.kind === 'uncertain') {
        delete attempt.refused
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
      if (error.state) throw error
      if (await threadMissing(to)) return gone()
      console.error(`devchat: bridge: T3 refused out:${id}; retrying next run: ${error.message}`)
      if (!unresolved) return 'retry'
      attempt.refused = true
      return hold(attempt)
    }
    // A send that went through proves the connection; the status check's `expiresAt` still holds.
    if (status.state !== 'connected') status = { state: 'connected' }
    return mark()
  }

  /** The board's epoch, from its marker; null before one is set. */
  const boardEpoch = async (port: BoardPort) => (await findOwn(port, boardMarker.id))?.labels.epoch ?? null

  /** The bridge state if it belongs to the board's current epoch: an older one says nothing about this board. */
  async function currentState(port: BoardPort) {
    const state = await readBridgeState(stateFile)
    return state !== null && state.epoch === await boardEpoch(port) ? state : null
  }

  /** The bridge state, started at each channel's head on first enable or under a new `epoch`. */
  async function loadState(port: BoardPort) {
    const epoch = await boardEpoch(port)
    const state = await readBridgeState(stateFile)
    if (state !== null && state.epoch === epoch) return state
    const cursor: Record<string, string> = {}
    for (const channel of messageChannels) cursor[channel] = (await port.readChannel(channel, { limit: 1 })).cursor
    const fresh: BridgeState = { epoch, cursor, pending: [], attempts: {}, stops: {} }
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
      if (outcome === 'retry') {
        state.pending.push({ rid: id, root, refused: true })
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
      if (outcome === 'retry') item.refused = true
      // Only a retry stays here; a held message waits among the attempts.
      if (outcome !== 'retry') state.pending = state.pending.filter((other) => other !== item)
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
          if (outcome === 'retry' || outcome === 'behind') state.pending.push({ rid: message.labels.rid ?? '', root, ...(outcome === 'retry' ? { refused: true as const } : {}) })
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
  async function runSummary(port: BoardPort, state: BridgeState) {
    if (summary === undefined) return
    const date = localDate(now())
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
    await forward({ port, state, id, record, text: (key) => summaryEnvelope(id, key), mark: (to) => setLabelsUnlessDeleted(port, record.id, { set: { fwd: to } }) })
  }

  /**
   * One run. On first enable, with no state or under a new `epoch`, the cursor starts at each
   * channel's head: nothing older is forwarded, so release 1 replies get no record and pending
   * roots stay pending. Then the held and resent deliveries, the messages a definite failure left,
   * and the posts after the cursor, in log order. A message held or to retry blocks the later
   * messages of its own thread, which wait behind it in `pending`, so a thread's messages arrive in
   * order; other threads go on. A connection failure stops the run and keeps the cursor before the message.
   */
  async function run() {
    if (!coordinatorThread) return checkStatus()
    const port = createBoardPort(openBoard())
    const state = await loadState(port)
    try {
      status = await t3.status()
      if (status.state !== 'connected') return
      const blocked = new Set<string>()
      await runAttempts(port, state, blocked)
      await runPending(port, state, blocked)
      await runChannels(port, state, blocked)
      await runSummary(port, state)
    } catch (error) {
      stopped(error)
    }
  }

  /** A run that a T3 failure stopped: what it says about the connection, and one fixed log line. */
  function stopped(error: unknown) {
    if (!(error instanceof T3Error)) throw error
    if (error.state) status = { state: error.state, ...(error.reason === 'unanswered' ? { reason: 'unanswered' as const } : {}) }
    console.error(`devchat: bridge: T3 ${error.kind === 'definite' ? 'refused' : 'did not answer'} a call; retrying next run: ${error.message}`)
  }

  /**
   * A run that delivers nothing, while no coordinator is set: the token's state, for `/devchat.json`
   * and the UI, and nothing more. No state file, no board read, no record, no send.
   */
  async function checkStatus() {
    try {
      status = await t3.status()
    } catch (error) {
      stopped(error)
    }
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
    if (!coordinatorThread) return 'refused'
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
    if (!attempt.held) return 'refused'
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
    if (!coordinatorThread) return 'refused'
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
    if (!coordinatorThread) return {}
    const state = await currentState(createBoardPort(openBoard()))
    return Object.fromEntries(Object.entries(state?.attempts ?? {}).filter(([, attempt]) => attempt.resends > 0).map(([id, attempt]) => [id, attempt.resends]))
  }

  /** A recorded delivery's state, from its record's labels and the bridge's attempt. */
  function recordedState(id: string, labels: Record<string, string>, state: BridgeState): DeliveryState {
    const unconfirmed = labels.unconfirmed === '1'
    if (labels.undeliverable === 'given-up') return unconfirmed ? 'given-up-unconfirmed' : 'given-up'
    if (labels.undeliverable !== undefined) return unconfirmed ? 'unconfirmed' : 'undeliverable'
    const attempt = state.attempts[id]
    if (attempt?.refused) return 'refused'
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

  /** The asked messages' states from their records and attempts; answers the ones that have neither. */
  async function askedStates(port: BoardPort, state: BridgeState, rids: string[], found: Record<string, DeliveryState>) {
    const unrecorded: string[] = []
    for (const id of rids) {
      if (!await unforwarded(port, id)) continue
      // A record alone says nothing about this epoch: only its label, an attempt, a pending retry,
      // or a place past the cursor shows the bridge still has the message.
      const record = await findOwn(port, `out:${id}`)
      const usable = record !== null && isMessageRecord(record)
      if (usable && (record.labels.undeliverable !== undefined || id in state.attempts)) found[id] = recordedState(id, record.labels, state)
      else unrecorded.push(id)
    }
    return unrecorded
  }

  /**
   * Which unrecorded messages wait: a retry of it is pending, or it is past the cursor, where a run
   * that stopped early left it. The scan reads at most `scanLimit` posts per channel and stops once
   * every message is found; a message beyond it gets no state, never `waiting`. While T3 is not
   * connected the UI shows no state, and runs leave the cursor behind, so no scan runs then.
   */
  async function waitingStates(port: BoardPort, state: BridgeState, unrecorded: string[], found: Record<string, DeliveryState>) {
    const pending = new Map(state.pending.map(({ rid, refused }) => [rid, refused ? 'refused' as const : 'waiting' as const]))
    const left = new Set(unrecorded.filter((id) => !pending.has(id)))
    for (const id of unrecorded) {
      const waits = pending.get(id)
      if (waits) found[id] = waits
    }
    if (left.size === 0 || status.state !== 'connected') return
    for (const channel of messageChannels) {
      for await (const message of pastCursor(port, channel, state.cursor[channel] ?? '0')) {
        const id = message.labels.rid ?? ''
        if (isCandidate(message) && left.delete(id)) found[id] = 'waiting'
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
   * newest `standingLimit` records with that label.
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
    for (const { rid: id, refused } of state.pending) {
      if (!refused || found[id] || !await unforwarded(port, id)) continue
      found[id] = await marked(id) ?? 'refused'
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
    if (!coordinatorThread) return {}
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
    deliveries,
    resend: (delivery: string, request: string) => exclusive(() => resend(delivery, request)),
    stop: (delivery: string, request: string) => exclusive(() => stop(delivery, request)),
    resends,
    /** The T3 connection as the last run found it, for `/devchat.json`. */
    status: (): T3Status => status,
  }
}

export type Bridge = ReturnType<typeof createBridge>
