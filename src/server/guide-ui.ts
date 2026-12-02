import { BoardError, type MessageView } from '@vercel/board'
import { captureTextRefusal, guideFingerprint, guideLifecycle, guideRid, mentionRefusal, pinChange, uiEdit, type GuideLabelChange } from '../shared/guide.ts'
import { channels, guideChannel, guideRecordLabels, type GuideState, type GuideWrite } from '../shared/layout.ts'
import type { BoardPort } from './board-port.ts'
import { guardReason, type Guard } from './guard.ts'
import { allThreads, findOwn, isAllowlisted } from './writer.ts'

/**
 * The Guidance tab's reads and writes (D3.2, docs/layout.md "Guidance"): the app finds a record by
 * the `rid` label, never by client ID, since a client's record sits under its own literal ID. Two
 * roots can share a `rid` (one the tailnet login posted, one the app did); every read and write here
 * takes the one filip-stack's client takes (`readGuideRecord` in its devchat.mjs): the valid root
 * with the lowest board ID. No write posts a root while one has the `rid`.
 */

/** A record's labels, once `guideRecordLabels` passed them: Board's labels, with the keys every record has. */
type RecordLabels = Record<string, string> & { rid: string; state: GuideState; subject: string }
/** A guidance record as the app reads it: its root, and its labels once checked. */
export type GuideRecord = { message: MessageView; labels: RecordLabels }

/** Oldest first, by board ID as a number, as the client orders them: `9` before `10`. */
const byAge = (a: MessageView, b: MessageView) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0)

/**
 * A root that is a guidance record as the client takes one (`isGuideRoot`): live, a root of this
 * channel with a numeric board ID, whose own labels are a record's (Board's label filter also matches
 * a thread by a reply's labels) and whose text a capture takes, within 400 code units and the guard.
 * Any tailnet client can write in `guide/*`, so any other root is not a record, and never "the oldest".
 */
function asRecord(message: MessageView, channel: string): GuideRecord | null {
  if (message.deleted || message.re !== null || message.channel !== channel || !/^\d+$/u.test(message.id)) return null
  if (!guideRecordLabels.safeParse(message.labels).success || captureTextRefusal(message.text, guardReason) !== null) return null
  return { message, labels: message.labels as RecordLabels }
}

/** Every record in a channel, the oldest root of each `rid` only, oldest first. */
export async function guideRecords(port: BoardPort, channel: string): Promise<GuideRecord[]> {
  const records = (await allThreads(port, { channel })).flatMap(({ message }) => asRecord(message, channel) ?? [])
  const seen = new Set<string>()
  return records.sort((a, b) => byAge(a.message, b.message)).filter(({ labels }) => !seen.has(labels.rid) && Boolean(seen.add(labels.rid)))
}

/** The record with this `rid` in the channel: the valid root with the lowest board ID that carries it, or null. */
export async function guideRecord(port: BoardPort, channel: string, rid: string): Promise<GuideRecord | null> {
  const records = (await allThreads(port, { channel, label: [`rid=${rid}`] }))
    .flatMap(({ message }) => asRecord(message, channel) ?? [])
    .filter(({ labels }) => labels.rid === rid)
  return records.sort((a, b) => byAge(a.message, b.message))[0] ?? null
}

/** Whether the UI may read and write a guidance channel: `guide/global`, or a project channel whose owner is allowlisted. */
export function isListedGuideChannel(channel: string, allowlist: readonly string[]) {
  if (!guideChannel.safeParse(channel).success) return false
  return channel === channels.guideGlobal || isAllowlisted(channel.slice('guide/gh/'.length), allowlist)
}

