import { BoardError, type Board, type MessageView } from '@vercel/board'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { z } from 'zod'
import { createBoardPort } from '../server/board-port.ts'
import { readWholeThread } from '../server/writer.ts'
import { boardMarker, channels, fieldGuideId } from '../shared/layout.ts'
import { serviceAccount } from './grants.ts'
import { hostPaths } from './settings.ts'

/**
 * The three `sys` writes of a guidance migration (§9), which the tailnet login cannot make:
 * `devchat-host migrate` runs them as the service account through loopback, as board setup does.
 */

export const migrateActions = ['claim', 'sources', 'release'] as const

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
    const [code] = await Promise.race([once(locker, 'exit'), once(locker, 'error').then(([error]) => { throw error })])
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
 * a plan retired or rejected. One set for every plan. Posts carry no client ID, so no other post's
 * ID can block them; the host lock keeps a second root or a repeated reply from appearing.
 */
export const sourceList = { channel: channels.sys, labels: { kind: 'migration-sources' }, text: 'devchat migration source list' } as const
/**
 * A plan's receipt in `sys`. The first `sources` run posts it before it appends anything, with the
 * digest of the plan's list, so every later run must bring the same list; it sets `listed=1` once
 * that list is on the board. `release` sets `done=1` before it lets go of the board marker. So a
 * receipt with `done=1` and the marker without `migrating` mean that plan's apply finished, with
 * exactly the list its digest names.
 */
export const migrationReceipt = { channel: channels.sys, kind: 'migration-receipt', text: 'devchat migration receipt' } as const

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

type Log = (line: string) => void

const isLabelConflict = (error: unknown) => error instanceof BoardError && error.code === 'label_conflict'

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
    roots.push(...page.threads.map(({ message }) => message).filter((message) => message.re === null && message.by.principal === principal
      && Object.entries(labels).every(([key, value]) => message.labels[key] === value)))
    if (!page.older) break
    before = page.older
  }
  return roots.sort((a, b) => Number(a.id) - Number(b.id))[0] ?? null
}

const findReceipt = (handle: Board, plan: string) => findSysRoot(handle, { kind: migrationReceipt.kind, plan })

/** Sets `migrating=<plan>` while it is unset. Holding it already is success, so an interrupted apply resumes. */
export async function claimMigration(handle: Board, plan: string, log: Log) {
  const marker = await readMarker(handle)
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
 * Posts the plan's sources in the source list while the board marker holds `plan`. The plan's
 * receipt comes first and binds the plan to this list's digest; a run with another list for the
 * same plan is refused before it writes anything. A rerun posts only what is missing.
 */
export async function postSources(handle: Board, plan: string, sources: readonly string[], log: Log) {
  const { migrating } = (await readMarker(handle)).labels
  if (migrating !== plan) throw new Error(`the board marker does not hold this plan: ${holder(migrating)}`)
  const wanted = [...new Set(sources)]
  const digest = sourceListDigest(wanted)
  let receipt = await findReceipt(handle, plan)
  if (receipt && receipt.labels.digest !== digest) {
    throw new Error(`plan ${plan}'s source list changed: its receipt holds digest ${receipt.labels.digest ?? '(none)'}, this list ${digest}`)
  }
  if (receipt) log(`unchanged: receipt for plan ${plan}`)
  else {
    receipt = await handle.post(migrationReceipt.channel, {
      text: migrationReceipt.text,
      labels: { kind: migrationReceipt.kind, plan, sources: String(wanted.length), digest },
    })
    log(`applied: receipt for plan ${plan} (${wanted.length} source IDs, digest ${digest})`)
  }
  const root = await findSysRoot(handle, sourceList.labels)
    ?? await handle.post(sourceList.channel, { text: sourceList.text, labels: { ...sourceList.labels } })
  const listed = new Set((await readWholeThread(createBoardPort(handle), root.id)).replies.map(({ text }) => text))
  const missing = wanted.filter((source) => !listed.has(source))
  for (const source of missing) await handle.reply(root.id, { text: source })
  log(missing.length > 0 ? `applied: ${missing.length} source ID(s) added to the source list` : 'unchanged: source list')
  log(`unchanged: ${wanted.length - missing.length} source ID(s) already listed`)
  if (receipt.labels.listed === '1') log(`unchanged: plan ${plan}'s source list is complete`)
  else {
    await handle.label(receipt.id, { set: { listed: '1' } })
    log(`applied: plan ${plan}'s source list is complete`)
  }
}

/**
 * Completes the plan's receipt and unsets `migrating`, while the marker holds `plan`. A plan with
 * no receipt (no `sources` yet) is refused. Once released, a rerun with a complete receipt is a
 * no-op; another plan's hash, or a plan that never completed, is refused.
 */
export async function releaseMigration(handle: Board, plan: string, log: Log) {
  const marker = await readMarker(handle)
  const { migrating } = marker.labels
  const receipt = await findReceipt(handle, plan)
  if (migrating === undefined) {
    if (receipt?.labels.done !== '1') throw new Error(`plan ${plan} is not complete: it holds no receipt with done=1, and migrating is unset`)
    log(`unchanged: plan ${plan} is complete and migrating is unset`)
    return
  }
  if (migrating !== plan) throw new Error(`another plan holds the board: ${holder(migrating)}`)
  if (receipt?.labels.listed !== '1') throw new Error(`plan ${plan} has no complete source list yet: run migrate sources first`)
  if (receipt.labels.done !== '1') {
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
