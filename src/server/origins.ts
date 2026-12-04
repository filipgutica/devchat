import { board, type Board, type MessageView } from '@vercel/board'
import { attachmentOf } from '../shared/items.ts'
import { channels } from '../shared/layout.ts'
import { createBoardPort } from './board-port.ts'
import { guardReason } from './guard.ts'
import { harnessOf } from './send-work.ts'
import { T3Error, type T3Port } from './t3-port.ts'
import { allThreads, findOwn, foldThread, originEnv, setLabelsUnlessDeleted, type StateWriter } from './writer.ts'

/** The roots that show an origin (hub plan §2.2): todos and work items. */
const originChannels = [channels.todos, channels.work] as const

/** Board's most characters in a label value. */
const labelLimit = 256

/**
 * A T3 thread title as a label value (`labelValue`): control characters as spaces, runs of space as
 * one, no lone surrogate, and at most 256 UTF-16 units, cut between code points. Null when nothing
 * is left, or when the server guard refuses the cleaned title or its cut: the title is text from
 * another machine, and a cut can leave out the part the guard holds.
 */
export function titleLabel(title: string) {
  // Iterating a string yields code points, and a lone surrogate alone: one UTF-16 unit in that range.
  const points = Array.from(title.replace(/\p{Cc}/gu, ' ')).filter((point) => !/^[\uD800-\uDFFF]$/.test(point))
  const cleaned = points.join('').replace(/\s+/gu, ' ').trim()
  let cut = ''
  for (const point of cleaned) {
    if (cut.length + point.length > labelLimit) break
    cut += point
  }
  cut = cut.trimEnd()
  return cut === '' || guardReason(cleaned) !== null || guardReason(cut) !== null ? null : cut
}

/** The title a launch gives its T3 thread when the user's text names none the guard passes. */
export const launchFallbackTitle = 'Work from devchat'
/** The most characters of the user's first line a launch title keeps. */
const launchTitleLimit = 80

/**
 * The title devchat gives a thread it starts for Send work (hub plan §3.4): the user's first line
 * with text, without a leading Markdown mark (`#`, `>`, or a list bullet), cut at 80 characters
 * between code points with an ellipsis, as `titleLabel` cleans and guards it; `launchFallbackTitle`
 * when nothing is left or the guard refuses it. It is devchat's own, never T3's.
 */
export function launchTitle(text: string) {
  const line = text.split('\n').map((one) => one.trim().replace(/^(?:#{1,6}|>|[-*+])(?:\s+|$)/u, '').trim()).find((one) => one !== '') ?? ''
  const points = Array.from(line)
  const cut = points.length > launchTitleLimit ? `${points.slice(0, launchTitleLimit - 1).join('').trimEnd()}…` : line
  return titleLabel(cut) ?? launchFallbackTitle
}

type OriginFillOptions = {
  t3: Pick<T3Port, 'read'>
  openBoard?: () => Board
  /** T3 reads one run makes at most; the rest wait for the next run. */
  readsPerRun?: number
  /** The host's machine map, for a root with `machine` and `thread` but no `env` (`originEnv`). */
  machines?: Readonly<Record<string, string>>
  serialize?: StateWriter['serialize']
}

/**
 * Reads the title and provider for an attached T3 thread. The start event holds both labels,
 * and the writer projects them onto the item. Legacy roots still receive their origin in place.
 * A later run repairs a projection interrupted after the event write without rereading T3.
 */
export function createOriginFill({ t3, openBoard = () => board(), readsPerRun = 20, machines = {}, serialize = (task) => task() }: OriginFillOptions) {
  const skipped = new Set<string>()

  const wanted = (root: MessageView) => {
    const attachment = attachmentOf(root.labels)
    return attachment !== null && attachment.title === undefined && originEnv(attachment, machines) !== undefined && !skipped.has(root.id)
  }

  /** Gives up on a root for this process, with one fixed log line. */
  function skip(root: MessageView, why: string) {
    skipped.add(root.id)
    console.error(`devchat: origin: ${root.labels.rid ?? root.id} gets no title: ${why}`)
  }

  /** Reads one thread and writes the origin on its attaching event (or on its legacy root). */
  async function fill(port: ReturnType<typeof createBoardPort>, root: MessageView, timedOut: Set<string>) {
    const attachment = attachmentOf(root.labels)
    if (!attachment) return true
    const { thread: threadId, rid } = attachment
    const env = originEnv(attachment, machines)
    if (env === undefined || timedOut.has(env)) return true
    const event = rid === undefined ? root : await findOwn(port, `app:${rid}`)
    if (!event || event.deleted || (rid !== undefined && event.re !== root.id)) return true
    if (event.labels.title !== undefined) {
      if (rid !== undefined) await serialize(() => foldThread(port, root.id))
      return true
    }
    let thread
    try {
      thread = (await t3.read({ threadId, environmentId: env, limit: 1 })).thread
    } catch (error) {
      if (!(error instanceof T3Error)) throw error
      if (error.state) return false
      if (error.reason === 'timeout') timedOut.add(env)
      if (error.reason === 'thread-missing') skip(root, 'T3 has no such thread on its machine')
      return true
    }
    if (!thread) {
      skip(root, 'T3 named no title for its thread')
      return true
    }
    const title = titleLabel(thread.title)
    if (title === null) {
      // No harness either: a legacy root replay compares its harness until it has a title.
      skip(root, 'its T3 title is empty or held by the guard')
      return true
    }
    const harness = harnessOf(thread.providerInstanceId)
    await serialize(async () => {
      await setLabelsUnlessDeleted(port, event.id, { set: { title, ...(event.labels.harness === harness ? {} : { harness }) } })
      if (rid !== undefined) await foldThread(port, root.id)
    })
    return true
  }

  /** The run in which this process last read each root that still wants a title. */
  const lastTried = new Map<string, number>()
  let runs = 0

  /** One run: at most `readsPerRun` roots, those tried least recently first, then in Board's order. */
  async function run() {
    const port = createBoardPort(openBoard())
    runs += 1
    const roots: MessageView[] = []
    for (const channel of originChannels) {
      for (const { message: root } of await allThreads(port, { channel, label: ['thread'] })) if (wanted(root)) roots.push(root)
      if (channel === channels.work) {
        for (const { message: root } of await allThreads(port, { channel, label: ['att'] })) if (root.labels.thread === undefined && wanted(root)) roots.push(root)
      }
    }
    // A stable sort: roots never tried (0) keep Board's order ahead of the ones tried before.
    const current = new Set(roots.map(({ id }) => id))
    for (const id of lastTried.keys()) if (!current.has(id)) lastTried.delete(id)
    roots.sort((a, b) => (lastTried.get(a.id) ?? 0) - (lastTried.get(b.id) ?? 0))
    const timedOut = new Set<string>()
    let reads = 0
    for (const root of roots) {
      if (reads >= readsPerRun) return
      const attachment = attachmentOf(root.labels)
      if (!attachment || timedOut.has(originEnv(attachment, machines) ?? '')) continue
      reads += 1
      lastTried.set(root.id, runs)
      if (!await fill(port, root, timedOut)) return
    }
  }

  return { run }
}