/** The guidance channels the UI lists: `guide/global` first, then each project channel on the board whose owner is allowlisted. */
export async function guideChannels(port: BoardPort, allowlist: readonly string[]) {
  const found: string[] = []
  for (let after: string | undefined; ;) {
    const page = await port.listChannels({ prefix: 'guide/gh/', limit: 500, ...(after ? { after } : {}) })
    found.push(...page.channels.map(({ path }) => path).filter((path) => isListedGuideChannel(path, allowlist)))
    if (!page.next) break
    after = page.next
  }
  return [channels.guideGlobal, ...found.sort()]
}

/**
 * What a guidance write came to. `written` and `replayed` carry the record the write acted on. A
 * refusal names why: `record` (no record has the `target` rid), `stale` (its `act` moved since the
 * UI read it), `state` (its state does not allow the write), `wording` (the edit's rid holds other
 * wording), `text` (the edited text, refused), `taken` (Board replayed another post under the
 * rid), or `invalid` (Board refused the write). `stale` and `state` carry the record as it is now.
 */
export type GuideWriteResult =
  | { outcome: 'written' | 'replayed'; record: GuideRecord }
  | { outcome: 'refused'; refused: 'record' | 'stale' | 'state' | 'wording' | 'text' | 'taken' | 'invalid'; message: string; record?: GuideRecord }

const isLabelConflict = (error: unknown) => error instanceof BoardError && error.status === 409 && error.code === 'label_conflict'

/** A label write; false when Board answers 409 `label_conflict`, which changed nothing. */
async function writeLabels(port: BoardPort, id: string, change: GuideLabelChange) {
  try {
    await port.setLabels(id, change)
    return true
  } catch (error) {
    if (isLabelConflict(error)) return false
    throw error
  }
}

/** The record again after a write, which can only be gone if it was deleted meanwhile. */
async function reread(port: BoardPort, channel: string, rid: string, write: string): Promise<GuideRecord> {
  const record = await guideRecord(port, channel, rid)
  if (!record) throw new Error(`the guidance record ${rid} went during a UI ${write}`)
  return record
}

/** A retire's or undo's receipt: the app's reply under the record, under the request's own `app:<rid>`. */
const receiptPost = (write: Extract<GuideWrite, { kind: 'guide-retire' | 'guide-undo' }>) => ({
  id: `app:${write.rid}`,
  text: write.kind === 'guide-retire' ? 'Retired.' : 'Restored.',
  labels: { kind: write.kind },
})

/**
 * Whether the app's post under a request's `app:<rid>` is that request's receipt under this root:
 * live, a reply to it, with the text the app wrote. Only the app posts under its own client ID, but
 * the tailnet login can relabel any post in `guide/*`, so `kind` is never read: the text decides.
 */
const isReceipt = (post: MessageView, root: MessageView, text: string) => !post.deleted && post.re === root.id && post.text === text

/**
 * An edit's receipt: the app's reply under the edited record, under the request's own `app:<rid>`,
 * posted before the edit's first write. Its text names the replacement and the `act` that write gives it.
 */
const editReceiptText = (rid: string, act: string) => `Edited to ${rid} at act ${act}.`
const editReceiptPattern = /^Edited to (g-[0-9a-f]{32}) at act ([1-9][0-9]*)\.$/

/**
 * Retire, undo, or pin a record, with the write `guide.json` gives for it. After a retire or undo
 * lands, the app posts its receipt (`receiptPost`). A request is a replay only when its receipt is
 * under the record, as a UI post replays only by its own `app:<rid>`; a record that merely shows the
 * state and `act` it would set came from another write, and is `stale`. The receipt comes after the
 * label write, so a retry after a stop between the two finds no receipt and a moved `act`: `stale`,
 * never a false replay.
 */
