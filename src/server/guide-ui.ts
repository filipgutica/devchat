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
 * rid), `invalid` (Board refused the write), or `incomplete` (an edit's first write landed, and
 * the board moved before the edit was complete). `stale`, `state`, and `incomplete` carry the record
 * as it is now; an edit's `stale` and `incomplete` also carry its `replacement`.
 */
export type GuideWriteResult =
  | { outcome: 'written' | 'replayed'; record: GuideRecord }
  | { outcome: 'refused'; refused: 'record' | 'stale' | 'state' | 'wording' | 'text' | 'taken' | 'invalid' | 'incomplete'; message: string; record?: GuideRecord; replacement?: GuideRecord }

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
 * posted before the edit's first write. Its text names the replacement's rid, the operation (a post,
 * or the activation of the root with that board ID), and the `act` the operation gives it.
 */
type EditOperation = { rid: string; root: string | null; act: string }
type EditWrite = Extract<GuideWrite, { kind: 'guide-edit' }>
const editReceiptText = ({ rid, root, act }: EditOperation) => `Edited to ${rid} by ${root === null ? 'post' : `activating ${root}`} at act ${act}.`
const editReceiptPattern = /^Edited to (g-[0-9a-f]{32}) by (?:post|activating ([0-9]+)) at act ([1-9][0-9]*)\.$/
function readEditReceipt(text: string): EditOperation | null {
  const match = editReceiptPattern.exec(text)
  return match ? { rid: match[1]!, root: match[2] ?? null, act: match[3]! } : null
}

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
 * supersedes the edited record. Each write holds on the labels read.
 *
 * An edit is two conditional writes on two posts, which Board cannot make atomic, so its guarantee
 * is about the answer, not the writes: it never answers 2xx unless the board, read after its last
 * write, shows the edit complete (`complete`). A concurrent client write can leave both records
 * active, or neither; the edit then answers `incomplete` with both, and the user sees and fixes
 * them, as it does whenever the board shows the replacement this request wrote. `stale` means the
 * board shows no record label this request wrote: the board moved before its first write landed.
 *
 * The writes run in this order:
 * 1. The receipt (`editReceiptText`), under the edited record: the replacement's rid, the operation
 *    (a post, or the activation of the root with that board ID), and the `act` it gives.
 * 2. That operation.
 * 3. The edited record, superseded.
 * A retry reads its receipt and goes on only with the same operation toward the same `act`; a
 * replacement this request wrote with no receipt was not written in this order. Any other state
 * answers `stale`. A `post` receipt with no replacement is ambiguous (never posted, or posted and
 * deleted): the retry posts, and Board's replay of a deleted post answers `taken`.
 */
