import { board, type Board, type MessageView } from '@vercel/board'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import type { Settings } from '../host/settings.ts'
import { deliveryText } from '../shared/delivery.ts'
import { boardTextLimit, channels } from '../shared/layout.ts'
import { createBoardPort, type BoardPort } from './board-port.ts'
import { brief, summaryState, type BriefItem } from './brief.ts'
import type { T3Port } from './t3-port.ts'
import { localDate } from './bridge.ts'
import { findOwn, isAllowlisted, withTurn } from './writer.ts'

/** The day's coordinator thread, once T3 started it. Kept apart from the bridge's state, which a new `epoch` resets. */
const stateSchema = z.object({ date: z.string(), threadId: z.string() })
type CoordinatorState = z.infer<typeof stateSchema>

async function readState(file: string): Promise<CoordinatorState | null> {
  try {
    return stateSchema.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeState(file: string, state: CoordinatorState) {
  await writeFile(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
}

const day = 24 * 60 * 60 * 1000
/** The state lists open work with no post for this long as quiet (§13). */
const quietAfter = 3 * day
/** The summary lists deliveries with no ack from this many days back, by the record's `date`. */
const noAckDays = 7
/** The channels whose items can wait on the user; the same ones Needs you reads. */
const waitingChannels = [channels.todos, channels.work, channels.msg] as const

type Thread = { message: MessageView; last: MessageView | null }

/** Every live thread of a channel, or of a label query on it, a page at a time. */
async function allThreads(port: BoardPort, query: { channel: string; label?: string[] }) {
  const threads: Thread[] = []
  for (let before: string | undefined; ;) {
    const page = await port.threads({ ...query, limit: 500, ...(before ? { before } : {}) })
    threads.push(...page.threads.filter(({ message }) => !message.deleted))
    if (!page.older) return threads
    before = page.older
  }
}

type CoordinatorOptions = {
  t3: T3Port
  /** A file in the app's state directory. */
  stateFile: string
  settings: Pick<Settings, 'allowlist' | 'machines'> & { coordinator: Pick<NonNullable<Settings['coordinator']>, 'projectId' | 'model'> }
  openBoard?: () => Board
  now?: () => Date
}

/**
 * The daily coordinator thread (§13, bridge step 2): the bridge's `coordinatorThread`. The first
 * call for a date starts the thread in the coordinator's project, with the brief as its first
 * message, and saves its ID before it returns, so a crash after the launch and before the delivery
 * record is written finds the same thread. A launch whose answer was lost is retried with the same
 * `clientRequestId`, which T3 dedupes within one token session (P4 Q4).
 */
export function createCoordinator({ t3, stateFile, settings, openBoard = () => board(), now = () => new Date() }: CoordinatorOptions) {
  const { allowlist, machines, coordinator: { projectId, model } } = settings

  /** An item's labels as the brief may show them, or null when any repo it names is off the allowlist. */
  function item({ message, last }: Thread, state: BriefItem['state']): BriefItem | null {
    const { rid, repo, dest, machine } = message.labels
    if (rid === undefined) return null
    if ([repo, dest].some((named) => named !== undefined && !isAllowlisted(named, allowlist))) return null
    const lastPost = Date.parse((last ?? message).createdAt)
    return {
      rid,
      channel: message.channel,
      ...(repo ? { repo } : {}),
      ...(dest ? { dest } : {}),
      // A machine label is an agent's text: only a name the host's map holds is shown.
      ...(machine !== undefined && Object.hasOwn(machines, machine) ? { machine } : {}),
      state,
      days: Math.max(0, Math.floor((now().getTime() - lastPost) / day)),
    }
  }

  /**
   * What waits on the user, each with its thread for the summary record only, and the open work
   * quiet for 3 days, from root labels alone.
   */
  async function todaysItems(port: BoardPort) {
    const waiting = new Map<string, { item: BriefItem; thread: Thread }>()
    for (const channel of waitingChannels) {
      for (const label of ['ask=open', 'status=blocked']) {
        for (const thread of await allThreads(port, { channel, label: [label] })) {
          const { ask, status } = thread.message.labels
          // An answer the user gave since moves a blocked item off the user's list, as in Needs you.
          if (ask === 'answered' || waiting.has(thread.message.id)) continue
          const shown = item(thread, status === 'blocked' ? 'blocked' : 'question open')
          if (shown) waiting.set(thread.message.id, { item: shown, thread })
        }
      }
    }
    const quiet: BriefItem[] = []
    for (const thread of await allThreads(port, { channel: channels.work })) {
      const { status } = thread.message.labels
      const open = status === undefined || status === 'open' || status === 'blocked'
      if (!open || now().getTime() - Date.parse((thread.last ?? thread.message).createdAt) < quietAfter) continue
      const shown = item(thread, status === 'blocked' ? 'blocked' : 'open')
      if (shown) quiet.push(shown)
    }
    // The longest wait first, so a capped list keeps the oldest items.
    const byAge = (a: BriefItem, b: BriefItem) => b.days - a.days || a.rid.localeCompare(b.rid)
    return { waiting: [...waiting.values()].sort((a, b) => byAge(a.item, b.item)), quiet: quiet.sort(byAge) }
  }

  /**
   * The records in `out` the bridge wrote on the host's date `cutoff` or later, a page at a time.
   * Board lists a channel's threads newest first, by their last post, and a record gets no replies,
   * so the read stops after the first page that reaches a record dated before `cutoff`.
   */
  async function recordsSince(port: BoardPort, cutoff: string) {
    const records: MessageView[] = []
    for (let before: string | undefined; ;) {
      const page = await port.threads({ channel: channels.out, limit: 500, ...(before ? { before } : {}) })
      const messages = page.threads.map(({ message }) => message)
      records.push(...messages.filter(({ deleted, labels }) => !deleted && labels.date !== undefined && labels.date >= cutoff))
      if (!page.older || messages.some(({ labels }) => labels.date !== undefined && labels.date < cutoff)) return records
      before = page.older
    }
  }

  /**
   * The deliveries of the user's posts that T3 took (`fwd` on the post) and that have no ack, from
   * more than a day ago and the last `noAckDays` days by the record's `date`: a record with no
   * `done` and no `undeliverable`, newest first, by rid. A record off the allowlist, one whose post
   * or root the user deleted, and one whose root the user resolved (`status=done` or `dropped`) are
   * left out.
   */
  async function noAck(port: BoardPort) {
    const found: MessageView[] = []
    for (const record of await recordsSince(port, localDate(new Date(now().getTime() - noAckDays * day)))) {
      const { rid, kind, done, undeliverable, src, root, repo, dest } = record.labels
      if (rid === undefined || kind === 'summary' || done !== undefined || undeliverable !== undefined) continue
      if (now().getTime() - Date.parse(record.createdAt) <= day) continue
      if ([repo, dest].some((named) => named !== undefined && !isAllowlisted(named, allowlist))) continue
      const [post, rootPost] = await Promise.all([findOwn(port, `app:${src}`), findOwn(port, `app:${root}`)])
      if (!post || post.deleted || post.labels.fwd === undefined || !rootPost || rootPost.deleted) continue
      if (rootPost.labels.status === 'done' || rootPost.labels.status === 'dropped') continue
      found.push(record)
    }
    return found.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).map(({ labels }) => labels.rid ?? '')
  }

  return {
    /** The coordinator thread for `date`, started with the brief when the date has none. */
    async thread(date: string) {
      const saved = await readState(stateFile)
      if (saved?.date === date) return saved.threadId
      const { waiting, quiet } = await todaysItems(createBoardPort(openBoard()))
      const { threadId } = await t3.launch({
        title: `devchat coordinator ${date}`,
        projectId,
        model,
        message: brief({ date, allowlist, machines, waiting: waiting.map(({ item }) => item), quiet }),
        clientRequestId: `devchat-coordinator@${date}`,
      })
      await writeState(stateFile, { date, threadId })
      return threadId
    },
    /**
     * The board state the morning summary record for `date` carries, read now: the bridge's
     * `summary.state`. It fits beside the record's first line in Board's text limit.
     */
    async summaryState(date: string) {
      const port = createBoardPort(openBoard())
      const { waiting, quiet } = await todaysItems(port)
      // An item with an open question shows the question's first line, any other its root's.
      const turns = await withTurn(port, waiting.map(({ thread }) => thread))
      const texts = waiting.map(({ item, thread }, n) => {
        const turn = turns[n]?.turn
        return { item, text: thread.message.labels.ask === 'open' && turn ? turn.text : thread.message.text }
      })
      const limit = boardTextLimit - deliveryText(`summary@${date}`, 'summary').length - 1
      return summaryState({ allowlist, waiting: texts, quiet: quiet.length, noAck: await noAck(port), limit })
    },
  }
}

export type Coordinator = ReturnType<typeof createCoordinator>
