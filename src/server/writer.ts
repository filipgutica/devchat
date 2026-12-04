import { board, BoardError, type Board, type MessageView } from '@vercel/board'
import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  appMarker, boardMarker, boardTextLimit, channels, intentSchema, isItemLaunch, isUiNamespace, reactionText, refusalReasons, type Intent, type LaunchWrite, type RefusalReason, type UserPostWrite,
} from '../shared/layout.ts'
import { machineKey, type Settings } from '../host/settings.ts'
import { attachmentOf, currentText, groupOf, itemParts } from '../shared/items.ts'
import type { UserWriteRefusal } from '../shared/post-refusals.ts'
import { isGithubRepo } from '../shared/github.ts'
import { cancelInboxSchedules, createBoardPort, type BoardPort } from './board-port.ts'
import { foldState, foldVersion, isStateLabel, stateChange } from './fold.ts'
import { guardReason } from './guard.ts'
import { modelHarness, type LaunchRefusal } from './send-work.ts'

const conversationChannels: readonly string[] = [channels.todos, channels.work, channels.msg]

/**
 * The app's own state, beside the board: the `epoch` it last ran under, the `fold` version its
 * cursors were folded with (absent before release 2), and, per conversation channel, the fold
 * cursor, a Board read cursor up to which every thread is folded (§12).
 */
const appStateSchema = z.object({
  epoch: z.string().nullable(),
  fold: z.number().int().optional(),
  folded: z.record(z.string(), z.string()),
})
type AppState = z.infer<typeof appStateSchema>

