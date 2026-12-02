import { BoardError, type Board } from '@vercel/board'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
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
 * Runs `task` while holding an exclusive `flock` on `file`, so one `migrate` write runs at a time
 * on this host: a plan's source write cannot interleave with another plan's release and claim.
 * A child `flock` holds the lock until its stdin closes, which also happens if this process dies.
 */
export async function withHostLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  const holder = spawn('flock', ['--exclusive', '--wait', '300', file, 'sh', '-c', 'echo locked; exec cat >/dev/null'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(holder, 'exit')
  try {
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once('data', () => resolve())
      holder.once('error', reject)
      void exited.then(([code]) => reject(new Error(`could not take the migrate lock ${file} (flock exited ${code})`)))
    })
    return await task()
  } finally {
    holder.stdin.end()
    await exited
  }
}

/** A plan's hash, as `migrate plan` prints it: SHA-256 in lowercase hex. */
export const planHash = z.string().regex(/^[0-9a-f]{64}$/, 'A plan is its SHA-256 in lowercase hex')

/** The root of the source list in `sys` (§9): one reply per source a plan retired or rejected. */
export const migrationRoot = { id: 'migration', channel: channels.sys, text: 'devchat migration source list' } as const
/** A source's reply ID. The prefix keeps it apart from any other post that names a Field Guide ID. */
export const sourceReplyId = (source: string) => `migration:${source}`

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
  await serviceAccount(handle)
  return handle.posted(boardMarker.id)
}

const holder = (migrating: string | undefined) => (migrating === undefined ? 'migrating is unset' : `migrating=${migrating}`)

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

/** Unsets `migrating` while it holds `plan`. Already unset is success; another plan's hash is refused. */
export async function releaseMigration(handle: Board, plan: string, log: Log) {
  const marker = await readMarker(handle)
  try {
    await handle.label(marker.id, { unset: ['migrating'], if: { migrating: plan } })
    log('applied: migrating unset on the board marker')
  } catch (error) {
    if (!isLabelConflict(error)) throw error
    const { migrating } = (await handle.posted(boardMarker.id)).labels
    if (migrating !== undefined) throw new Error(`another plan holds the board: ${holder(migrating)}`)
    log('unchanged: migrating is unset on the board marker')
  }
}

/**
 * Posts the source list while the board marker holds `plan`. Every post has a fixed client ID, so a
 * rerun replays each one and writes nothing new; the log counts the replies the thread gained.
 */
export async function postSources(handle: Board, plan: string, sources: readonly string[], log: Log) {
  const { migrating } = (await readMarker(handle)).labels
  if (migrating !== plan) throw new Error(`the board marker does not hold this plan: ${holder(migrating)}`)
  const port = createBoardPort(handle)
  const root = await handle.post(migrationRoot.channel, { id: migrationRoot.id, text: migrationRoot.text })
  const before = (await readWholeThread(port, root.id)).replies.length
  for (const source of sources) await handle.reply(root.id, { id: sourceReplyId(source), text: source })
  const added = (await readWholeThread(port, root.id)).replies.length - before
  log(added > 0 ? `applied: ${added} source ID(s) added to the source list` : 'unchanged: source list')
  log(`unchanged: ${sources.length - added} source ID(s) already listed`)
}
