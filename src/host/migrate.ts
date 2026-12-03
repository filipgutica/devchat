import { BoardError, type Board, type MessageView } from '@vercel/board'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { z } from 'zod'
import { createBoardPort } from '../server/board-port.ts'
import { guideRecord } from '../server/guide-ui.ts'
import { readWholeThread } from '../server/writer.ts'
import { boardMarker, channels, fieldGuideId, guideChannel, guideRecordRid } from '../shared/layout.ts'
import { serviceAccount } from './grants.ts'
import { hostPaths } from './settings.ts'

/**
 * The `sys` writes of a guidance migration (§9), which the tailnet login cannot make:
 * `devchat-host migrate` runs them as the service account through loopback, as board setup does.
 * `claim`, `sources`, and `release` are the steps of `devchat migrate apply`. `sources` binds the
 * plan's records file to its receipt by digest, before the apply posts any record; `release` takes
 * that same file and sets `done=1` only when each record stands on the board as planned, so `done=1`
 * is a fact the host checked. `abandon` is the recovery a person runs: it lets go of the board
 * without completing the plan.
 */

export const migrateActions = ['claim', 'sources', 'release', 'abandon'] as const

/**
 * The migrate steps this `devchat-host` takes, as `devchat-host migrate capabilities` prints it
 * (`migrate <n>`), so `devchat migrate apply` can refuse an older host before it claims the board.
 * 2: `sources --records` binds the records file, and `release --file` must bring that same file.
 * 3: `sources` also publishes the plan's own source IDs and its records lines under its receipt, so a
 * client reads what a complete plan covers from `sys` alone.
 */
export const migrateContract = 3

/** The host lock every `migrate` write holds, in the service account's state directory. */
export const migrateLockFile = `${hostPaths.stateDir}/migrate.lock`

/**
 * Runs `task` while this process holds an exclusive `flock` on `file`, so one `migrate` write runs
 * at a time on this host: a plan's source write cannot interleave with another plan's release and
 * claim. The lock belongs to this process's own open file: `flock` locks it through an inherited
 * descriptor and exits, so no other process holds it. Only closing the file, or this process
 * dying, frees it.
 */
export async function withHostLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  const fd = openSync(file, 'a', 0o600)
  try {
    const locker = spawn('flock', ['--exclusive', '--wait', '300', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] })
    // `once` rejects on the emitter's 'error', so a missing flock throws here.
    const [code] = await once(locker, 'exit')
    if (code !== 0) throw new Error(`could not take the migrate lock ${file} (flock exited ${code})`)
    return await task()
  } finally {
    closeSync(fd)
  }
}

/** A plan's hash, as `migrate plan` prints it: SHA-256 in lowercase hex. */
export const planHash = z.string().regex(/^[0-9a-f]{64}$/, 'A plan is its SHA-256 in lowercase hex')

/**
 * The source list in `sys` (§9): one root, found by its label, whose replies each hold one source ID
 * a plan retired or rejected. One set for every plan; the plan that first needs it creates it.
 */
export const sourceList = { channel: channels.sys, labels: { kind: 'migration-sources' }, text: 'devchat migration source list' } as const
/**
 * A plan's receipt in `sys`. The first `sources` run posts it before it appends anything, with the
 * digest of the plan's list, so every later run must bring the same list; it sets `listed=1` once
 * that list is in the source list and the plan's own parts (`receiptParts`) are under the receipt.
 * `release` sets `done=1` before it lets go of the board marker. So a receipt with `done=1` and the
 * marker without `migrating` mean that plan's apply finished, with exactly the list its digest names.
 */
export const migrationReceipt = { channel: channels.sys, kind: 'migration-receipt', text: 'devchat migration receipt' } as const

/**
 * Client IDs of a plan's posts in `sys`. They are stable, so a writer that reads before an earlier
 * writer's post has landed posts the same post again, which Board replays, and never a second one.
 * Board 0.56.1's client posts each as `key:<this principal>:<32 hex>`, derived from it, and Board
 * refuses a `key:` ID from any other principal (400): so only the service account can hold them,
 * and the tailnet login cannot post under one first.
 */