async function readAppState(file: string): Promise<AppState | null> {
  try {
    return appStateSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeAppState(file: string, state: AppState) {
  await writeFile(`${file}.tmp`, JSON.stringify(state))
  await rename(`${file}.tmp`, file)
}

/** The app's own post with this client ID, or null. Any other error ends the pass. */
export async function findOwn(port: BoardPort, id: string) {
  try {
    return await port.getPost(id)
  } catch (error) {
    if (error instanceof BoardError && error.code === 'post_not_found') return null
    throw error
  }
}

/**
 * Each thread with the post its `turn` names, the question that waits or the user's answer, which a
 * Needs you row and the morning summary show. A later reply can follow it: the pending guard skips an
 * agent's note that does not answer the user (§2), so `last` is not always the turn.
 */
export async function withTurn<T extends { message: MessageView; last: MessageView | null }>(port: BoardPort, threads: T[]) {
  return Promise.all(threads.map(async (thread) => {
    const { turn } = thread.message.labels
    const post = !turn ? null : thread.last?.labels.rid === turn ? thread.last : await findOwn(port, `app:${turn}`)
    return { ...thread, turn: post && !post.deleted ? post : null }
  }))
}

/** Every thread of a channel, or of a label query on it, whose root is not deleted, a page at a time. */
export async function allThreads(port: BoardPort, query: { channel: string; label?: string[]; text?: string }) {
  const threads: Awaited<ReturnType<BoardPort['threads']>>['threads'] = []
  for (let before: string | undefined; ;) {
    const page = await port.threads({ ...query, limit: 500, ...(before ? { before } : {}) })
    threads.push(...page.threads.filter(({ message }) => !message.deleted))
    if (!page.older) return threads
    before = page.older
  }
}

/** Every page of a channel's messages after `after` (Board's `'0'` is the start), oldest first. */
export async function* channelPages(port: BoardPort, channel: string, after: string) {
  for (let page = await port.readChannel(channel, { after }); page.messages.length > 0;
    page = await port.readChannel(channel, { after: page.cursor })) {
    yield page
  }
}

/** A thread's root and every reply, oldest first. */
export async function readWholeThread(port: BoardPort, rootId: string) {
  let page = await port.readThread(rootId, { after: rootId })
  const root = page.message
  const replies: MessageView[] = []
  for (let last = page.replies.at(-1); last; last = page.replies.at(-1)) {
    replies.push(...page.replies)
    page = await port.readThread(rootId, { after: last.id })
  }
  return { root, replies }
}

/** A label write that skips a post deleted on the board: it keeps no labels, so none are left to write. */
export async function setLabelsUnlessDeleted(port: BoardPort, id: string, change: Parameters<BoardPort['setLabels']>[1]) {
  try {
    await port.setLabels(id, change)
  } catch (error) {
    if (!(error instanceof BoardError && error.code === 'message_deleted')) throw error
  }
}

const stateOf = (root: MessageView, replies: MessageView[]) =>
  foldState({ channel: root.channel, root: root.labels, replies: replies.filter(({ deleted }) => !deleted).map(({ labels }) => labels) })

/** Use the attachment from the committed posts, even if the root projection is stale. */
const foldedAttachment = (root: MessageView, state: Labels) => attachmentOf(state.att === undefined ? { ...root.labels, att: undefined } : state)

/**
 * Refolds a thread from its root and writes the labels that changed (§2, "State is a fold"): the
 * root's state labels, and `react` on each post the user reacted to, root included, which shows
 * the newest live reaction to it and goes when none is left. The user's own replies, answers and
 * reactions, take no reaction, so their `react` is the one they were written with.
 */
export async function foldThread(port: BoardPort, rootId: string) {
  const { root, replies } = await readWholeThread(port, rootId)
  const live = replies.filter(({ deleted }) => !deleted)
  const state = stateOf(root, replies)
  const change = stateChange(root.labels, state)
  if (change) await setLabelsUnlessDeleted(port, root.id, change)
  if (root.deleted) return state
  const newest = new Map<string, string>()
  for (const { labels } of live) if (labels.by === 'user' && labels.re !== undefined && labels.react !== undefined) newest.set(labels.re, labels.react)
  for (const post of [root, ...live]) {
    if (post !== root && post.labels.by === 'user') continue
    const react = post.labels.rid === undefined ? undefined : newest.get(post.labels.rid)
    if (react === post.labels.react) continue
    await setLabelsUnlessDeleted(port, post.id, react === undefined ? { set: {}, unset: ['react'] } : { set: { react }, unset: [] })
  }
  return state
}

/** `<owner>/<repo>` as GitHub names it, with its owner on the allowlist, ignoring case (§5). */
export const isAllowlisted = (repo: string, allowlist: readonly string[]) => {
  const owner = isGithubRepo(repo) ? repo.slice(0, repo.indexOf('/')).toLowerCase() : undefined
  return owner !== undefined && allowlist.some((entry) => entry.toLowerCase() === owner)
}

/**
 * The T3 environment of the machine a todo or work root came from: its `env` label, or, for a root
 * written before the host had a machine map (release 1.4.0) or under a name the map spells in
 * another case, the map's entry for its `machine`, matched ignoring case. Derived each time and
 * never written to the root: the writer set `env` once, from the intent, and nothing rewrites it.
 * Undefined when neither names one.
 */
export function originEnv(labels: Readonly<Record<string, string | undefined>>, machines: Readonly<Record<string, string>>) {
  if (labels.env !== undefined) return labels.env
  const key = labels.machine === undefined ? undefined : machineKey(machines, labels.machine)
  return key === undefined ? undefined : machines[key]
}

/** The PR number of a pull request URL, for its `pr.<n>` label, or null. */
const prNumber = (url: string) => /\/pull\/(\d{1,9})\/?$/.exec(new URL(url).pathname)?.[1] ?? null
const issueRef = /^(?:https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d{1,9})\/?|([^/]+\/[^/]+)#(\d{1,9})|#?(\d{1,9}))$/iu
const pullRef = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d{1,9}\/?$/iu

/** An issue's comparable name, using the filing repo for a bare number. */
function normalizedIssue(value: string, repo: string | undefined) {
  const match = issueRef.exec(value)
  if (!match) return undefined
  const [, urlRepo, urlNumber, shortRepo, shortNumber, bareNumber] = match
  return `${(urlRepo ?? shortRepo ?? repo ?? '').toLowerCase()}#${Number(urlNumber ?? shortNumber ?? bareNumber)}`
}

/** Inbox items have no filing repo; project items still follow the allowlist. */
export const canMirrorRepo = (repo: string | undefined, allowlist: readonly string[]) => repo === undefined || isAllowlisted(repo, allowlist)

const hasGuardedField = (intent: Intent) => Object.values(intent).some((value) => typeof value === 'string' && guardReason(value) !== null)

/**
 * A canonical write, or why Board refused it for good, having written nothing: `invalid` for a 400,
 * the post as given, and `taken` for a 409 `duplicate_id`, its client ID held by a post of another
 * author, which the app cannot see. Either way the write is refused and the queue moves on. Any
 * other error ends the pass, and the next pass retries the same intent.
 */
async function writeCanonical(write: () => Promise<MessageView>): Promise<MessageView | 'invalid' | 'taken'> {
  try {
    return await write()
  } catch (error) {
    if (!(error instanceof BoardError)) throw error
    const refused = error.status === 400 ? 'invalid' : error.status === 409 && error.code === 'duplicate_id' ? 'taken' : null
    if (!refused) throw error
    console.error(`devchat: board refused a post for good (${error.code}): ${error.message}`)
    return refused
  }
}

type Labels = Record<string, string>
/** A post as the app writes it: its channel, the root it replies to (null for a root), text, and labels. */
type PlannedPost = { channel: string; parent: string | null; text: string; labels: Labels }

/**
 * The post with its `digest` label: the SHA-256 of the exact text the app asks Board to write, in
 * hex. Board rewrites a known `@handle` in the text it stores, so a replay compares this label, not
 * the stored text. Only the app's canonical write sets it: no intent or UI write carries labels.
 */
export const withDigest = <T extends { text: string; labels: Labels }>(post: T): T => ({
  ...post,
  labels: { ...post.labels, digest: createHash('sha256').update(post.text).digest('hex') },
})

/**
 * Whether `written`, the app's post with a rid's client ID, is `post`: the same channel, parent
 * root, and labels, its text's `digest` among them. A root's state labels change with its thread,
 * and its `env` with the host's machine map, so neither is compared. Nor are `title` and `harness` on
 * a root with a `title`: the origin fill sets them together from what T3 says of its thread, so
 * before the fill a `harness` the client did not send still marks a reused rid. A deleted post keeps
 * no labels, and a post without `digest` was not written as `post`, so neither is.
 */
function isWrittenAs(written: MessageView, post: PlannedPost) {
  // Labels the app sets on a post after writing it: a root's state, `env`, and the `pushed` that push
  // sets (§14), the `title` and `harness` the origin fill sets on a root (only together, so only once
  // it has a `title`), the `thread` the bridge sets on the user's launched root, the `react` the fold sets on a post the user reacted to, a root or a reply the user
  // did not write, and the `fwd` the bridge sets on a message it forwarded. The user's replies take
  // no reaction, so a reaction's `react` is the one it was written with.
  const filled = written.re === null && written.labels.title !== undefined
  // The `thread` the bridge sets on a root the user's Send work made, once T3 started it (hub plan
  // §3.4). An agent's root carries the thread its client sent, so a reused rid with another still conflicts.
  const launched = written.re === null && written.labels.by === 'user'
  const later = (key: string) => (written.re === null && (isStateLabel(key) || key === 'env' || key === 'pushed'))
    || (filled && (key === 'title' || key === 'harness'))
    || (launched && key === 'thread')
    || (key === 'react' && (written.re === null || written.labels.by !== 'user'))
    || key === 'fwd'
  const fixed = (labels: Labels) => Object.fromEntries(Object.entries(labels).filter(([key]) => !later(key)))
  return !written.deleted && written.channel === post.channel && written.re === post.parent
    && isDeepStrictEqual(fixed(written.labels), fixed(post.labels))
}

const fingerprint = (tuple: unknown[]) => `1:${createHash('sha256').update(JSON.stringify(tuple)).digest('hex')}`

const definedLabels = (labels: Record<string, string | undefined>): Labels =>
  Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => entry[1] !== undefined))

