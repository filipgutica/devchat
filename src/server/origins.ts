import { board, type Board, type MessageView } from '@vercel/board'
import { machineKey } from '../host/settings.ts'
import { channels } from '../shared/layout.ts'
import { createBoardPort } from './board-port.ts'
import { guardReason } from './guard.ts'
import { harnessOf } from './send-work.ts'
import { T3Error, type T3Port } from './t3-port.ts'
import { allThreads, setLabelsUnlessDeleted } from './writer.ts'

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
}

/**
 * The origin fill (hub plan §2.1, §2.3): a todo or work root that names a T3 thread on a machine of
 * the host's map, `env` (or one `originEnv` derives from its `machine`) and `thread`, gets the thread's `title` from T3, and the `harness` of the
 * provider T3 runs it on, which wins over the harness the client claimed. A client never sends a
 * title: the app writes both labels, once per root, with one read in the root's `env`. A root with a
 * `title` is done, so a later run reads nothing for it; old roots get theirs on the run after the
 * release, with no fold (`foldVersion` stays: the fold neither writes nor reads `title`).
 *
 * It runs after the bridge, in the loop's slot after the writer's pass, so it never writes the board
 * beside the writer. A thread T3 says is gone, or whose read names no usable title, is skipped for
 * the life of the process, with neither label written; a failure that says nothing of the thread,
 * such as a timeout, is read again on a later run. Each run reads the roots it tried least recently
 * first, so roots that keep failing cannot spend every run's reads, and a read that times out skips
 * the other roots in its `env` for the rest of the run, so a machine that is off costs one timeout
 * and not one per root while the writer waits. A failure of the connection itself ends the run. Logs name the root's rid, never the title.
 */
export function createOriginFill({ t3, openBoard = () => board(), readsPerRun = 20, machines = {} }: OriginFillOptions) {
  /** Board IDs of roots this process gave up on: the thread is gone, or T3 names no title. */
  const skipped = new Set<string>()

  const envOf = (root: MessageView) => originEnv(root.labels, machines)
  const wanted = (root: MessageView) => root.labels.title === undefined && root.labels.thread !== undefined
    && envOf(root) !== undefined && !skipped.has(root.id)

  /** Gives up on a root for this process, with one fixed log line. */
  function skip(root: MessageView, why: string) {
    skipped.add(root.id)
    console.error(`devchat: origin: ${root.labels.rid ?? root.id} gets no title: ${why}`)
  }

  /**
   * Reads one root's thread in its `env` and writes its title and harness; false when the run must
   * end. `timedOut` collects the envs whose read ran out of time in this run.
   */
  async function fill(port: ReturnType<typeof createBoardPort>, root: MessageView, timedOut: Set<string>) {
    const { thread: threadId } = root.labels
    const env = envOf(root)
    if (threadId === undefined || env === undefined) return true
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
      // No harness either: the writer ignores a root's harness on a replay only once it has a title.
      skip(root, 'its T3 title is empty or held by the guard')
      return true
    }
    const harness = harnessOf(thread.providerInstanceId)
    await setLabelsUnlessDeleted(port, root.id, { set: { title, ...(root.labels.harness === harness ? {} : { harness }) } })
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
    }
    // A stable sort: roots never tried (0) keep Board's order ahead of the ones tried before.
    const current = new Set(roots.map(({ id }) => id))
    for (const id of lastTried.keys()) if (!current.has(id)) lastTried.delete(id)
    roots.sort((a, b) => (lastTried.get(a.id) ?? 0) - (lastTried.get(b.id) ?? 0))
    const timedOut = new Set<string>()
    let reads = 0
    for (const root of roots) {
      if (reads >= readsPerRun) return
      if (timedOut.has(envOf(root) ?? '')) continue
      reads += 1
      lastTried.set(root.id, runs)
      if (!await fill(port, root, timedOut)) return
    }
  }

  return { run }
}