const migrationIds = {
  receipt: (plan: string) => `migration-receipt:${plan}`,
  receiptSource: (plan: string, source: string) => `migration-receipt-source:${plan}:${source}`,
  receiptRecord: (plan: string, line: number) => `migration-record:${plan}:${line}`,
  sourceList: (plan: string) => `migration-sources:${plan}`,
  source: (plan: string, source: string) => `migration:${plan}:${source}`,
}

/** A list's digest: SHA-256, in hex, of its distinct IDs sorted and joined by newlines (an empty list hashes ''). */
export const sourceListDigest = (ids: readonly string[]) => createHash('sha256').update([...new Set(ids)].sort().join('\n')).digest('hex')

/**
 * The source IDs of a `--file`: one Field Guide ID per line, a final newline allowed. Any other line
 * refuses the whole file, by line number only, so nothing of it is echoed.
 */
export function parseSourceIds(text: string) {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const bad = lines.findIndex((line) => !fieldGuideId.safeParse(line).success)
  if (bad !== -1) throw new Error(`line ${bad + 1} of the source file is not a Field Guide ID (guidance:v1:<64 hex>)`)
  return lines
}

/**
 * One guidance record a plan posts, as `release` checks it: its channel, rid, planned state, and the
 * Field Guide IDs its `mig.<n>` labels map.
 */
export type PlannedRecord = { channel: string; rid: string; state: 'active' | 'candidate'; sources: string[] }

/**
 * The records file of `sources --records` and `release --file`: one
 * `<channel> <rid> <active|candidate> <source> [<source>...]` per line, a final newline allowed, an
 * empty file for a plan that posts none. Any other line refuses the whole file, by line number only,
 * so nothing of it is echoed.
 */
export function parsePlannedRecords(text: string): PlannedRecord[] {
  return recordLines(text).map((line, index) => {
    const [channel, rid, state, ...sources] = line.split(' ')
    if (!guideChannel.safeParse(channel).success || !guideRecordRid.safeParse(rid).success || (state !== 'active' && state !== 'candidate')
      || sources.length === 0 || !sources.every((source) => fieldGuideId.safeParse(source).success)) {
      throw new Error(`line ${index + 1} of the record file is not <guide channel> <g-rid> <active|candidate> <Field Guide ID>...`)
    }
    return { channel: channel!, rid: rid!, state, sources }
  })
}