/** An intent that the app writes as a post: every kind but an ack. */
type PostIntent = Exclude<Intent, { kind: 'ack' }>

type WriterOptions = {
  settings: Pick<Settings, 'allowlist' | 'machines'>
  /** Where the app keeps its epoch and fold cursors: a file in its state directory. */
  stateFile: string
  openBoard?: () => Board
}

/** What the route's T3 check found for a launch: the root's `env` from the machine map, and its repo from T3's project. */
type LaunchChecked = { env: string; repo: string }

/**
 * The client ID of the app's own `inbox` post for an MCP `post` of `rid`. Client IDs are scoped by
 * author, so the app's IDs share one space: a bare rid would let a caller take an ID the app needs
 * later, such as `app:<rid>` for a canonical post or `out:<id>` for a delivery record. No other
 * app post uses the `mcp:` prefix, and `rid`'s 196 characters leave room for it in Board's 200.
 */
const mcpInboxId = (rid: string) => `mcp:${rid}`

/**
 * What came of an intent MCP `post` gave the app (hub plan §1.2): applied, or refused with the
 * ingest's reason. `inbox` names the app's saved receipt when present.
 */
export type PostDecision = { rid: string; inbox: string; applied: true } | { rid: string; inbox?: string; refused: RefusalReason }

/** Why the app refuses a UI write it parsed: see `writeUser`. */

/**
 * The state writer (§2, §12): the only writer in the conversation channels. Each pass cancels
 * pending `inbox` schedules, ingests `inbox` from `applied` in log order, then folds every thread
 * with a post after the fold cursors. A UI write posts and folds its thread. Passes and UI writes
 * run one at a time, in call order, so no two interleave on the board.
 */