async function lifecycle(port: BoardPort, write: Exclude<GuideWrite, { kind: 'guide-edit' }>): Promise<GuideWriteResult> {
  const { channel, target } = write
  const record = await guideRecord(port, channel, target)
  if (!record) return { outcome: 'refused', refused: 'record', message: `no guidance record ${target} in ${channel}` }
  if (write.kind === 'guide-pin') {
    // A pin grants nothing (§6): no `act`, no condition, and the same write again changes nothing.
    await port.setLabels(record.message.id, pinChange(write.pin === 1))
    return { outcome: 'written', record: await reread(port, channel, target, 'pin') }
  }
  const receipt = await findOwn(port, `app:${write.rid}`)
  if (receipt) {
    return isReceipt(receipt, record.message, receiptPost(write).text)
      ? { outcome: 'replayed', record }
      : { outcome: 'refused', refused: 'taken', message: `another post of the app's holds the request ID ${write.rid}` }
  }
  if ((record.labels.act ?? null) !== write.act) {
    return { outcome: 'refused', refused: 'stale', message: `${target} changed since it was read`, record }
  }
  const change = write.kind === 'guide-retire' ? guideLifecycle.retire(record.labels) : guideLifecycle.undo(record.labels)
  if (!change) return { outcome: 'refused', refused: 'state', message: `${target} is ${record.labels.state}`, record }
  if (!await writeLabels(port, record.message.id, change)) {
    // Another write landed between the read and this one: Board changed nothing.
    return { outcome: 'refused', refused: 'stale', message: `${target} changed since it was read`, record: await reread(port, channel, target, write.kind) }
  }
  await port.reply(record.message.id, receiptPost(write))
  return { outcome: 'written', record: await reread(port, channel, target, write.kind) }
}

/**
 * A UI edit (`uiEdit`): before any root post it reads `label=rid=<rid>` for the edited text's rid,
 * and when a record has it, it reactivates the oldest such root instead of posting. Then it
 * supersedes the edited record. Each write holds on the labels read; a 409 answers `stale`.
 *
 * The writes run in this order, so that a retry after a stop anywhere never answers a false success:
 * 1. The receipt (`editReceiptText`), under the edited record: the replacement's rid, and the `act`
 *    the next write gives it. It writes no record label, so a stop after it changes nothing.
 * 2. The replacement: posted at act 1, or activated from the act read.
 * 3. The edited record, superseded.
 * A retry reads its receipt first. It goes on only while the replacement still shows what this
 * request wrote or would write: it is active at the receipt's `act` with `edit=<request ID>`, or a
 * write from the state read gives it that `act`. A later write to the replacement (a client's
 * retire, another edit) raises its `act` past the receipt's, so the retry answers `stale`, even
 * after all three writes landed. A replacement this request wrote with no receipt was never
 * written by this order: `stale` too.
 */
