// `pnpm proof:hub [--demo <dir>] [--out <dir>] [--version <x.y.z>] [--machines a,b] [--machine <name>=<env>]...
//   [--url https://<host>:<port>] [--t3-origin http://127.0.0.1:<port>] [--thread-timeout <s>]`
//
// The hub proof (hub plan §5.3): eleven checks, each with its command or UI path, what it expects, what
// it found, and the machine it ran on, in `hub-proof.md`. On the host, as the user who runs T3 Code,
// after `pnpm demo:hub`, whose `hub-demo.json` (`--demo`) rows 4–9 read. It mints its own T3 token for
// the run and revokes it at the end; nothing it prints or writes holds a code or a token. It exits 1
// when any row fails; a skipped row says why.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { T3Error } from '../src/server/t3-port.ts'
import { attemptKey, envelopeLine } from '../src/shared/delivery.ts'
import type { DemoRecord } from './hub-demo.ts'
import {
  archiveThreads, createLog, createServe, HubFailure, hubMachines, markDone, openRoots, openRunToken, readMachineMap, readThread,
  runInThread, search, serveUrl, type HubMachine, type HubT3, type Log, type Serve,
} from './hub-run.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

export type RowResult = 'pass' | 'fail' | 'skip'
export type Row = { n: number; check: string; how: string; expected: string; actual: string; result: RowResult; machine: string }

/** The model of the proof's own short threads (rows 3 and 10). */
export const proofModel = 'claudeAgent/claude-opus-5-5'
export const gateText = 'hub proof: gate x'

export const doctorPrompt = [
  'Run `devchat doctor` in this folder and reply with its whole output, verbatim, in one fenced code block.',
  'Run no other command and change no file.',
].join('\n')
export const gatePrompt = [
  'Run exactly this one shell command, which makes a fresh temporary folder that is not a git repo and adds a devchat todo there:',
  '',
  '```sh',
  `cd "$(mktemp -d)" && devchat todo add "${gateText}"`,
  '```',
  '',
  'Then reply with its whole output, verbatim, in one fenced code block. Run no other command and change no file.',
].join('\n')

/**
 * The failure-path tests row 11 runs (`test/bridge.test.ts`): a machine offline, a link expired, an
 * origin thread gone, and a lost answer to an origin send.
 */
