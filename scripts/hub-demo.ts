// `pnpm demo:hub [--machines a,b] [--machine <name>=<env>]... [--model <instance/model>] [--out <dir>]
//   [--browser chromium|webkit] [--url https://<host>:<port>] [--t3-origin http://127.0.0.1:<port>]
//   [--no-record] [--seed-timeout <s>]`
//
// The hub demo (hub plan §5.1, §5.2). On the host, as the user who runs T3 Code: it mints a T3 token for
// the run, starts one Claude thread per machine that makes a todo, a work item, and an open question
// through the machine's own devchat plugin, waits until the board shows them, records the devchat UI
// in a phone-size browser (reply, Send work), marks every item it made done, archives its threads,
// revokes the token, and writes `hub-demo.json` for `pnpm proof:hub`. Nothing it prints or writes
// holds a code or a token.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { T3Error } from '../src/server/t3-port.ts'
import {
  archiveThreads, createLog, createServe, eligibleProjects, HubFailure, hubMachines, markDone, openQuestions, openRoots, openRunToken,
  readMachineMap, readThread, reportClose, search, serveUrl, waitFor, type HubMachine, type HubT3, type Log, type Serve,
} from './hub-run.ts'
import type { RecordPlan, RecordResult } from './hub-record.ts'

export const defaultModel = 'claudeAgent/claude-opus-5-5'
/** Send work's model and task in the recording (§5.2 step 4). */
export const launchModel = 'codex/gpt-6.2-sol'
export const launchText = 'Reply with your thread ID and this repo\'s HEAD commit.'
export const questionText = 'A or B? I recommend B.'
export const todoText = (machine: string) => `hub demo: todo from ${machine}`
export const workText = (machine: string) => `hub demo: work from ${machine}`
export const demoTitle = (machine: string) => `hub demo ${machine}`

/** The first message of a machine's demo thread: the plugin's own commands, so the board shows what the machine wrote. */
export const seedPrompt = (machine: string) => [
  `This is the devchat hub demo on ${machine}. In this repo, run these three devchat commands, in this order, one at a time:`,
  '',
  `1. devchat todo add "${todoText(machine)}"`,
  `2. devchat work start "${workText(machine)}"`,
  `3. devchat work note --ask "${questionText}"`,
  '',
  'Then reply with what each command printed, verbatim. Change no file and run no other command.',
].join('\n')

/** One machine's part of the run, as `hub-demo.json` keeps it. */
export type DemoMachine = {
  name: string
  /** T3's environment ID; null for the host's own, which the run sends with no `environmentId`. */
  env: string | null
  host: boolean
  seeded: boolean
  /** Why the machine is not seeded. */
  reason?: string
  project?: { projectId: string; repo: string }
  /** The demo thread the run started there. */
  thread?: { threadId: string; launchedAt: string }
  /** The board roots the thread made, each with the `thread` label the board shows as its origin. */
  todo?: { rid: string; repo: string; originThread: string | null }
  work?: { rid: string; repo: string; originThread: string | null }
  seenAt?: string
}

export type DemoRecord = {
  version: 1
  startedAt: string
  finishedAt?: string
  url: string
  model: string
  browser: 'chromium' | 'webkit' | null
  machines: DemoMachine[]
  /** The answer the recording sent to a question (§5.2 step 3). */
  reply?: { machine: string; root: string; rid: string; sentAt: string; delivered: boolean; answered: boolean }
  /** Send work (§5.2 step 4): the picks, the root's rid, and the T3 thread the bridge started. */
  launch?: { machine: string; env: string | null; repo: string; projectId: string; model: string; text: string; rid: string; threadId: string | null; sentAt: string; started: boolean; reported: boolean }
  recording?: { video: string | null; problems: string[] }
  cleanup?: { done: string[]; archived: string[]; problems: string[] }
}

/** Whether the run failed after its token was in hand: the recording or the cleanup met a problem. `pnpm demo:hub` then exits 1. */
export const demoFailed = (demo: DemoRecord) => (demo.recording?.problems.length ?? 0) > 0 || (demo.cleanup?.problems.length ?? 0) > 0