async function edit(port: BoardPort, write: EditWrite, guard: Guard, today: string): Promise<GuideWriteResult> {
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
  const recorded = receipt && !receipt.deleted && receipt.re === edited.message.id ? readEditReceipt(receipt.text) : null
  if (receipt && recorded?.rid !== rid) return { outcome: 'refused', refused: 'taken', message: `another post of the app's holds the request ID ${write.rid}` }
  const existing = await guideRecord(port, channel, rid)
  const result = uiEdit({
    request: { id: write.rid, act: write.act },
    edited: { channel, labels: edited.labels },
    text,
    existing: existing && { text: existing.message.text, labels: existing.labels },
    created: today,
    guard,
  })
  // A replacement carrying this request's `edit` landed, so the edit is in part on the board.
  const stale = async (message: string) => {
    const records = await readEdit(port, write, rid)
    return editRefusal(records.replacement?.labels.edit === write.rid ? 'incomplete' : 'stale', message, edited, records)
  }
  if (result.outcome === 'refused') return { outcome: 'refused', refused: 'state', message: result.message, record: edited }
  if (result.outcome === 'conflict') {
    // The record under the rid holds another learning when its own text fingerprints to another rid.
    const wording = existing !== null && guideRid(guideFingerprint({ channel, subject: existing.labels.subject, text: existing.message.text })) !== rid
    return wording ? { outcome: 'refused', refused: 'wording', message: result.message } : stale(result.message)
  }
  if (result.outcome === 'unchanged') {
    // Both writes landed earlier: only the read of the board decides the replay.
    return recorded ? complete(port, write, edited, recorded, 'replayed') : stale(`${rid} was written without this edit's receipt`)
  }
  // This request's operation from the state read now, or null when it already wrote the replacement.
  const operation: EditOperation | null = result.post ? { rid, root: null, act: '1' }
    : result.activate && existing ? { rid, root: existing.message.id, act: result.activate.set?.act ?? '' }
    : null
  let expected: EditOperation
  if (recorded) {
    // A retry goes on only by its receipt's operation, toward its `act`: either that operation
    // landed on the root it names, or it is still the operation the state read now gives.
    const landed = operation === null && existing !== null && existing.labels.act === recorded.act
      && (recorded.root === null || existing.message.id === recorded.root)
    const same = operation !== null && operation.root === recorded.root && operation.act === recorded.act
    if (!landed && !same) return stale(`${rid} changed since this edit's receipt`)
    expected = recorded
  } else {
    if (operation === null) return stale(`${rid} was written without this edit's receipt`)
    await port.reply(edited.message.id, { id: `app:${write.rid}`, text: editReceiptText(operation), labels: { kind: 'guide-edit' } })
    expected = operation
  }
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
    return stale(`${rid} changed since it was read`)
  }
  if (!await writeLabels(port, edited.message.id, result.supersede)) {
    // The first write landed; the edited record moved before the supersede.
    return editRefusal('incomplete', `${target} changed after this edit wrote ${rid}`, edited, await readEdit(port, write, rid))
  }
  return complete(port, write, edited, expected, 'written')
}

/** An edit's two records as the board shows them now: the edited one, and the one with the edit's rid. */
type EditRecords = { source: GuideRecord | null; replacement: GuideRecord | null }
async function readEdit(port: BoardPort, write: EditWrite, rid: string): Promise<EditRecords> {
  const [source, replacement] = await Promise.all([guideRecord(port, write.channel, write.target), guideRecord(port, write.channel, rid)])
  return { source, replacement }
}

/** An edit's refusal, carrying both records as read; `edited` stands in for an edited record that is gone. */
function editRefusal(refused: 'stale' | 'incomplete', message: string, edited: GuideRecord, { source, replacement }: EditRecords): GuideWriteResult {
  return { outcome: 'refused', refused, message, record: source ?? edited, ...(replacement ? { replacement } : {}) }
}

/**
 * An edit's answer once its writes are done: `outcome` only when the board, read again, shows the
 * edit complete. The edited record is superseded by the rid, and the rid's record (the root every
 * reader takes) is active with this request's `edit`, at the receipt's `act`, and for an activation,
 * is the root the receipt names. Anything else is `incomplete`, with both records: this request's
 * first write landed, and the board moved since.
 */
async function complete(port: BoardPort, write: EditWrite, edited: GuideRecord, expected: EditOperation, outcome: 'written' | 'replayed'): Promise<GuideWriteResult> {
  const records = await readEdit(port, write, expected.rid)
  const { source, replacement } = records
  const superseded = source?.labels.state === 'superseded' && source.labels['superseded-by'] === expected.rid
  const active = replacement?.labels.state === 'active' && replacement.labels.edit === write.rid && replacement.labels.act === expected.act
    && (expected.root === null || replacement.message.id === expected.root)
  if (superseded && active) return { outcome, record: replacement }
  return editRefusal('incomplete', `the board does not show the edit of ${write.target} complete`, edited, records)
}

/**
 * Makes one guidance write for the UI route. The route has checked that the channel is listed and
 * that the guard passes every string; `guard` runs again on an edit's text, as a capture's does.
 * No write here adds authority: it writes only the labels `fixtures/guide.json` gives (§6, §13).
 */
export function writeGuide(port: BoardPort, write: GuideWrite, guard: Guard, today = new Date().toISOString().slice(0, 10)) {
  return write.kind === 'guide-edit' ? edit(port, write, guard, today) : lifecycle(port, write)
}