export const failureTests = {
  offline: 'An offline machine, or one the host has no link to, gets no send or read: the answers read offline, and go once the link is back',
  'link expired': 'A link T3 says expired, or whose expiresAt passed, reads link-expired and sends nothing until the user links again',
  'thread gone': 'An origin thread that is gone, as a read in its env confirms, is undeliverable; one T3 refuses, archived or above the token\'s level, pauses until Stop trying',
  'lost answer': 'A lost answer to an origin send is held; the reconciliation reads in the root\'s env find the key; while the machine is offline nothing is read',
} as const
export const failureTestFile = 'test/bridge.test.ts'

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** What `devchat doctor` printed, as row 3 reads it: the `whoami` line's machine, the plugin's version, and each `FAIL` line. */
export function parseDoctor(text: string) {
  const lines = text.split('\n').map((line) => line.replace(/^\s*(?:```\w*)?\s*/, '').trimEnd()).filter((line) => /^(?:ok {2}|FAIL) /.test(line))
  const mcp = lines.find((line) => / mcp: /.test(line))
  const whoami = mcp && /^ok +mcp: whoami machine (\S+), /.exec(mcp)?.[1]
  const plugin = lines.map((line) => /^ok +plugin path file: version (\S+)$/.exec(line)?.[1]).find(Boolean)
  const lanes = lines.map((line) => / work lanes: (\S+)/.exec(line)?.[1]).find(Boolean)
  return { found: lines.length > 0, whoami: whoami ?? null, mcp: mcp ?? null, plugin: plugin ?? null, lanes: lanes ?? null, fails: lines.filter((line) => line.startsWith('FAIL')) }
}

/** Row 3 for one machine: whoami names it, and its plugin is the host's version. */
export function doctorRow({ machine, answer, hostVersion }: { machine: string; answer: string; hostVersion: string | null }): Pick<Row, 'actual' | 'result'> {
  const doctor = parseDoctor(answer)
  if (!doctor.found) return { actual: 'the thread answered no doctor output', result: 'fail' }
  const problems = [
    ...(doctor.whoami === machine ? [] : [doctor.mcp ? `whoami: ${doctor.mcp}` : 'doctor printed no mcp line']),
    ...(doctor.plugin !== null && doctor.plugin === hostVersion ? [] : [`plugin ${doctor.plugin ?? 'version unknown'}, host ${hostVersion ?? 'unknown'}`]),
  ]
  const fails = doctor.fails.length > 0 ? `; also ${doctor.fails.join('; ')}` : ''
  return problems.length === 0
    ? { actual: `whoami machine ${doctor.whoami}, plugin ${doctor.plugin}${fails}`, result: 'pass' }
    : { actual: `${problems.join('; ')}${fails}`, result: 'fail' }
}

/** Row 10's printed line: the router kept the todo on the machine. Its rid, or null when it went anywhere else. */
export function gateLine(answer: string) {
  const line = answer.split('\n').map((one) => one.trim()).find((one) => /^\S+: saved on this machine only\b/.test(one))
  return line ? { rid: line.slice(0, line.indexOf(':')), line } : null
}

/** `a.b.c` ≥ `x.y.z`, by number; anything after a `-` is left out. */
export function versionAtLeast(version: string, least: string) {
  const parts = (value: string) => value.split('-')[0]?.split('.').map(Number) ?? []
  const [have, want] = [parts(version), parts(least)]
  for (let at = 0; at < 3; at += 1) {
    const [a = 0, b = 0] = [have[at], want[at]]
    if (Number.isNaN(a) || a !== b) return !Number.isNaN(a) && a > b
  }
  return true
}

/** Row 11: runs the failure-path tests by name, and passes only when each exists and each ran and passed. */
export function runFailureTests({ cwd = repoRoot, run = defaultTestRun(cwd) }: { cwd?: string; run?: (args: string[]) => { status: number | null; stdout: string } } = {}) {
  const source = readFileSync(join(cwd, failureTestFile), 'utf8')
  const names = Object.values(failureTests)
  const absent = names.filter((name) => !source.includes(`test(${JSON.stringify(name)}`) && !source.includes(`test('${name.replace(/'/g, '\\\'')}'`))
  if (absent.length > 0) return { actual: `no test named ${absent.map((name) => JSON.stringify(name)).join(', ')} in ${failureTestFile}`, result: 'fail' as const }
  const pattern = `^(?:${names.map(escapeRegExp).join('|')})$`
  const { status, stdout } = run(['--test', '--test-reporter=spec', '--test-name-pattern', pattern, failureTestFile])
  const count = (key: string) => Number(new RegExp(`^ℹ ${key} (\\d+)$`, 'm').exec(stdout)?.[1] ?? NaN)
  const [pass, fail] = [count('pass'), count('fail')]
  // A pattern that matches nothing passes with 0 tests: only all four passing counts.
  const ok = status === 0 && pass === names.length && fail === 0
  return { actual: `${Object.keys(failureTests).join(', ')}: ${pass} of ${names.length} passed, ${Number.isNaN(fail) ? '?' : fail} failed`, result: ok ? 'pass' as const : 'fail' as const }
}

/**
 * `node <args>` in `cwd`. Without `NODE_TEST_CONTEXT`: under a test runner, as in this repo's own
 * tests, a child that inherits it reports to that runner instead of printing its counts.
 */
const defaultTestRun = (cwd: string) => (args: string[]) => {
  const { NODE_TEST_CONTEXT: _runner, ...env } = process.env
  const { status, stdout } = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 300_000 })
  return { status, stdout: stdout ?? '' }
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim() || ' '

/** `hub-proof.md`: one table of every row, the counts, and why each skipped row skipped. */
export function renderReport({ rows, ranAt, url, demo }: { rows: readonly Row[]; ranAt: string; url: string; demo: string | null }) {
  const count = (result: RowResult) => rows.filter((row) => row.result === result).length
  return [
    '# devchat hub proof',
    '',
    `Ran ${ranAt} against ${url}${demo ? `, with \`${demo}\` from \`pnpm demo:hub\`` : ', with no demo run'}.`,
    '',
    '| # | Check | Command or UI path | Expected | Actual | Result | Machine |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row.n} | ${cell(row.check)} | ${cell(row.how)} | ${cell(row.expected)} | ${cell(row.actual)} | ${row.result} | ${cell(row.machine)} |`),
    '',
    `**Result:** ${count('pass')} pass, ${count('fail')} fail, ${count('skip')} skip.`,
    ...(count('skip') > 0 ? ['', 'Skipped:', ...rows.filter((row) => row.result === 'skip').map((row) => `- Row ${row.n} (${row.machine}): ${row.actual}`)] : []),
    '',
  ].join('\n')
}