/** A records file's digest, which `sources` binds to the plan's receipt: SHA-256, in hex, of its bytes. */
export const recordsDigest = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * The replies `sources` posts under a plan's receipt, by the `part` label: each of the plan's own
 * source IDs (`part=source`, the reply's text is the ID), and each line of its records file
 * (`part=record`, `line=<n>` from 1, the text is the line without its newline). The source list is
 * shared by every plan, an abandoned one too; these say what this plan alone covers. A client
 * rebuilds the records file as the lines in `line` order, each followed by a newline, and checks it
 * against the receipt's `records` digest, and the IDs against its `digest`.
 */
export const receiptParts = { source: 'source', record: 'record' } as const

/** The longest records line a receipt part can hold: Board 0.56.1's message text limit. */
const recordLineMax = 10_000

/** A receipt part's identity: its `part` and `line` labels and its text. */
const partKey = (text: string, labels: Record<string, string>) => JSON.stringify([labels.part ?? '', labels.line ?? '', text])

/** The records file's lines, each without its newline (none for an empty file). */
const recordLines = (text: string) => {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

type Log = (line: string) => void

const isBoardError = (code: string) => (error: unknown) => error instanceof BoardError && error.code === code
const isLabelConflict = isBoardError('label_conflict')
const isDuplicateId = isBoardError('duplicate_id')
const isPostNotFound = isBoardError('post_not_found')

/**
 * Posts under the stable client ID `id`, and returns the post only if `expected` accepts it as
 * `what`. On Board 0.56.1 a post under an ID this profile already holds replays the first post
 * unchanged, whatever its text or labels, and another profile's post answers 409 `duplicate_id`;
 * either way the post that holds the ID is checked. One an earlier writer posted is used. Any other
 * post, a deleted one, or one `posted` does not show this account, is never adopted, and the write
 * is refused, naming the ID. Deleting a post does not free its ID, so the refusal offers no fix.
 */
async function postOnce(handle: Board, id: string, what: string, write: () => Promise<MessageView>, expected: (message: MessageView) => boolean) {
  const refused = new Error(`client ID ${id} is held by another post, not ${what}`)
  let held: MessageView
  try {
    held = await write()
  } catch (error) {
    if (!isDuplicateId(error)) throw error
    try {
      held = await handle.posted(id)
    } catch (lookup) {
      if (isPostNotFound(lookup)) throw refused
      throw lookup
    }
  }
  if (!held.deleted && expected(held)) return held
  throw refused
}

const isSysRoot = (message: MessageView, labels: Record<string, string>) => message.channel === channels.sys && message.re === null
  && Object.entries(labels).every(([key, value]) => message.labels[key] === value)

/** The board marker, after checking that this handle is the service account that posted it. */
async function readMarker(handle: Board) {
  await serviceAccount(handle, 'devchat-host migrate')
  return handle.posted(boardMarker.id)
}

const holder = (migrating: string | undefined) => (migrating === undefined ? 'migrating is unset' : `migrating=${migrating}`)

/**
 * The oldest root in `sys` that itself carries all of `labels`, written by this handle's own
 * account. Board's label filter also matches a thread by a reply's labels, so each summary's root
 * is checked, and every page is read before the oldest is picked.
 */
async function findSysRoot(handle: Board, labels: Record<string, string>) {
  const { principal } = await handle.me()
  const roots: MessageView[] = []
  for (let before: string | undefined; ;) {
    const page = await handle.threads({ channel: channels.sys, label: labels, limit: 100, ...(before === undefined ? {} : { before }) })
    roots.push(...page.threads.map(({ message }) => message).filter((message) => message.by.principal === principal && isSysRoot(message, labels)))
    if (!page.older) break
    before = page.older
  }
  return roots.sort((a, b) => Number(a.id) - Number(b.id))[0] ?? null
}

const findReceipt = (handle: Board, plan: string) => findSysRoot(handle, { kind: migrationReceipt.kind, plan })

/**
 * How the record with this rid stands, read as the service account through the app's own lookup
 * (`guideRecord`: the oldest valid root that carries the rid): `missing` when none does, `planned`
 * when it is in its planned state and maps every source of the plan's line, else `other`.
 */
async function standing(handle: Board, record: PlannedRecord) {
  const found = await guideRecord(createBoardPort(handle), record.channel, record.rid)
  if (found === null) return 'missing'
  const mapped = new Set(Object.entries(found.labels).filter(([key]) => key.startsWith('mig.')).map(([, id]) => id))
  return found.labels.state === record.state && record.sources.every((source) => mapped.has(source)) ? 'planned' : 'other'
}

/**
 * Sets `migrating=<plan>` while it is unset. Holding it already is success, so an interrupted apply
 * resumes. While the marker is free, a plan whose receipt is complete is not claimed again: a second
 * apply that read the board before the first one released it finds the plan done, under the host lock.
 */
export async function claimMigration(handle: Board, plan: string, log: Log) {
  const marker = await readMarker(handle)
  if (marker.labels.migrating === undefined) {
    const receipt = await findReceipt(handle, plan)
    if (receipt?.labels.listed === '1' && receipt.labels.done === '1') {
      log(`unchanged: plan ${plan} is complete; the board marker is not claimed`)
      return
    }
  }
  try {
    await handle.label(marker.id, { set: { migrating: plan }, if: { migrating: null } })
    log(`applied: migrating=${plan} on the board marker`)
  } catch (error) {
    if (!isLabelConflict(error)) throw error
    const { migrating } = (await handle.posted(boardMarker.id)).labels
    if (migrating !== plan) throw new Error(`another plan holds the board: ${holder(migrating)}`)
    log(`unchanged: migrating=${plan} on the board marker`)
  }
}

/**
 * Posts the plan's sources in the source list while the board marker holds `plan`, and the plan's
 * own parts under its receipt (`receiptParts`). The receipt comes first and binds the plan to this
 * list's digest and to its records file's digest; a run with another list or records file for the
 * same plan is refused before it writes anything. A rerun posts only what is missing, and `listed=1`
 * comes last.
 */
export async function postSources(handle: Board, plan: string, sources: readonly string[], recordsText: string, log: Log) {
  const lines = recordLines(recordsText)
  parsePlannedRecords(recordsText)
  if (recordsText !== '' && !recordsText.endsWith('\n')) throw new Error('the records file must end with a newline, so its lines rebuild it byte for byte')
  const long = lines.findIndex((line) => line.length > recordLineMax)
  if (long !== -1) throw new Error(`line ${long + 1} of the record file is longer than a board post (${recordLineMax} characters): nothing was written`)
  const { migrating } = (await readMarker(handle)).labels
  if (migrating !== plan) throw new Error(`the board marker does not hold this plan: ${holder(migrating)}`)
  const wanted = [...new Set(sources)]
  const digest = sourceListDigest(wanted)
  const records = recordsDigest(recordsText)
  const found = await findReceipt(handle, plan)
  const receiptLabels = { kind: migrationReceipt.kind, plan }
  const receipt = found ?? await postOnce(handle, migrationIds.receipt(plan), `plan ${plan}'s receipt in sys`,
    () => handle.post(migrationReceipt.channel, {
      id: migrationIds.receipt(plan), text: migrationReceipt.text, labels: { ...receiptLabels, sources: String(wanted.length), digest, records },
    }),
    (message) => isSysRoot(message, receiptLabels))
  if (receipt.labels.digest !== digest) {
    throw new Error(`plan ${plan}'s source list changed: its receipt holds digest ${receipt.labels.digest ?? '(none)'}, this list ${digest}`)
  }
  if (receipt.labels.records !== records) {
    throw new Error(`plan ${plan}'s records changed: its receipt binds records ${receipt.labels.records ?? '(none)'}, this file ${records}. Nothing was written: run devchat migrate apply again, which resumes with the records file the receipt binds`)
  }
  log(found ? `unchanged: receipt for plan ${plan}` : `applied: receipt for plan ${plan} (${wanted.length} source IDs, digest ${digest}, records ${records})`)
  const root = await findSysRoot(handle, sourceList.labels) ?? await postOnce(handle, migrationIds.sourceList(plan), 'the source list in sys',
    () => handle.post(sourceList.channel, { id: migrationIds.sourceList(plan), text: sourceList.text, labels: { ...sourceList.labels } }),
    (message) => isSysRoot(message, sourceList.labels))
  const listed = new Set((await readWholeThread(createBoardPort(handle), root.id)).replies.map(({ text }) => text))
  const missing = wanted.filter((source) => !listed.has(source))
  for (const source of missing) {
    const id = migrationIds.source(plan, source)
    await postOnce(handle, id, 'a reply in the source list', () => handle.reply(root.id, { id, text: source }),
      (message) => message.re === root.id && message.text === source)
  }
  log(missing.length > 0 ? `applied: ${missing.length} source ID(s) added to the source list` : 'unchanged: source list')
  log(`unchanged: ${wanted.length - missing.length} source ID(s) already listed`)
  const parts = [
    ...wanted.map((source) => ({ id: migrationIds.receiptSource(plan, source), text: source, labels: { part: receiptParts.source } })),
    ...lines.map((line, index) => ({ id: migrationIds.receiptRecord(plan, index + 1), text: line, labels: { part: receiptParts.record, line: String(index + 1) } })),
  ]
  const { principal } = await handle.me()
  const held = new Set((await readWholeThread(createBoardPort(handle), receipt.id)).replies
    .filter((reply) => reply.by.principal === principal && !reply.deleted)
    .map((reply) => partKey(reply.text, reply.labels)))
  const unposted = parts.filter((part) => !held.has(partKey(part.text, part.labels)))
  for (const part of unposted) {
    await postOnce(handle, part.id, `a part of plan ${plan}'s receipt`, () => handle.reply(receipt.id, part),
      (message) => message.re === receipt.id && partKey(message.text, message.labels) === partKey(part.text, part.labels))
  }
  log(unposted.length > 0 ? `applied: ${unposted.length} part(s) under plan ${plan}'s receipt (${wanted.length} source ID(s), ${lines.length} record line(s) in all)` : `unchanged: plan ${plan}'s receipt parts`)
  if (receipt.labels.listed === '1') log(`unchanged: plan ${plan}'s source list is complete`)
  else {
    await handle.label(receipt.id, { set: { listed: '1' } })
    log(`applied: plan ${plan}'s source list is complete`)
  }
}

/**
 * Completes the plan's receipt and unsets `migrating`, while the marker holds `plan`. `recordsText`
 * must be the records file `sources` bound to the receipt, byte for byte (an empty file only when
 * it bound an empty one), and `done=1` is set only when each of its records stands on the board in
 * its planned state with its sources; otherwise the release is refused and `migrating` stays set,
 * so the apply can resume or a person can `abandon` it. A plan with no receipt (no `sources` yet)
 * is refused. Once released, a rerun with a complete receipt is a no-op; another plan's hash, or a
 * plan that never completed, is refused.
 */
export async function releaseMigration(handle: Board, plan: string, recordsText: string, log: Log) {
  const marker = await readMarker(handle)
  const { migrating } = marker.labels
  const receipt = await findReceipt(handle, plan)
  if (migrating === undefined) {
    if (receipt?.labels.listed !== '1' || receipt.labels.done !== '1') {
      throw new Error(`plan ${plan} is not complete: it holds no receipt with listed=1 and done=1, and migrating is unset`)
    }
    log(`unchanged: plan ${plan} is complete and migrating is unset`)
    return
  }
  if (migrating !== plan) throw new Error(`another plan holds the board: ${holder(migrating)}`)
  if (receipt?.labels.listed !== '1') throw new Error(`plan ${plan} has no complete source list yet: run migrate sources first`)
  if (receipt.labels.done !== '1') {
    const digest = recordsDigest(recordsText)
    if (receipt.labels.records !== digest) {
      throw new Error(`plan ${plan}'s receipt binds records ${receipt.labels.records ?? '(none)'}, and this file is ${digest}: release takes the records file apply wrote and sources bound, migrate/plans/${plan}.records-${receipt.labels.records ?? '(none)'}. migrating stays set: run devchat migrate apply again to resume, or let go with devchat-host migrate abandon --plan ${plan}`)
    }
    const records = parsePlannedRecords(recordsText)
    const missing: PlannedRecord[] = []
    const other: PlannedRecord[] = []
    for (const record of records) {
      const found = await standing(handle, record)
      if (found === 'missing') missing.push(record)
      else if (found === 'other') other.push(record)
    }
    const [wrong] = other
    if (wrong) {
      throw new Error(`plan ${plan} is not complete: ${other.length} of its ${records.length} record(s) stand on the board in another state or without their sources, such as ${wrong.rid} in ${wrong.channel} (planned ${wrong.state}, mapping ${wrong.sources.join(', ')}). A rerun cannot change that: let go with devchat-host migrate abandon --plan ${plan}, then plan its sources again`)
    }
    const [first] = missing
    if (first) {
      throw new Error(`plan ${plan} is not complete: ${missing.length} of its ${records.length} record(s) do not stand on the board, such as ${first.rid} (${first.state}) in ${first.channel}. migrating stays set: run devchat migrate apply again to post them, or let go with devchat-host migrate abandon --plan ${plan}`)
    }
    log(`unchanged: ${records.length} planned record(s) stand on the board`)
    await handle.label(receipt.id, { set: { done: '1' } })
    log(`applied: receipt for plan ${plan} complete`)
  }
  try {
    await handle.label(marker.id, { unset: ['migrating'], if: { migrating: plan } })
    log('applied: migrating unset on the board marker')
  } catch (error) {
    if (!isLabelConflict(error)) throw error
    throw new Error(`another plan holds the board: ${holder((await handle.posted(boardMarker.id)).labels.migrating)}`)
  }
}

/**
 * Unsets `migrating` while the marker holds `plan`, and leaves the plan's receipt as it is: the
 * plan stays incomplete, so its apply can claim the board again and resume. Unset already is a
 * no-op; another plan's hash is refused.
 */
export async function abandonMigration(handle: Board, plan: string, log: Log) {
  const marker = await readMarker(handle)
  const { migrating } = marker.labels
  if (migrating === undefined) {
    log('unchanged: migrating is unset')
    return
  }
  if (migrating !== plan) throw new Error(`another plan holds the board: ${holder(migrating)}`)
  try {
    await handle.label(marker.id, { unset: ['migrating'], if: { migrating: plan } })
    log(`applied: migrating unset on the board marker; plan ${plan} stays incomplete`)
  } catch (error) {
    if (!isLabelConflict(error)) throw error
    throw new Error(`another plan holds the board: ${holder((await handle.posted(boardMarker.id)).labels.migrating)}`)
  }
}