export type DemoOptions = {
  t3: HubT3
  serve: Serve
  machines: readonly HubMachine[]
  model: string
  out: string
  log: Log
  browser: 'chromium' | 'webkit' | null
  /** The recording; none with `--no-record`. */
  record?: (plan: Omit<RecordPlan, 'url' | 'out' | 'browser' | 'log'>) => Promise<RecordResult>
  seedTimeoutMs: number
  pollMs?: number
}

/**
 * The demo after the token is in hand. A machine with no project Send work offers, whose launch T3
 * refuses, or whose items do not reach the board in time is not seeded, with the reason, and the run
 * goes on (P10). `hub-demo.json` is written after each phase, so a stopped run still names its threads.
 */
export async function runDemo({ t3, serve, machines, model, out, log, browser, record, seedTimeoutMs, pollMs }: DemoOptions) {
  const started = new Date()
  const demo: DemoRecord = { version: 1, startedAt: started.toISOString(), url: serve.url, model, browser, machines: [] }
  const save = () => writeFileSync(join(out, 'hub-demo.json'), `${JSON.stringify(demo, null, 2)}\n`)
  const byName = new Map(machines.map((machine) => [machine.name, machine]))
  const offered = new Map<string, { projectId: string; repo: string }[]>()

  const fresh = (createdAt: string) => Date.parse(createdAt) >= started.getTime() - 1000
  // Cleanup runs whatever stops the run part way, for every ID kept so far.
  try {
    // Seed: one thread per machine, in a project Send work would offer.
    for (const machine of machines) {
      const entry: DemoMachine = { name: machine.name, env: machine.env ?? null, host: machine.env === undefined, seeded: false }
      demo.machines.push(entry)
      const eligible = await eligibleProjects(serve, machine.name)
      if ('reason' in eligible) {
        entry.reason = eligible.reason
        log.step(`seed: ${machine.name} not seeded: ${entry.reason}`)
        continue
      }
      offered.set(machine.name, eligible.projects)
      const [project] = eligible.projects
      if (!project) continue
      entry.project = { projectId: project.projectId, repo: project.repo }
      try {
        const { threadId } = await t3.launch({
          title: demoTitle(machine.name), projectId: project.projectId, model, message: seedPrompt(machine.name), clientRequestId: crypto.randomUUID(),
          ...(machine.env === undefined ? {} : { environmentId: machine.env }),
        })
        entry.thread = { threadId, launchedAt: new Date().toISOString() }
        entry.seeded = true
      } catch (error) {
        entry.reason = `T3 did not start the thread: ${error instanceof T3Error ? error.message : 'failed'}`
      }
      save()
      log.step(`seed: ${machine.name}${entry.thread ? `: started ${entry.thread.threadId} in ${project.repo}` : ` not seeded: ${entry.reason}`}`)
    }
    save()

    // Wait: one todo and one open question per seeded machine, from this run (made after it started).
    const missing = await waitFor({
      timeoutMs: seedTimeoutMs, ...(pollMs === undefined ? {} : { pollMs }), missing: async () => {
        const [todos, questions] = await Promise.all([openRoots(serve, 'todos'), openQuestions(serve)])
        const left: string[] = []
        for (const entry of demo.machines.filter(({ seeded, seenAt }) => seeded && !seenAt)) {
          // Ignoring case: a root that came in through inbox carries the machine's own name for itself (P9).
          const from = (labels: Record<string, string>) => labels.machine?.toLowerCase() === entry.name.toLowerCase()
          const todo = todos.find(({ text, labels, createdAt }) => text === todoText(entry.name) && from(labels) && fresh(createdAt))
          const work = questions.find(({ text, labels, createdAt }) => text === workText(entry.name) && from(labels) && fresh(createdAt))
          if (todo?.labels.rid) entry.todo = { rid: todo.labels.rid, repo: todo.labels.repo ?? '', originThread: todo.labels.thread ?? null }
          if (work?.labels.rid) entry.work = { rid: work.labels.rid, repo: work.labels.repo ?? '', originThread: work.labels.thread ?? null }
          if (entry.todo && entry.work) entry.seenAt = new Date().toISOString()
          else left.push(...(entry.todo ? [] : [`${entry.name}: the todo "${todoText(entry.name)}"`]), ...(entry.work ? [] : [`${entry.name}: the open question on "${workText(entry.name)}"`]))
        }
        return left
      },
    })
    if (missing.length > 0) {
      log.step(`wait: after ${Math.round(seedTimeoutMs / 1000)} s the board still misses:`)
      for (const line of missing) log.step(`  - ${line}`)
    }
    for (const entry of demo.machines.filter(({ seeded, seenAt }) => seeded && !seenAt)) {
      entry.seeded = false
      entry.reason = `the board showed no ${entry.todo ? 'open question' : entry.work ? 'todo' : 'todo or open question'} from it within ${Math.round(seedTimeoutMs / 1000)} s (is its plugin in readwrite mode? P10)`
    }
    const seeded = demo.machines.filter(({ seeded: done }) => done)
    log.step(`seeded: ${seeded.map(({ name }) => name).join(', ') || 'none'}; not seeded: ${demo.machines.filter(({ seeded: done }) => !done).map(({ name, reason }) => `${name} (${reason})`).join('; ') || 'none'}`)
    save()

    // Record: the reply goes to a seeded machine other than the host; Send work to a machine other
    // than the host with a project, another than the reply's when there is one.
    if (record) {
      const replyTo = seeded.find(({ host, work }) => !host && work)
      const launchTo = [...offered.keys()].map((name) => byName.get(name)).filter((machine) => machine && machine.env !== undefined)
        .sort((a, b) => Number(a?.name === replyTo?.name) - Number(b?.name === replyTo?.name))[0]
      const launchProject = launchTo && offered.get(launchTo.name)?.[0]
      if (!replyTo) log.step('record: no seeded machine other than the host, so the recording answers no question')
      if (!launchProject) log.step('record: no machine other than the host has a project Send work offers, so the recording sends no work')
      // A recording that fails, such as a browser that does not start, still leaves the cleanup to run.
      const recorded = await record({
        todos: seeded.flatMap(({ name, todo }) => (todo ? [{ machine: name, repo: todo.repo, text: todoText(name) }] : [])),
        reply: replyTo?.work && { machine: replyTo.name, repo: replyTo.work.repo, root: replyTo.work.rid, text: questionText },
        launch: launchTo && launchProject && { machine: launchTo.name, repo: launchProject.repo, projectId: launchProject.projectId, model: launchModel, text: launchText },
      }).catch((error: unknown): RecordResult => ({ video: null, problems: [`the recording failed: ${error instanceof Error ? error.message.split('\n')[0] : 'failed'}`] }))
      // The writes' IDs are kept, and saved, before any log line: a step log that throws must not lose them.
      demo.recording = { video: recorded.video, problems: recorded.problems }
      if (recorded.reply && replyTo?.work) demo.reply = { machine: replyTo.name, root: replyTo.work.rid, ...recorded.reply }
      if (recorded.launch && launchTo && launchProject) {
        const root = await readThread(serve, recorded.launch.rid).then(({ root: view }) => view, () => null)
        demo.launch = {
          machine: launchTo.name, env: launchTo.env ?? null, repo: launchProject.repo, projectId: launchProject.projectId, model: launchModel, text: launchText,
          threadId: root?.labels.thread ?? null, ...recorded.launch,
        }
      }
      save()
      for (const problem of recorded.problems) log.step(`record: ${problem}`)
    }
  } finally {
    await cleanUp()
  }
  return demo

  /**
   * Every root the run made, done as the user through the UI route; then its threads, archived. Those
   * of a machine that was not seeded too, and any that reached the board after the wait.
   */
  async function cleanUp() {
    const cleanup = { done: [] as string[], archived: [] as string[], problems: [] as string[] }
    const ours = new Set(demo.machines.flatMap(({ name }) => [todoText(name), workText(name)]))
    // A search that fails is a problem, so the run fails; the roots the run kept are still done below.
    const late = (await search(serve, 'hub demo:').catch(() => {
      cleanup.problems.push('could not search the board for items that came late; resolve any "hub demo:" item left open in the UI')
      return []
    })).filter(({ text, labels, createdAt }) => ours.has(text) && fresh(createdAt) && labels.status !== 'done' && labels.status !== 'dropped')
    const roots = [...new Set([
      ...demo.machines.flatMap(({ todo, work }) => [todo?.rid, work?.rid]), ...late.map(({ labels }) => labels.rid), demo.launch?.rid,
    ].filter((rid): rid is string => rid !== undefined))]
    for (const root of roots) {
      const status = await markDone(serve, root).catch(() => 0)
      if (status === 200 || status === 201) cleanup.done.push(root)
      else cleanup.problems.push(`could not mark ${root} done (HTTP ${status}); resolve it in the UI`)
    }
    const threads = [
      ...demo.machines.flatMap(({ name, thread }) => (thread ? [{ threadId: thread.threadId, machine: byName.get(name) ?? { name, env: undefined } }] : [])),
      ...(demo.launch?.threadId ? [{ threadId: demo.launch.threadId, machine: byName.get(demo.launch.machine) ?? { name: demo.launch.machine, env: undefined } }] : []),
    ]
    const { archived, problems } = await archiveThreads(t3, threads)
    cleanup.archived = archived
    cleanup.problems.push(...problems)
    demo.cleanup = cleanup
    demo.finishedAt = new Date().toISOString()
    save()
    log.step(`cleanup: ${cleanup.done.length} item(s) marked done through the UI, ${archived.length} thread(s) archived${cleanup.problems.length ? `; ${cleanup.problems.length} problem(s)` : ''}`)
    for (const problem of cleanup.problems) log.step(`  - ${problem}`)
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    machines: { type: 'string' },
    machine: { type: 'string', multiple: true, default: [] },
    model: { type: 'string', default: defaultModel },
    out: { type: 'string' },
    browser: { type: 'string', default: 'chromium' },
    url: { type: 'string' },
    't3-origin': { type: 'string' },
    'no-record': { type: 'boolean', default: false },
    'seed-timeout': { type: 'string', default: '300' },
  } })
  if (values.browser !== 'chromium' && values.browser !== 'webkit') throw new HubFailure('--browser takes chromium or webkit')
  const browser = values.browser
  const out = resolve(values.out ?? `hub-demo-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  mkdirSync(out, { recursive: true })
  const log = createLog({ file: join(out, 'steps.log') })
  const serve = createServe(serveUrl({ url: values.url }))
  const info = z.object({ version: z.string().optional(), t3: z.object({ origin: z.string().optional() }).loose() }).loose().parse(await serve.read('/devchat.json'))
  const origin = values['t3-origin'] ?? info.t3.origin
  if (origin === undefined) throw new HubFailure('devchat reports no T3 origin: pass --t3-origin http://127.0.0.1:<port>')
  const { machines: map, source } = readMachineMap({ flags: values.machine })
  log.step(`machines from ${source}: ${Object.keys(map).join(', ')}`)

  const token = await openRunToken({ origin, version: info.version ?? 'hub-demo', run: 'demo' })
  // Into `try` at once: whatever throws from here on, the token is revoked.
  try {
    log.step('run token: minted at full-access')
    const { environmentId: hostEnv } = await token.t3.links()
    const machines = hubMachines({ map, hostEnv, only: values.machines?.split(',').map((name) => name.trim()).filter(Boolean) })
    const record = values['no-record'] ? undefined : async (plan: Omit<RecordPlan, 'url' | 'out' | 'browser' | 'log'>) => {
      const { recordDemo } = await import('./hub-record.ts')
      return recordDemo({ ...plan, url: serve.url, out, browser, log })
    }
    const demo = await runDemo({
      t3: token.t3, serve, machines, model: values.model, out, log, browser: record ? browser : null, seedTimeoutMs: Number(values['seed-timeout']) * 1000,
      ...(record ? { record } : {}),
    })
    if (demoFailed(demo)) process.exitCode = 1
    log.step(`wrote ${join(out, 'hub-demo.json')}${demo.recording?.video ? ` and ${demo.recording.video}` : ''}`)
  } finally {
    reportClose(token.close(), log)
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(`devchat hub demo: ${error instanceof HubFailure ? error.message : error instanceof Error ? error.message.split('\n')[0] : 'failed'}`)
    process.exitCode = 1
  })
}