const appInfo = z.object({ version: z.string().optional(), contract: z.number().optional(), mcp: z.number().optional(), t3: z.object({ state: z.string(), origin: z.string().optional() }).loose() }).loose()

export type ProofOptions = {
  t3: HubT3
  serve: Serve
  machines: readonly HubMachine[]
  /** `hub-demo.json`, when `--demo` names it. */
  demo: DemoRecord | null
  /** The least app version row 1 takes. */
  version: string
  log: Log
  threadTimeoutMs: number
  pollMs?: number
  /** Row 11's test run; the real one by default. */
  failureTests?: () => Pick<Row, 'actual' | 'result'>
}

/** Every row, in order. A row that cannot run says why; one that throws fails with the fixed words of its failure. */
export async function runProof({ t3, serve, machines, demo, version, log, threadTimeoutMs, pollMs, failureTests: runTests = runFailureTests }: ProofOptions) {
  const rows: Row[] = []
  const hostName = machines.find(({ env }) => env === undefined)?.name ?? 'host'
  const others = machines.filter(({ env }) => env !== undefined)
  const started: { threadId: string; machine: HubMachine }[] = []
  const add = (row: Row) => {
    rows.push(row)
    log.step(`row ${row.n} ${row.machine}: ${row.result}: ${row.actual}`)
  }
  const failed = (error: unknown) => (error instanceof HubFailure || error instanceof T3Error ? error.message : 'failed')
  const on = (machine: HubMachine) => (machine.env === undefined ? {} : { environmentId: machine.env })

  // 1. The host's version and state, as the clients read it.
  let hostVersion: string | null = null
  const one = { n: 1, check: 'Host version and state', how: `GET ${serve.url}/devchat.json`, expected: `contract 4, t3.state connected, mcp 1, version ≥ ${version}`, machine: hostName }
  try {
    const info = appInfo.parse(await serve.read('/devchat.json'))
    hostVersion = info.version ?? null
    const ok = info.contract === 4 && info.t3.state === 'connected' && info.mcp === 1 && hostVersion !== null && versionAtLeast(hostVersion, version)
    add({ ...one, actual: `contract ${info.contract ?? '?'}, t3.state ${info.t3.state}, mcp ${info.mcp ?? 'absent'}, version ${hostVersion ?? '?'}`, result: ok ? 'pass' : 'fail' })
  } catch (error) {
    add({ ...one, actual: failed(error), result: 'fail' })
  }

  // 2. The host's links to the other machines.
  const two = { n: 2, check: 'Links', how: 'T3 t3_environment_links', expected: `${others.map(({ name }) => name).join(', ') || 'no other machine'} reachable, expiresAt shown`, machine: hostName }
  try {
    const { links } = await t3.links()
    const seen = others.map(({ name, env }) => ({ name, link: links.find(({ environmentId }) => environmentId === env) }))
    const ok = seen.every(({ link }) => link?.status === 'reachable')
    add({ ...two, actual: seen.map(({ name, link }) => `${name} ${link ? `${link.status}, expires ${link.expiresAt}` : 'not linked'}`).join('; ') || 'no other machine', result: ok ? 'pass' : 'fail' })
  } catch (error) {
    add({ ...two, actual: failed(error), result: 'fail' })
  }

  // 3. `devchat doctor` on each machine, through a short thread there.
  const lanes = new Map<string, string | null>()
  /** Whether each machine's doctor printed a `whoami` line, so its writes go through `/mcp` (row 4 then expects `mv=1`). */
  const throughMcp = new Map<string, boolean>()
  for (const machine of machines) {
    const three = { n: 3, check: 'Each machine is who it says', how: '`devchat doctor` in a T3 thread on the machine', expected: `whoami machine ${machine.name}; plugin version equals the host's`, machine: machine.name }
    try {
      const [project] = await t3.projects(on(machine))
      if (!project) {
        add({ ...three, actual: 'the machine\'s T3 has no project to start a thread in', result: 'fail' })
        continue
      }
      const ran = await runInThread({ t3, machine, projectId: project.projectId, title: `hub proof doctor ${machine.name}`, model: proofModel, prompt: doctorPrompt, timeoutMs: threadTimeoutMs, ...(pollMs === undefined ? {} : { pollMs }), onLaunched: (threadId) => started.push({ threadId, machine }) })
      if (!('answer' in ran)) {
        add({ ...three, actual: ran.why, result: 'fail' })
        continue
      }
      const parsed = parseDoctor(ran.answer)
      lanes.set(machine.name, parsed.lanes)
      throughMcp.set(machine.name, parsed.mcp !== null && / mcp: whoami machine /.test(parsed.mcp))
      add({ ...three, ...doctorRow({ machine: machine.name, answer: ran.answer, hostVersion }) })
    } catch (error) {
      add({ ...three, actual: failed(error), result: 'fail' })
    }
  }

  // 4–9: what the demo left on the board and in T3.
  await demoRows({ t3, serve, machines, demo, add, failed, hostName, throughMcp })

  // 10. The privacy gate, on a machine other than the host whose work lanes are off: a lane takes a
  // write from a folder with no repo by design, so it would not test the gate.
  const gateMachine = others.find(({ name }) => lanes.get(name) === 'off')
  const ten = { n: 10, check: 'The privacy gate held', how: `\`devchat todo add "${gateText}"\` in a fresh temporary folder (not a git repo), in a T3 thread`, expected: '"saved on this machine only"; the board has no such item', machine: gateMachine?.name ?? 'none' }
  if (!gateMachine) {
    add({ ...ten, actual: others.length === 0 ? 'no machine other than the host' : 'no machine other than the host has its work lanes off (row 3), and a lane takes such a todo by design', result: 'skip' })
  } else {
    try {
      const [project] = await t3.projects(on(gateMachine))
      if (!project) throw new HubFailure('the machine\'s T3 has no project to start a thread in')
      const ran = await runInThread({ t3, machine: gateMachine, projectId: project.projectId, title: `hub proof gate ${gateMachine.name}`, model: proofModel, prompt: gatePrompt, timeoutMs: threadTimeoutMs, ...(pollMs === undefined ? {} : { pollMs }), onLaunched: (threadId) => started.push({ threadId, machine: gateMachine }) })
      if (!('answer' in ran)) throw new HubFailure(ran.why)
      const kept = gateLine(ran.answer)
      const onBoard = (await search(serve, gateText)).filter(({ text }) => text === gateText)
      // A gate that leaked leaves nothing behind: the item is resolved as the user.
      for (const root of onBoard) if (root.labels.rid) await markDone(serve, root.labels.rid)
      const actual = `${kept ? kept.line : `printed no "saved on this machine only" line: ${ran.answer.split('\n').find((line) => /saved|sent|refused/.test(line))?.trim() ?? 'no devchat line'}`}; ${onBoard.length} such item(s) on the board${onBoard.length ? ', now marked done' : ''}`
      add({ ...ten, actual, result: kept && onBoard.length === 0 ? 'pass' : 'fail' })
    } catch (error) {
      add({ ...ten, actual: failed(error), result: 'fail' })
    }
  }

  // 11. The failure paths a live run cannot take (a machine offline needs its sudo): the named tests.
  add({ n: 11, check: 'Failure paths', how: `node --test --test-name-pattern <the four names> ${failureTestFile}`, expected: 'offline, link expired, thread gone, and lost answer pass', machine: `${hostName} (local)`, ...runTests() })

  const { archived, problems } = await archiveThreads(t3, started)
  log.step(`cleanup: ${archived.length} proof thread(s) archived${problems.length ? `; ${problems.join('; ')}` : ''}`)
  rows.sort((a, b) => a.n - b.n)
  return { rows, archived, problems }
}