export function createStateWriter({ settings, stateFile, openBoard = () => board() }: WriterOptions) {
  let inboxSchedulesCanceled = 0
  // The tail of the queue of passes and UI writes. A failed task still lets the next one start.
  let queue: Promise<unknown> = Promise.resolve()
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }

  /**
   * The text and labels of the canonical post `intent` stands for. A root's routing labels are set
   * here, once; no later post or fold changes them.
   */
  function canonicalPost(intent: PostIntent, verified: boolean): { text: string; labels: Labels } | RefusalReason {
    if (intent.kind === 'msg') {
      const kind = intent.summary === 1 ? 'summary' : undefined
      return withDigest({ text: intent.text, labels: definedLabels({ rid: intent.rid, by: intent.by, repo: intent.repo, kind }) })
    }
    if (!('root' in intent)) {
      const { machine } = intent
      const submittedIssue = intent.kind === 'work' || intent.kind === 'item' ? intent.issue : undefined
      const issue = intent.kind === 'item' && submittedIssue !== undefined
        ? normalizedIssue(submittedIssue, intent.repo) ?? submittedIssue : submittedIssue
      const post = withDigest({
        text: intent.text,
        labels: definedLabels({
          rid: intent.rid,
          by: intent.by,
          repo: intent.repo,
          machine,
          env: machine !== undefined && Object.hasOwn(settings.machines, machine) ? settings.machines[machine] : undefined,
          thread: verified && 'thread' in intent ? intent.thread : undefined,
          harness: intent.harness,
          issue,
          work: 'work' in intent && intent.work === 1 ? '1' : undefined,
          item: intent.kind === 'item' ? '1' : undefined,
          // `mv`: whois verified `machine` (MCP `post`), so it is no client's claim.
          mv: verified ? '1' : undefined,
        }),
      })
      if (intent.kind === 'item') {
        const tuple = [intent.kind, intent.by, post.labels.digest, intent.repo?.toLowerCase(),
          issue, machine, intent.harness, intent.work]
        post.labels.req = fingerprint(tuple)
      }
      return post
    }
    if (intent.kind === 'queue') {
      return withDigest({ text: 'Queued.', labels: definedLabels({ rid: intent.rid, by: intent.by, kind: intent.kind, dest: intent.dest }) })
    }
    if (intent.kind === 'start') {
      const { machine, thread, harness } = intent
      const tuple = [intent.kind, intent.root, intent.by, machine, thread, harness, verified]
      const req = fingerprint(tuple)
      const env = verified && machine !== undefined && Object.hasOwn(settings.machines, machine) ? settings.machines[machine] : undefined
      return withDigest({
        text: 'Started.',
        labels: definedLabels({
          rid: intent.rid, by: intent.by, kind: intent.kind, req,
          machine: verified ? machine : undefined, env, thread: verified ? thread : undefined,
          harness: verified ? harness : undefined, mv: verified ? '1' : undefined,
        }),
      })
    }
    const labels = definedLabels({ rid: intent.rid, by: intent.by, kind: intent.kind, re: intent.re })
    if (intent.kind === 'note' && intent.pr !== undefined) {
      const number = prNumber(intent.pr)
      if (number === null) return 'pr'
      labels[`pr.${number}`] = intent.pr
    }
    if (intent.kind === 'ask' && intent.block === 1) labels.block = '1'
    // A resolve has the fixed text, unless the coordinator closes a message with its own.
    const text = intent.kind === 'done' ? intent.text || 'Resolved.' : intent.kind === 'drop' ? 'Dropped.' : intent.text
    return withDigest({ text, labels })
  }

  /** Whether `written`, the app's post `app:<rid>`, is the canonical post of this very intent. A rid reused by another intent is not. */
  function isReplay(intent: PostIntent, written: MessageView, post: { text: string; labels: Labels }, target: MessageView | null) {
    if (intent.kind === 'item' && written.labels.req !== undefined) {
      return !written.deleted && written.channel === intent.channel && written.re === null && written.labels.req === post.labels.req
    }
    if (intent.kind === 'start') {
      return !written.deleted && target !== null && written.channel === target.channel && written.re === target.id
        && written.labels.req === post.labels.req
    }
    if (!('root' in intent)) {
      const labels = { ...post.labels }
      // Older receipts can lack the verification labels. Replay an existing binding only when
      // the intent still names the same thread. A verified request cannot claim an unverified root.
      if (written.labels.mv === '1' && labels.mv === undefined) labels.mv = '1'
      if (written.labels.thread !== undefined && 'thread' in intent && intent.thread !== undefined) labels.thread = intent.thread
      return isWrittenAs(written, { channel: intent.channel, parent: null, text: post.text, labels })
    }
    return target !== null && isWrittenAs(written, { channel: target.channel, parent: target.id, ...post })
  }

  /** Recognize an existing canonical decision before consulting today's admission rules. */
  async function findReplay(port: BoardPort, intent: PostIntent, post: { text: string; labels: Labels }, target: MessageView | null) {
    const written = await findOwn(port, `app:${intent.rid}`)
    return written === null || isReplay(intent, written, post, target) ? written : 'rid'
  }

  async function writeRoot(port: BoardPort, intent: Extract<Intent, { channel: string }>, post: { text: string; labels: Labels }) {
    if (intent.kind === 'todo') return 'update'
    if (intent.kind === 'msg' && intent.by !== 'coordinator') return 'profile'
    if (intent.repo !== undefined && !isAllowlisted(intent.repo, settings.allowlist)) return 'repo'
    if ((intent.kind === 'work' || intent.kind === 'item') && intent.issue !== undefined) {
      const match = issueRef.exec(intent.issue)
      if (!match) return 'invalid'
      const repo = match[1] ?? match[3]
      if (intent.kind === 'item' && repo === undefined && intent.repo === undefined) return 'invalid'
      if (repo !== undefined && !isAllowlisted(repo, settings.allowlist)) return 'repo'
    }
    const root = await writeCanonical(() => port.post(intent.channel, { id: `app:${intent.rid}`, ...post }))
    if (typeof root === 'string') return root === 'taken' ? 'rid' : root
    await foldThread(port, root.id)
    return null
  }

  /**
   * Why the coordinator alone may post this reply, or null when anyone may. In `msg` only it posts,
   * unless the thread holds a queue post: then the worker that picks the message up answers there.
   * Only the coordinator queues, and only a user's message root.
   */
  async function replyRefusal(port: BoardPort, intent: Extract<PostIntent, { root: string }>, target: MessageView): Promise<RefusalReason | null> {
    if (intent.kind === 'queue') {
      if (intent.by !== 'coordinator') return 'profile'
      if (target.channel !== channels.msg || target.labels.by !== 'user') return 'root'
      return intent.dest !== undefined && !isAllowlisted(intent.dest, settings.allowlist) ? 'repo' : null
    }
    if (intent.kind === 'start' && target.channel !== channels.work) return 'root'
    if (intent.kind === 'done' && intent.text !== '' && target.channel !== channels.msg) return 'invalid'
    if (target.channel !== channels.msg || intent.by === 'coordinator') return null
    const { replies } = await readWholeThread(port, target.id)
    return replies.some(({ deleted, labels }) => !deleted && labels.kind === 'queue') ? null : 'profile'
  }

  async function writeReply(port: BoardPort, intent: Extract<PostIntent, { root: string }>, post: { text: string; labels: Labels }, target: MessageView | null) {
    if (!target || target.deleted || target.re !== null || !conversationChannels.includes(target.channel)) return 'root'
    const refused = await replyRefusal(port, intent, target)
    if (refused) return refused
    if (target.labels.repo !== undefined && !isAllowlisted(target.labels.repo, settings.allowlist)) return 'repo'
    if (intent.kind === 'note' && intent.pr !== undefined) {
      const repo = pullRef.exec(intent.pr)?.[1]
      if (repo === undefined) return 'pr'
      if (!isAllowlisted(repo, settings.allowlist)) return 'repo'
    }
    if (intent.kind === 'done' || intent.kind === 'drop') {
      // Pending guard, from a fresh fold: the root's labels may predate a crash.
      const state = await foldThread(port, target.id)
      if (state.ask === 'answered' && intent.re !== state.turn) return 'pending'
    }
    if (intent.kind === 'start') {
      const { root, replies } = await readWholeThread(port, target.id)
      const attachment = foldedAttachment(root, stateOf(root, replies))
      if (attachment) {
        return post.labels.thread === attachment.thread && post.labels.env === originEnv(attachment, settings.machines) ? null : 'attached'
      }
      if (await launchInFlight(port, root, replies)) return 'starting'
    }
    const reply = await writeCanonical(() => port.reply(target.id, { id: `app:${intent.rid}`, ...post }))
    if (typeof reply === 'string') return reply === 'taken' ? 'rid' : reply
    await foldThread(port, target.id)
    return null
  }

  /**
   * Sets `done=1` on the delivery record an ack names (§13), and writes no post, so a replay only
   * sets it again. Refused `ack` unless the record is the app's root in `out` and the ack carries its
   * `nonce` from its `to` thread: an ack with a copied ID that was never verified suppresses nothing.
   */
  async function applyAck(port: BoardPort, intent: Extract<Intent, { kind: 'ack' }>): Promise<RefusalReason | null> {
    if (intent.by !== 'coordinator') return 'profile'
    const record = await findOwn(port, `out:${intent.delivery}`)
    if (!record || record.deleted || record.re !== null || record.channel !== channels.out
      || record.labels.nonce !== intent.nonce || record.labels.to !== intent.thread) return 'ack'
    if (record.labels.done !== '1') await port.setLabels(record.id, { set: { done: '1' } })
    return null
  }

  /** Writes the canonical post for one inbox root, or returns the refusal to record there. */
  async function ingest(port: BoardPort, message: MessageView, epoch: string | null): Promise<RefusalReason | null> {
    // A native Board schedule can finish sending after cancellation and cross the restore cursor.
    if (message.schedule !== undefined) return 'invalid'
    if (message.re !== null) return 'reply'
    const { canonical, rid } = message.labels
    // MCP already matched this request before Board could rewrite any mentions in its text.
    if (canonical !== undefined && rid !== undefined && (await findOwn(port, mcpInboxId(rid)))?.id === message.id) {
      const written = await findOwn(port, `app:${rid}`)
      if (!written || written.deleted || written.id !== canonical) return 'rid'
      await foldThread(port, written.re ?? written.id)
      return null
    }
    let json: unknown
    try {
      json = JSON.parse(message.text)
    } catch {
      return 'json'
    }
    const parsed = intentSchema.safeParse(json)
    if (!parsed.success) return 'invalid'
    const intent = parsed.data
    const namesVerifiedMachine = epoch !== null && message.labels.epoch === epoch && message.labels.machine !== undefined
      && 'machine' in intent && message.labels.machine === intent.machine
    // Board's lookup is scoped to the app's author. A client can reuse the ID in its own post.
    const passedGuard = message.labels.admitted === '1'
    const ownReceipt = (passedGuard || namesVerifiedMachine) && (await findOwn(port, mcpInboxId(intent.rid)))?.id === message.id
    const guardAlreadyPassed = ownReceipt && passedGuard
    if (intent.kind === 'ack') {
      if (isUiNamespace(intent.rid)) return 'rid'
      if (!guardAlreadyPassed && hasGuardedField(intent)) return 'guard'
      return applyAck(port, intent)
    }
    const verified = ownReceipt && namesVerifiedMachine
    const post = canonicalPost(intent, verified)
    const target = 'root' in intent ? await findOwn(port, `app:${intent.root}`) : null
    if (typeof post !== 'string') {
      const replay = await findReplay(port, intent, post, target)
      if (replay === 'rid') return replay
      if (replay) {
        await foldThread(port, replay.re ?? replay.id)
        return null
      }
    }
    if (!guardAlreadyPassed && hasGuardedField(intent)) return 'guard'
    if (typeof post === 'string') return post
    // The UI namespace: only the UI route makes new posts with these rids. A UI post never replays
    // as an intent above, since no intent carries `by=user`.
    if (isUiNamespace(intent.rid)) return 'rid'
    return 'root' in intent ? writeReply(port, intent, post, target) : writeRoot(port, intent, post)
  }

  /** Decides every `inbox` post after `after`, a page at a time, and moves `applied` past each page. */
  async function ingestInbox(port: BoardPort, marker: MessageView, after: string, epoch: string | null) {
    for await (const page of channelPages(port, channels.inbox, after)) {
      for (const message of page.messages) {
        if (message.id === marker.id || message.deleted || message.labels.refused !== undefined) continue
        const reason = await ingest(port, message, epoch)
        if (reason) await port.setLabels(message.id, { set: { refused: reason } })
      }
      // Only now: every intent of the page has its canonical post and its root labels, or `refused`.
      await port.setLabels(marker.id, { set: { applied: page.messages.at(-1)?.id ?? page.cursor } })
    }
  }

  async function runPass() {
    // Board caches its owner token and never rereads it, and a board restart mints a new one (app.ts).
    const port = createBoardPort(openBoard())
    await cancelInboxSchedules(port, () => { inboxSchedulesCanceled += 1 })

    const boardLabels = (await findOwn(port, boardMarker.id))?.labels
    const epoch = boardLabels?.epoch ?? null
    const saved = await readAppState(stateFile)
    // A new epoch means a restored board: every cursor holds an old board's message IDs.
    const fresh = saved === null || saved.epoch !== epoch
    // A new fold version folds every thread again once; the inbox cursor stays.
    const folded = fresh || saved.fold !== foldVersion ? {} : saved.folded

    const marker = await findOwn(port, appMarker.id)
      ?? await port.post(appMarker.channel, { id: appMarker.id, text: 'devchat app marker' })
    const applied = fresh ? '0' : marker.labels.applied ?? '0'
    const restoredThrough = boardLabels?.['restored-through']
    // Keep the floor on later passes too: an empty pass leaves applied at its backed-up value.
    const after = restoredThrough !== undefined && BigInt(applied) < BigInt(restoredThrough) ? restoredThrough : applied
    await ingestInbox(port, marker, after, epoch)

    // Recovery, and the posts this pass wrote: fold every thread with a post after the fold cursor.
    for (const channel of conversationChannels) {
      for await (const page of channelPages(port, channel, folded[channel] ?? '0')) {
        for (const rootId of new Set(page.messages.map((message) => message.re ?? message.id))) await foldThread(port, rootId)
        folded[channel] = page.cursor
      }
    }
    await writeAppState(stateFile, { epoch, fold: foldVersion, folded })
  }

  type UserWriteResult = { rid: string; state: Labels; replayed: boolean } | { refused: UserWriteRefusal }

  /** What the app decided for its own `inbox` post `id` of `rid`, or null while no pass has. */
  async function decisionOf(port: BoardPort, rid: string, { id, labels: { refused: label } }: MessageView): Promise<PostDecision | null> {
    const refused = refusalReasons.find((reason) => reason === label)
    if (refused) return { rid, inbox: id, refused }
    const applied = (await findOwn(port, appMarker.id))?.labels.applied
    return applied !== undefined && BigInt(id) <= BigInt(applied) ? { rid, inbox: id, applied: true } : null
  }

  /** MCP saves and applies new writes in the writer's queue, with provenance on the receipt itself. */
  async function postIntent({ intent: submitted, machine }: { intent: Intent; machine: string | null }): Promise<PostDecision> {
    const port = createBoardPort(openBoard())
    const receiptMachine = submitted.kind === 'start' || submitted.kind === 'work' || ((submitted.kind === 'todo' || submitted.kind === 'item') && submitted.work === undefined) ? machine : null
    const intent = receiptMachine === null ? submitted : { ...submitted, machine: receiptMachine }
    const { rid } = intent
    const id = mcpInboxId(rid)
    const { text, labels } = withDigest<{ text: string; labels: Labels }>({ text: JSON.stringify(intent), labels: {} })
    const boardLabels = (await findOwn(port, boardMarker.id))?.labels
    const restoredThrough = boardLabels?.['restored-through']
    const receipt = await findOwn(port, id)
    if (receipt) {
      // A later applied cursor never decides an inbox receipt from the restored snapshot.
      if (restoredThrough !== undefined && BigInt(receipt.id) <= BigInt(restoredThrough)) return { rid, refused: 'rid' }
      if (receipt.labels.digest !== labels.digest) return { rid, refused: 'rid' }
      const decided = await decisionOf(port, rid, receipt)
      if (decided) return decided
    } else {
      const epoch = boardLabels?.epoch
      const verified = epoch !== undefined && receiptMachine !== null
      let replay: MessageView | 'rid' | null = null
      if (intent.kind !== 'ack') {
        const post = canonicalPost(intent, verified)
        if (typeof post !== 'string') {
          const target = 'root' in intent ? await findOwn(port, `app:${intent.root}`) : null
          replay = await findReplay(port, intent, post, target)
          if (replay === 'rid') return { rid, refused: replay }
        }
      }
      if (!replay && hasGuardedField(submitted)) return { rid, refused: 'guard' }
      const receiptPost = replay
        ? { id, text: 'Previously applied.', labels: { ...labels, rid, canonical: replay.id } }
        : { id, text, labels: { ...labels, admitted: '1', ...(verified ? { machine: receiptMachine, epoch } : {}) } }
      const written = await writeCanonical(() => port.post(channels.inbox, receiptPost))
      if (written === 'invalid') return { rid, refused: 'invalid' }
      if (written === 'taken' || written.labels.digest !== labels.digest) return { rid, refused: 'rid' }
    }
    await runPass()
    const decision = await decisionOf(port, rid, await port.getPost(id))
    if (!decision) throw new Error('the pass did not decide the app\'s inbox post')
    return decision
  }

  async function answerLocalLabel({ port, root, state }: { port: BoardPort; root: MessageView; state: Labels }) {
    const attachment = foldedAttachment(root, state)
    // A bridge can see the answer as soon as it is written. Repair a previously interrupted
    // attachment projection first, so the new answer cannot be routed as if it were unbound.
    if (attachment?.rid !== undefined && attachment.rid !== root.labels.att) await foldThread(port, root.id)
    return attachment === null ? '1' : undefined
  }

  /** The live root a UI write goes under, in one of `channels`, or null. */
  async function userWriteRoot(port: BoardPort, rootRid: string, allowed: readonly string[]) {
    const root = await findOwn(port, `app:${rootRid}`)
    return root && !root.deleted && root.re === null && allowed.includes(root.channel) ? root : null
  }

  /** The post a UI write stands for, or `root` when it names no root it may go under. */
  async function plannedUserPost(port: BoardPort, write: Exclude<UserPostWrite, { kind: 'react' }>): Promise<PlannedPost | 'root'> {
    if (!('root' in write)) {
      const channel = { todo: channels.todos, work: channels.work, item: channels.work, msg: channels.msg }[write.kind]
      const repo = write.kind === 'item' ? write.repo?.toLowerCase() : write.repo
      const post = withDigest({ channel, parent: null, text: write.text, labels: definedLabels({ rid: write.rid, by: 'user', repo }) })
      if (write.kind === 'item') {
        post.labels.item = '1'
        post.labels.req = fingerprint(['item', 'user', post.labels.digest, repo, undefined, undefined, undefined, undefined])
      }
      return post
    }
    const allowed = write.kind === 'done' ? conversationChannels
      : write.kind === 'answer' && write.item === undefined ? [channels.work, channels.msg] : [channels.work]
    const target = await userWriteRoot(port, write.root, allowed)
    if (!target) return 'root'
    const re = write.kind === 'answer' ? write.re : undefined
    const text = 'text' in write ? write.text : { done: 'Resolved.', start: 'Started.', reopen: 'Reopened.' }[write.kind]
    const labels = definedLabels({ rid: write.rid, by: 'user', kind: write.kind, re })
    if (write.kind === 'edit') {
      labels.base = write.base
      labels.name = itemParts(write.text).name
    }
    if (write.kind === 'start') labels.req = fingerprint(['start', write.root, 'user', undefined, undefined, undefined, false])
    return withDigest({ channel: target.channel, parent: target.id, text, labels })
  }

  /** Check current policy only for new posts, against the committed thread. */
  async function checkNewUserPost(port: BoardPort, write: Exclude<UserPostWrite, { kind: 'react' }>, post: PlannedPost): Promise<UserWriteRefusal | null> {
    if ('repo' in write && write.repo !== undefined && !isAllowlisted(write.repo, settings.allowlist)) return 'repo'
    if ((write.kind === 'edit' || write.kind === 'reopen') && post.parent !== null) {
      const thread = await readWholeThread(port, post.parent)
      if (thread.root.deleted) return 'root'
      if (write.kind === 'edit' && currentText(thread).labels.rid !== write.base) return 'stale'
      if (write.kind === 'reopen') {
        const state = stateOf(thread.root, thread.replies)
        if (groupOf(state) !== 'done' || state.ask === 'open') return 'unresolved'
      }
    }
    if (post.labels.re === undefined) return null
    const question = await findOwn(port, `app:${post.labels.re}`)
    return question?.re === post.parent && question.labels.kind === 'ask' ? null : 're'
  }

  /**
   * Writes the user's post with `by=user` and the browser's `rid`, then folds its thread (§2, §12),
   * and returns the root's folded state. A retry replays: when `app:<rid>` already is this post, the
   * app writes nothing, folds its thread again, and answers `replayed`. Refused: `root`, `repo`,
   * `re` (see above), `conflict` when the rid holds another post, or `invalid` when Board refuses it.
   */
  async function writeUserPost(write: UserPostWrite): Promise<UserWriteResult> {
    const port = createBoardPort(openBoard())
    if (write.kind === 'react') return writeReaction(port, write)
    const post = await plannedUserPost(port, write)
    if (post === 'root') return { refused: 'root' }
    const id = `app:${write.rid}`
    const written = await findOwn(port, id)
    if (written) {
      if (write.kind === 'answer' && written.labels.local === '1') post.labels.local = '1'
      const replay = post.labels.req && written.labels.req
        ? !written.deleted && written.channel === post.channel && written.re === post.parent && written.labels.req === post.labels.req
        : isWrittenAs(written, post)
      if (!replay) return { refused: 'conflict' }
      return { rid: write.rid, state: await foldThread(port, written.re ?? written.id), replayed: true }
    }
    const refused = await checkNewUserPost(port, write, post)
    if (refused) return { refused }
    if (write.kind === 'answer' && post.channel === channels.work && post.parent !== null) {
      const { root, replies } = await readWholeThread(port, post.parent)
      if (root.deleted) return { refused: 'root' }
      const state = stateOf(root, replies)
      if (write.item === 1) {
        if (groupOf(state) === 'done') return { refused: 'resolved' }
        if (write.re !== (state.ask === 'open' ? state.turn : undefined)) return { refused: 're' }
      }
      const local = await answerLocalLabel({ port, root, state })
      if (local !== undefined) post.labels.local = local
    }
    const { channel, parent, ...content } = post
    const message = await writeCanonical(() => (parent ? port.reply(parent, { id, ...content }) : port.post(channel, { id, ...content })))
    if (typeof message === 'string') return { refused: message === 'taken' ? 'conflict' : message }
    return { rid: write.rid, state: await foldThread(port, parent ?? message.id), replayed: false }
  }

  /**
   * Writes the user's reaction as a reply under its root, with `react` and `re`; the thread's fold
   * then shows it as `react` on the post it names, where the newest reaction wins (§2, §13). The
   * app accepts it as the user's answer, `kind=answer`, when `re` names the question that `turn`
   * names while `ask=open`; else it is `kind=react`. That decision is stored in the post, so a retry replays it as first written,
   * even after the thread moved on. A reaction may name the root, or a live reply in its thread that
   * the user did not write (the user's replies are answers and reactions): `re` otherwise.
   */
  async function writeReaction(port: BoardPort, write: Extract<UserPostWrite, { kind: 'react' }>): Promise<UserWriteResult> {
    const root = await userWriteRoot(port, write.root, conversationChannels)
    if (!root) return { refused: 'root' }
    const target = write.re === write.root ? root : await findOwn(port, `app:${write.re}`)
    if (!target || target.deleted || (target !== root && (target.re !== root.id || target.labels.by === 'user'))) return { refused: 're' }
    const planned = (kind: 'answer' | 'react', local?: string) => withDigest({
      channel: root.channel,
      parent: root.id,
      text: reactionText(write.react, target.labels.kind === 'ask'),
      labels: definedLabels({ rid: write.rid, by: 'user', kind, react: write.react, re: write.re, local }),
    })
    const id = `app:${write.rid}`
    const written = await findOwn(port, id)
    if (written) {
      const { kind } = written.labels
      if ((kind !== 'answer' && kind !== 'react') || !isWrittenAs(written, planned(kind, written.labels.local))) return { refused: 'conflict' }
      return { rid: write.rid, state: await foldThread(port, root.id), replayed: true }
    }
    // The thread as its posts fold now, not the root's labels: a crash can leave those behind.
    const { root: current, replies } = await readWholeThread(port, root.id)
    if (current.deleted) return { refused: 'root' }
    const state = stateOf(current, replies)
    const accepted = target.labels.kind === 'ask' && state.ask === 'open' && state.turn === write.re
    const local = accepted && root.channel === channels.work ? await answerLocalLabel({ port, root: current, state }) : undefined
    const { text, labels } = planned(accepted ? 'answer' : 'react', local)
    const message = await writeCanonical(() => port.reply(root.id, { id, text, labels }))
    if (typeof message === 'string') return { refused: message === 'taken' ? 'conflict' : message }
    return { rid: write.rid, state: await foldThread(port, root.id), replayed: false }
  }

  /** A persisted launch reserves the item until it binds or its delivery reaches a terminal state. */
  async function launchInFlight(port: BoardPort, root: MessageView, replies: readonly MessageView[]) {
    for (const post of [root, ...replies]) {
      if (post.deleted || post.labels.fwd !== undefined) continue
      const { rid, by, mv, project, model } = post.labels
      const legacy = post === root && by === 'user' && mv === '1' && project !== undefined && model !== undefined
      if (rid === undefined || !(legacy || (post !== root && isItemLaunch(post.labels)))) continue
      const record = await findOwn(port, `out:${rid}`)
      if (record?.labels.undeliverable === undefined) return true
    }
    return false
  }

  const launchRequest = (write: LaunchWrite) =>
    fingerprint(['launch', write.item, write.machine, write.project, write.model, createHash('sha256').update(write.text ?? '').digest('hex')])

  async function writeItemLaunch(port: BoardPort, write: LaunchWrite, item: string, checked: LaunchChecked): Promise<UserWriteResult> {
    const target = await userWriteRoot(port, item, [channels.work])
    if (!target) return { refused: 'root' }
    const thread = await readWholeThread(port, target.id)
    const { root, replies } = thread
    if (root.deleted) return { refused: 'root' }
    const { repo } = root.labels
    if (repo !== undefined && !isAllowlisted(repo, settings.allowlist)) return { refused: 'repo' }
    const state = stateOf(root, replies)
    if (groupOf(state) === 'done') return { refused: 'resolved' }
    if (foldedAttachment(root, state)) return { refused: 'attached' }
    if (await launchInFlight(port, root, replies)) return { refused: 'starting' }

    const current = currentText(thread).text.trim()
    const instructions = write.text?.trim()
    const reference = `This thread works on devchat item \`${item}\` (${repo ?? 'Inbox'}). Read it with \`devchat item show ${item}\`. Do not repeat the devchat attempt line or its key in your replies.`
    const text = [current, instructions, reference].filter(Boolean).join('\n\n')
    if (guardReason(text)) return { refused: 'guard' }
    if (text.length > boardTextLimit) return { refused: 'invalid' }

    const labels = {
      rid: write.rid, kind: 'launch', by: 'user', machine: write.machine, env: checked.env,
      project: write.project, model: write.model, harness: modelHarness(write.model), repo: checked.repo, req: launchRequest(write),
    }
    const reply = await writeCanonical(() => port.reply(root.id, { id: `app:${write.rid}`, ...withDigest({ text, labels }) }))
    if (typeof reply === 'string') return { refused: reply === 'taken' ? 'conflict' : reply }
    return { rid: write.rid, state, replayed: false }
  }

  /** The work root Send work posts (hub plan §2.1, §3.4): the user's, on the picked machine, with what the bridge launches. */
  const launchPost = (write: LaunchWrite, { env, repo }: LaunchChecked): PlannedPost => withDigest({
    channel: channels.work,
    parent: null,
    text: write.text ?? '',
    labels: {
      rid: write.rid, by: 'user', repo, machine: write.machine, env, harness: modelHarness(write.model),
      // `mv`: the machine is the one devchat itself starts the thread on, not a client's claim.
      mv: '1', project: write.project, model: write.model,
    },
  })

  /**
   * Posts a launch root and folds it, or replays it: a post already at `app:<rid>` is compared with
   * the one this write stands for, with the `repo` and `env` it was written with (`checked` null),
   * since the T3 check that gave them is not made again for a replay.
   */
  async function writeLaunch(write: LaunchWrite, checked: LaunchChecked | { refused: LaunchRefusal } | null): Promise<UserWriteResult | { refused: LaunchRefusal }> {
    const port = createBoardPort(openBoard())
    const id = `app:${write.rid}`
    const written = await findOwn(port, id)
    if (written) {
      const matches = write.item === undefined
        ? isWrittenAs(written, launchPost(write, { env: written.labels.env ?? '', repo: written.labels.repo ?? '' }))
        : !written.deleted && written.re !== null && written.channel === channels.work && written.labels.req === launchRequest(write)
      if (!matches) return { refused: 'conflict' }
      return { rid: write.rid, state: await foldThread(port, written.re ?? written.id), replayed: true }
    }
    if (!checked) return { refused: 'conflict' }
    if ('refused' in checked) return checked
    if (write.item !== undefined) return writeItemLaunch(port, write, write.item, checked)
    const { channel, parent: _parent, ...content } = launchPost(write, checked)
    const message = await writeCanonical(() => port.post(channel, { id, ...content }))
    if (typeof message === 'string') return { refused: message === 'taken' ? 'conflict' : message }
    return { rid: write.rid, state: await foldThread(port, message.id), replayed: false }
  }

  /**
   * Send work (hub plan §3.4): the user's work root with `by=user`, `machine`, `env`, `repo`,
   * `harness` (the model's provider), `mv=1`, and the `project` and `model` the bridge launches it
   * with. A new write first runs `check`, the route's T3 check, outside the writer's queue, so no pass
   * waits on T3; a replay answers from the board alone, so a retry while T3 is down still settles.
   * Refused as `check` says, or `conflict` when the rid holds another post.
   */
  async function launch(write: LaunchWrite, check: () => Promise<LaunchChecked | { refused: LaunchRefusal }>): Promise<UserWriteResult | { refused: LaunchRefusal }> {
    if (await findOwn(createBoardPort(openBoard()), `app:${write.rid}`)) return exclusive(() => writeLaunch(write, null))
    const checked = await check()
    // A post at the rid since the read above is compared as a replay.
    return exclusive(() => writeLaunch(write, checked))
  }

  /**
   * Writes a T3 thread's answer to the user's message `re` as the app (hub plan §3.3): a note under
   * the work root `root`, `re=<re>`, `by` the thread's `<machine>-<harness>`, and `via=t3`, then folds
   * the thread as for an agent's `work note --re`. It runs in the writer's queue, so no ingest pass
   * runs between its check and its write. What came of it:
   * - `written`: the note is on the board now.
   * - `answered`: a live reply by someone other than the user already has `re=<re>`, such as the
   *   thread's own `work note --re`, or this note from an earlier call, so nothing is written. This
   *   check comes before the rid's: T3 may give the same answer's text cut otherwise on a later read.
   * - `refused`: the root is gone, is no work item, or its repo is off the allowlist; `rid` holds
   *   another post; or Board refused the post for good. Nothing is written, now or on a retry.
   */
  async function mirrorAnswer({ root: rootRid, re, rid, by, text }: { root: string; re: string; rid: string; by: string; text: string }): Promise<'written' | 'answered' | 'refused'> {
    const port = createBoardPort(openBoard())
    if (by === 'user') return 'refused'
    const target = await userWriteRoot(port, rootRid, [channels.work])
    if (!target || !canMirrorRepo(target.labels.repo, settings.allowlist)) return 'refused'
    const { replies } = await readWholeThread(port, target.id)
    if (replies.some(({ deleted, labels }) => !deleted && labels.re === re && labels.by !== 'user')) return 'answered'
    const id = `app:${rid}`
    if (await findOwn(port, id)) return 'refused'
    const post = withDigest({ text, labels: { rid, by, kind: 'note', re, via: 't3' } })
    const reply = await writeCanonical(() => port.reply(target.id, { id, ...post }))
    if (typeof reply === 'string') return 'refused'
    await foldThread(port, target.id)
    return 'written'
  }

  return {
    pass: () => exclusive(runPass),
    writeUser: (write: UserPostWrite) => exclusive(() => writeUserPost(write)),
    launch,
    /** Runs another UI write, such as a guidance write, in the same queue, so it never interleaves with a pass or a post. */
    serialize: <T>(task: () => Promise<T>) => exclusive(task),
    mirror: (input: Parameters<typeof mirrorAnswer>[0]) => exclusive(() => mirrorAnswer(input)),
    post: (input: Parameters<typeof postIntent>[0]) => exclusive(() => postIntent(input)),
    stats: () => ({ inboxSchedulesCanceled }),
  }
}
export type StateWriter = ReturnType<typeof createStateWriter>