async function edit(port: BoardPort, write: Extract<GuideWrite, { kind: 'guide-edit' }>, guard: Guard, today: string): Promise<GuideWriteResult> {
  const { channel, target, text } = write
  const refused = captureTextRefusal(text, guard) ?? mentionRefusal(text)
  if (refused !== null) return { outcome: 'refused', refused: 'text', message: `the edited text is refused: ${refused}` }
  const edited = await guideRecord(port, channel, target)
  if (!edited) return { outcome: 'refused', refused: 'record', message: `no guidance record ${target} in ${channel}` }
  const ridOf = (learning: string) => guideRid(guideFingerprint({ channel, subject: edited.labels.subject, text: learning }))
  const rid = ridOf(text)
  // Only case, spacing, or end punctuation changed, from the rid's learning or from the stored text:
  // a migrated record keeps its planned rid after a preview edit rewords its text.
  if (rid === target || rid === ridOf(edited.message.text)) return { outcome: 'refused', refused: 'text', message: `the edit leaves the learning of ${target} as it was` }
  const receipt = await findOwn(port, `app:${write.rid}`)
  const recorded = receipt && !receipt.deleted && receipt.re === edited.message.id ? editReceiptPattern.exec(receipt.text) : null
  if (receipt && recorded?.[1] !== rid) return { outcome: 'refused', refused: 'taken', message: `another post of the app's holds the request ID ${write.rid}` }
  const existing = await guideRecord(port, channel, rid)
  const result = uiEdit({
    request: { id: write.rid, act: write.act },
    edited: { channel, labels: edited.labels },
    text,
    existing: existing && { text: existing.message.text, labels: existing.labels },
    created: today,
    guard,
  })
  // The replacement as it is now, or the edited record when it is no longer a record (a client deleted or relabeled it).
  const moved = async () => ({ outcome: 'refused', refused: 'stale', message: `${rid} changed since this edit wrote it`, record: await guideRecord(port, channel, rid) ?? edited }) as const
  if (result.outcome === 'unchanged') {
    // Both writes landed. The replacement must still be as this request left it.
    const intact = existing !== null && existing.labels.state === 'active' && existing.labels.edit === write.rid && existing.labels.act === recorded?.[2]
    return intact ? { outcome: 'replayed', record: existing } : moved()
  }
  if (result.outcome === 'refused') return { outcome: 'refused', refused: 'state', message: result.message, record: edited }
  if (result.outcome === 'conflict') {
    // The record under the rid holds another learning when its own text fingerprints to another rid.
    const wording = existing !== null && guideRid(guideFingerprint({ channel, subject: existing.labels.subject, text: existing.message.text })) !== rid
    return wording
      ? { outcome: 'refused', refused: 'wording', message: result.message }
      : { outcome: 'refused', refused: 'stale', message: result.message, record: edited }
  }
  // The replacement's `act` once this request's write to it lands (or landed, on a retry).
  const act = result.post?.labels.act ?? result.activate?.set?.act ?? existing?.labels.act
  // A retry goes on only toward the act its receipt holds. A first attempt finds no record this
  // request wrote: one with `edit=<request ID>` and no receipt was not written in this order.
  const retryMoved = recorded !== null && act !== recorded[2]
  const writtenWithoutReceipt = recorded === null && existing?.labels.edit === write.rid
  if (retryMoved || writtenWithoutReceipt || act === undefined) return moved()
  if (!recorded) await port.reply(edited.message.id, { id: `app:${write.rid}`, text: editReceiptText(rid, act!), labels: { kind: 'guide-edit' } })
  const stale = async () => ({ outcome: 'refused', refused: 'stale', message: `${target} changed since it was read`, record: await reread(port, channel, target, 'edit') }) as const
  if (result.post) {
    let posted: MessageView
    try {
      // `captureRecord` writes only string labels; its type is the loose record schema's.
      posted = await port.post(channel, { id: result.post.id, text: result.post.text, labels: result.post.labels as Record<string, string> })
    } catch (error) {
      if (error instanceof BoardError && error.status === 400) return { outcome: 'refused', refused: 'invalid', message: `the board refused the record: ${error.code}` }
      throw error
    }
    // Board replays an earlier post of the app's under the same client ID, a deleted one too: only this request's own post goes on.
    if (posted.deleted || posted.labels.edit !== write.rid || posted.labels.rid !== rid) {
      return { outcome: 'refused', refused: 'taken', message: `the board already holds another post of the app's under ${rid}` }
    }
  } else if (result.activate && existing && !await writeLabels(port, existing.message.id, result.activate)) {
    return { outcome: 'refused', refused: 'stale', message: `${rid} changed since it was read`, record: await reread(port, channel, rid, 'edit') }
  }
  if (!await writeLabels(port, edited.message.id, result.supersede)) return stale()
  return { outcome: 'written', record: await reread(port, channel, rid, 'edit') }
}

/**
 * Makes one guidance write for the UI route. The route has checked that the channel is listed and
 * that the guard passes every string; `guard` runs again on an edit's text, as a capture's does.
 * No write here adds authority: it writes only the labels `fixtures/guide.json` gives (§6, §13).
 */
export function writeGuide(port: BoardPort, write: GuideWrite, guard: Guard, today = new Date().toISOString().slice(0, 10)) {
  return write.kind === 'guide-edit' ? edit(port, write, guard, today) : lifecycle(port, write)
}