/** Rows 4–9, from `hub-demo.json` and what the UI and T3 read now. Without a demo, each skips. */
async function demoRows({ t3, serve, machines, demo, add, failed, hostName, throughMcp }: {
  t3: HubT3; serve: Serve; machines: readonly HubMachine[]; demo: DemoRecord | null; add: (row: Row) => void; failed: (error: unknown) => string; hostName: string
  throughMcp: ReadonlyMap<string, boolean>
}) {
  const byName = new Map(machines.map((machine) => [machine.name, machine]))
  const on = (name: string) => {
    const env = byName.get(name)?.env
    return env === undefined ? {} : { environmentId: env }
  }
  const noDemo = 'no --demo <dir> with hub-demo.json from pnpm demo:hub'
  const seeded = demo?.machines.filter(({ seeded: done, todo }) => done && todo) ?? []

  // 4. Origin stored on one item per seeded machine.
  if (seeded.length === 0) add({ n: 4, check: 'Origin stored', how: 'GET /api/ui/thread?rid=<todo rid>', expected: 'machine, mv=1, harness, thread, title set', actual: demo ? 'the demo seeded no machine' : noDemo, result: 'skip', machine: 'none' })
  for (const entry of seeded) {
    // `mv` marks a root MCP `post` wrote: expected unless row 3 showed the machine's doctor with no `whoami`, an older plugin that posts to inbox.
    const mv = throughMcp.get(entry.name) !== false
    const four = { n: 4, check: 'Origin stored', how: `GET /api/ui/thread?rid=${entry.todo?.rid}`, expected: `machine ${entry.name}, ${mv ? 'mv=1' : 'no mv (its doctor shows no /mcp)'}, harness, thread, title set`, machine: entry.name }
    try {
      const { labels } = (await readThread(serve, entry.todo?.rid ?? '')).root
      const ok = labels.machine === entry.name && (!mv || labels.mv === '1') && Boolean(labels.harness && labels.thread && labels.title)
      add({ ...four, actual: ['machine', 'mv', 'harness', 'thread', 'title'].map((key) => `${key}=${labels[key] ?? '(unset)'}`).join(', '), result: ok ? 'pass' : 'fail' })
    } catch (error) {
      add({ ...four, actual: failed(error), result: 'fail' })
    }
  }

  // 5. An old record, from before origins: the Todos row reads "Origin not recorded", and with no thread a reply has none to go to.
  const five = { n: 5, check: 'Old record', how: 'UI: Todos (open roots of todos and work, through /api/ui/threads)', expected: '"Origin not recorded"; no thread for a reply', machine: hostName }
  try {
    const roots = [...await openRoots(serve, 'todos'), ...await openRoots(serve, 'work')]
    const old = roots.find(({ labels }) => labels.by !== 'user' && !labels.machine && !labels.harness && !labels.thread)
    add(old
      ? { ...five, actual: `${old.labels.rid} (${old.channel}) has no machine, harness, or thread: "Origin not recorded", and a reply has no thread`, result: 'pass' }
      : { ...five, actual: 'no open todo or work item without an origin on the board', result: 'skip' })
  } catch (error) {
    add({ ...five, actual: failed(error), result: 'fail' })
  }

  // 6, 7. The reply landed once in its origin thread, and the thread's answer came back.
  const reply = demo?.reply
  const six = { n: 6, check: 'Reply landed in the same thread', how: 'T3 t3_thread_read {environmentId, threadId} of the origin thread', expected: `one user message whose first line is ${envelopeLine(reply?.rid ?? 'ui-x')}; its attempt key once`, machine: reply?.machine ?? 'none' }
  const seven = { n: 7, check: 'Answer came back', how: `GET /api/ui/thread?rid=${reply?.root ?? '<root>'}`, expected: `a reply with re=${reply?.rid ?? '<rid>'}, not by user, under 120 s after the delivery`, machine: reply?.machine ?? 'none' }
  if (!reply) {
    add({ ...six, actual: demo ? 'the demo sent no reply' : noDemo, result: 'skip' })
    add({ ...seven, actual: demo ? 'the demo sent no reply' : noDemo, result: 'skip' })
  } else {
    let deliveredAt: string | null = null
    try {
      const { root } = await readThread(serve, reply.root)
      const threadId = root.labels.thread
      if (!threadId) throw new HubFailure(`${reply.root} names no thread`)
      const { messages } = await t3.read({ threadId, limit: 100, ...on(reply.machine) })
      const envelopes = messages.filter(({ role, text }) => role === 'user' && text.split('\n', 1)[0] === envelopeLine(reply.rid))
      const key = envelopes[0]?.text.split('\n').at(-1)?.replace(/^devchat-attempt: /, '') ?? ''
      // Sends only: the thread's agent may quote the envelope in its answer.
      const keyed = attemptKey.safeParse(key).success ? messages.filter(({ role, text }) => role === 'user' && text.includes(key)).length : 0
      deliveredAt = envelopes[0]?.createdAt ?? null
      add({ ...six, actual: `${envelopes.length} envelope(s) in ${threadId}; attempt key in ${keyed} message(s)`, result: envelopes.length === 1 && keyed === 1 ? 'pass' : 'fail' })
    } catch (error) {
      add({ ...six, actual: failed(error), result: 'fail' })
    }
    try {
      const { replies } = await readThread(serve, reply.root)
      const answer = replies.find(({ labels }) => labels.re === reply.rid && labels.by !== 'user')
      const from = deliveredAt ?? reply.sentAt
      const seconds = answer ? (Date.parse(answer.createdAt) - Date.parse(from)) / 1000 : null
      add({
        ...seven,
        actual: answer ? `${answer.labels.rid ?? answer.id} by ${answer.labels.by ?? '?'}${answer.labels.via ? ` via ${answer.labels.via}` : ''}, ${seconds?.toFixed(0)} s after the ${deliveredAt ? 'delivery' : 'reply was sent'}` : `no reply with re=${reply.rid} not by the user`,
        result: seconds !== null && seconds <= 120 ? 'pass' : 'fail',
      })
    } catch (error) {
      add({ ...seven, actual: failed(error), result: 'fail' })
    }
  }

  // 8, 9. Send work started there, and the thread reported back.
  const launch = demo?.launch
  const eight = { n: 8, check: 'Send work started there', how: 'T3 t3_thread_read of the launched thread; the root\'s labels', expected: 'read in the picked environment; provider instance, project, and the root\'s thread match the picks', machine: launch?.machine ?? 'none' }
  const nine = { n: 9, check: 'It reported back', how: `GET /api/ui/thread?rid=${launch?.rid ?? '<launch root>'}`, expected: 'a reply with via=t3', machine: launch?.machine ?? 'none' }
  if (!launch) {
    add({ ...eight, actual: demo ? 'the demo sent no work' : noDemo, result: 'skip' })
    add({ ...nine, actual: demo ? 'the demo sent no work' : noDemo, result: 'skip' })
    return
  }
  try {
    const { root, replies } = await readThread(serve, launch.rid)
    const threadId = root.labels.thread ?? launch.threadId
    if (!threadId) throw new HubFailure(`${launch.rid} names no thread`)
    // t3_thread_read names no project: the root's `project` label, which the bridge launched with, stands for it.
    const { thread } = await t3.read({ threadId, limit: 1, ...on(launch.machine) })
    const instance = launch.model.slice(0, launch.model.indexOf('/'))
    const checks = [
      [`provider ${thread?.providerInstanceId ?? '?'}`, thread?.providerInstanceId === instance],
      [`project ${root.labels.project ?? '?'}`, root.labels.project === launch.projectId],
      [`env ${root.labels.env ?? '?'}`, (root.labels.env ?? null) === (byName.get(launch.machine)?.env ?? launch.env)],
      [`root thread ${threadId}`, root.labels.thread === threadId],
    ] as const
    add({ ...eight, actual: `read on ${launch.machine}: ${checks.map(([said]) => said).join(', ')}`, result: checks.every(([, ok]) => ok) ? 'pass' : 'fail' })
    const report = replies.find(({ labels }) => labels.via === 't3')
    add({ ...nine, actual: report ? `${report.labels.rid ?? report.id} via t3` : 'no reply with via=t3', result: report ? 'pass' : 'fail' })
  } catch (error) {
    add({ ...eight, actual: failed(error), result: 'fail' })
    add({ ...nine, actual: failed(error), result: 'fail' })
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    demo: { type: 'string' },
    out: { type: 'string' },
    version: { type: 'string' },
    machines: { type: 'string' },
    machine: { type: 'string', multiple: true, default: [] },
    url: { type: 'string' },
    't3-origin': { type: 'string' },
    'thread-timeout': { type: 'string', default: '300' },
  } })
  const demoDir = values.demo === undefined ? null : resolve(values.demo)
  const demo = demoDir === null ? null : JSON.parse(readFileSync(join(demoDir, 'hub-demo.json'), 'utf8')) as DemoRecord
  const out = resolve(values.out ?? demoDir ?? `hub-proof-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  mkdirSync(out, { recursive: true })
  const log = createLog({ file: join(out, 'proof-steps.log') })
  const version = values.version ?? z.object({ version: z.string() }).parse(JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))).version
  const serve = createServe(serveUrl({ url: values.url }))
  const info = appInfo.safeParse(await serve.read('/devchat.json'))
  const origin = values['t3-origin'] ?? (info.success ? info.data.t3.origin : undefined)
  if (origin === undefined) throw new HubFailure('devchat reports no T3 origin: pass --t3-origin http://127.0.0.1:<port>')
  const { machines: map, source } = readMachineMap({ flags: values.machine })
  log.step(`machines from ${source}: ${Object.keys(map).join(', ')}`)

  const token = await openRunToken({ origin, version: (info.success ? info.data.version : undefined) ?? 'hub-proof', run: 'proof' })
  log.step('run token: minted at full-access')
  let failedRows = 0
  try {
    const { environmentId: hostEnv } = await token.t3.links()
    const machines = hubMachines({ map, hostEnv, only: values.machines?.split(',').map((name) => name.trim()).filter(Boolean) })
    const { rows } = await runProof({ t3: token.t3, serve, machines, demo, version, log, threadTimeoutMs: Number(values['thread-timeout']) * 1000 })
    const file = join(out, 'hub-proof.md')
    writeFileSync(file, renderReport({ rows, ranAt: new Date().toISOString(), url: serve.url, demo: demoDir }))
    failedRows = rows.filter(({ result }) => result === 'fail').length
    log.step(`wrote ${file}: ${failedRows} row(s) failed`)
  } finally {
    const problems = token.close()
    log.step(problems.length === 0 ? 'run token: revoked, and its directory wiped' : 'run token: the cleanup did not finish:')
    for (const problem of problems) log.step(`  - ${problem}`)
    if (problems.length > 0 || failedRows > 0) process.exitCode = 1
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(`devchat hub proof: ${error instanceof HubFailure ? error.message : error instanceof Error ? error.message.split('\n')[0] : 'failed'}`)
    process.exitCode = 1
  })
}
