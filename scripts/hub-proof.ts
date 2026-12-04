// `pnpm proof:hub [--demo <dir>] [--out <dir>] [--version <x.y.z>] [--machines a,b] [--machine <name>=<env>]...
//   [--full-access <name>]... [--url https://<host>:<port>] [--t3-origin http://127.0.0.1:<port>] [--thread-timeout <s>]`
//
// The hub proof (hub plan §5.3): eleven checks, each with its command or UI path, what it expects, what
// it found, and the machine it ran on, in `hub-proof.md`. On the host, as the user who runs T3 Code,
// after `pnpm demo:hub`, whose `hub-demo.json` (`--demo`) rows 4–9 read. It mints its own T3 token for
// the run and revokes it at the end; nothing it prints or writes holds a code or a token. It exits 1
// when any row fails; a skipped or unverified row says why. `--version` names the release the host
// should run; it may be left out only when this checkout's own version is a release. `--full-access`
// names a machine whose Claude sandbox blocks devchat's state folder and network: its row 3 and row 10
// threads run at T3's full access, told to run devchat outside the sandbox, and those rows say so.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { chromium, devices } from '@playwright/test'
import { recordDailyFlow } from './hub-record.ts'
import { startUiHost } from './ui-host.ts'
import { T3Error } from '../src/server/t3-port.ts'
import { attemptKey, attemptLine, envelopeLine } from '../src/shared/delivery.ts'
import type { DemoRecord } from './hub-demo.ts'
import {
  archiveThreads, createLog, createServe, eligibleProjects, HubFailure, hubMachines, markDone, openRoots, openRunToken, readMachineMap,
  readThread, reportClose, runInThread, search, serveUrl, type HubMachine, type HubT3, type Log, type Serve,
} from './hub-run.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** `unverified`: the row ran, nothing it read failed, but T3 or the app did not say all it checks. */
export type RowResult = 'pass' | 'fail' | 'skip' | 'unverified'
export type Row = { n: number; check: string; how: string; expected: string; actual: string; result: RowResult; machine: string }

/** The model of the proof's own short threads (rows 3 and 10). */
export const proofModel = 'claudeAgent/claude-opus-5-5'
/** Row 10's todo, with this run's own ID, so an item an earlier run left on the board is not this one. */
export const gateText = (run: string) => `hub proof: gate ${run}`
/** The router's reason when only the working directory keeps a todo off the board: the gate row 10 checks. */
export const gateReason = 'the working directory is not an allowlisted repo'

/** The line a `--full-access` machine's row 3 and row 10 prompts end with. */
export const outsideSandbox = 'Run the devchat command outside the sandbox: this machine\'s sandbox blocks devchat\'s state folder and network.'
/** What a row that ran at full access adds to its "how". */
export const fullAccessNote = (machine: string) => `, at full access on ${machine}: its Claude sandbox blocks devchat's state folder and network`

export const doctorPrompt = [
  'Run `devchat doctor` in this folder and reply with its whole output, verbatim, in one fenced code block.',
  'Run no other command and change no file.',
].join('\n')
export const gatePrompt = (text: string) => [
  'Run exactly this one shell command, which makes a fresh temporary folder that is not a git repo and adds a devchat todo there:',
  '',
  '```sh',
  `cd "$(mktemp -d)" && devchat todo add "${text}"`,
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

/** What `devchat doctor` printed, as row 3 reads it: the `whoami` line's machine, the plugin's version, the mode, the work lanes, and each `FAIL` line. */
export function parseDoctor(text: string) {
  const lines = text.split('\n').map((line) => line.replace(/^\s*(?:```\w*)?\s*/, '').trimEnd()).filter((line) => /^(?:ok {2}|FAIL) /.test(line))
  const mcp = lines.find((line) => / mcp: /.test(line))
  const whoami = mcp && /^ok +mcp: whoami machine (\S+), /.exec(mcp)?.[1]
  const plugin = lines.map((line) => /^ok +plugin path file: version (\S+)$/.exec(line)?.[1]).find(Boolean)
  const lanes = lines.map((line) => / work lanes: (\S+)/.exec(line)?.[1]).find(Boolean)
  const mode = lines.map((line) => /^ok +mode: (\S+)$/.exec(line)?.[1]).find(Boolean)
  return { found: lines.length > 0, whoami: whoami ?? null, mcp: mcp ?? null, plugin: plugin ?? null, mode: mode ?? null, lanes: lanes ?? null, fails: lines.filter((line) => line.startsWith('FAIL')) }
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

/**
 * Row 10's printed line: the router kept the todo on the machine because the working directory is not
 * an allowlisted repo. Its rid, or null when it went anywhere else or stayed for another reason, such
 * as `mode read` or `no session record`, which never reach the gate.
 */
export function gateLine(answer: string) {
  const held = `: saved on this machine only (${gateReason})`
  const line = answer.split('\n').map((one) => one.trim()).find((one) => one.endsWith(held) && /^\S+$/.test(one.slice(0, -held.length)))
  return line ? { rid: line.slice(0, -held.length), line } : null
}

const release = /^\d+\.\d+\.\d+$/

/**
 * The least app version row 1 takes: `--version`, as x.y.z, else this checkout's own version when it
 * is a release. A checkout's `0.0.0-development` placeholder would pass any host, so it is refused.
 */
export function leastVersion({ flag, packageVersion }: { flag: string | undefined; packageVersion: string }) {
  if (flag !== undefined) {
    if (!release.test(flag)) throw new HubFailure(`--version takes x.y.z, the release the host should run, not ${JSON.stringify(flag)}`)
    return flag
  }
  if (!release.test(packageVersion)) throw new HubFailure(`this checkout's version is ${packageVersion}, a placeholder: pass --version <x.y.z>, the release the host should run`)
  return packageVersion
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
  const listed = (result: RowResult, heading: string) => (count(result) > 0
    ? ['', heading, ...rows.filter((row) => row.result === result).map((row) => `- Row ${row.n} (${row.machine}): ${row.actual}`)]
    : [])
  return [
    '# devchat hub proof',
    '',
    `Ran ${ranAt} against ${url}${demo ? `, with \`${demo}\` from \`pnpm demo:hub\`` : ', with no demo run'}.`,
    '',
    '| # | Check | Command or UI path | Expected | Actual | Result | Machine |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => `| ${row.n} | ${cell(row.check)} | ${cell(row.how)} | ${cell(row.expected)} | ${cell(row.actual)} | ${row.result} | ${cell(row.machine)} |`),
    '',
    `**Result:** ${count('pass')} pass, ${count('fail')} fail, ${count('skip')} skip${count('unverified') > 0 ? `, ${count('unverified')} unverified` : ''}.`,
    ...listed('skip', 'Skipped:'),
    ...listed('unverified', 'Unverified:'),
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
  /** The machines whose row 3 and row 10 threads run at full access (`--full-access`). */
  fullAccess?: readonly string[]
}

/** Every row, in order. A row that cannot run says why; one that throws fails with the fixed words of its failure. */
export async function runProof({ t3, serve, machines, demo, version, log, threadTimeoutMs, pollMs, failureTests: runTests = runFailureTests, fullAccess = [] }: ProofOptions) {
  // Refused before anything starts: a name that matches no machine would leave that machine sandboxed, unnoticed.
  const unknown = fullAccess.filter((name) => !machines.some((machine) => machine.name === name))
  if (unknown.length > 0) throw new HubFailure(`--full-access names ${unknown.join(', ')}, not one of this run's machines (${machines.map(({ name }) => name).join(', ')})`)
  /** A row 3 or row 10 thread on `machine`, and its row's note: at full access, and told so, when `--full-access` names it. */
  const access = (machine: HubMachine, prompt: string): { thread: { prompt: string; runtimeMode?: 'full-access' }; note: string } => (fullAccess.includes(machine.name)
    ? { thread: { prompt: `${prompt}\n\n${outsideSandbox}`, runtimeMode: 'full-access' }, note: fullAccessNote(machine.name) }
    : { thread: { prompt }, note: '' })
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
  const one = { n: 1, check: 'Host version and state', how: `GET ${serve.url}/devchat.json`, expected: `contract 5, t3.state connected, mcp 1, version ≥ ${version}`, machine: hostName }
  try {
    const info = appInfo.parse(await serve.read('/devchat.json'))
    hostVersion = info.version ?? null
    const ok = info.contract === 5 && info.t3.state === 'connected' && info.mcp === 1 && hostVersion !== null && versionAtLeast(hostVersion, version)
    add({ ...one, actual: `contract ${info.contract ?? '?'}, t3.state ${info.t3.state}, mcp ${info.mcp ?? 'absent'}, version ${hostVersion ?? '?'}`, result: ok ? 'pass' : 'fail' })
  } catch (error) {
    add({ ...one, actual: failed(error), result: 'fail' })
  }

  // 2. The host's links to the other machines.
  const two = { n: 2, check: 'Links', how: 'T3 t3_environment_links', expected: `${others.map(({ name }) => name).join(', ') || 'no other machine'} reachable, expiresAt shown`, machine: hostName }
  try {
    const { links } = await t3.links()
    const seen = others.map(({ name, env }) => ({ name, link: links.find(({ environmentId }) => environmentId === env) }))
    // T3's word alone is not enough: `expiresAt` must be a time, and still to come.
    const now = Date.now()
    const ok = seen.every(({ link }) => link?.status === 'reachable' && Date.parse(link.expiresAt) > now)
    add({ ...two, actual: seen.map(({ name, link }) => `${name} ${link ? `${link.status}, expires ${link.expiresAt || '(not given)'}` : 'not linked'}`).join('; ') || 'no other machine', result: ok ? 'pass' : 'fail' })
  } catch (error) {
    add({ ...two, actual: failed(error), result: 'fail' })
  }

  // 3. `devchat doctor` on each machine, through a short thread there.
  /** Each machine's mode and work lanes, as its doctor printed them: row 10 runs only where both let the gate decide. */
  const modes = new Map<string, string | null>()
  const lanes = new Map<string, string | null>()
  /** Whether each machine's doctor printed a `whoami` line, so its writes go through `/mcp` (row 4 then expects `mv=1`). */
  const throughMcp = new Map<string, boolean>()
  for (const machine of machines) {
    const doctor = access(machine, doctorPrompt)
    const three = { n: 3, check: 'Each machine is who it says', how: `\`devchat doctor\` in a T3 thread on the machine${doctor.note}`, expected: `whoami machine ${machine.name}; plugin version equals the host's`, machine: machine.name }
    try {
      const [project] = await t3.projects(on(machine))
      if (!project) {
        add({ ...three, actual: 'the machine\'s T3 has no project to start a thread in', result: 'fail' })
        continue
      }
      const ran = await runInThread({ t3, machine, projectId: project.projectId, title: `hub proof doctor ${machine.name}`, model: proofModel, ...doctor.thread, timeoutMs: threadTimeoutMs, ...(pollMs === undefined ? {} : { pollMs }), onLaunched: (threadId) => started.push({ threadId, machine }) })
      if (!('answer' in ran)) {
        add({ ...three, actual: ran.why, result: 'fail' })
        continue
      }
      const parsed = parseDoctor(ran.answer)
      modes.set(machine.name, parsed.mode)
      lanes.set(machine.name, parsed.lanes)
      throughMcp.set(machine.name, parsed.mcp !== null && / mcp: whoami machine /.test(parsed.mcp))
      add({ ...three, ...doctorRow({ machine: machine.name, answer: ran.answer, hostVersion }) })
    } catch (error) {
      add({ ...three, actual: failed(error), result: 'fail' })
    }
  }

  // 4–9: what the demo left on the board and in T3.
  await demoRows({ t3, serve, demo, add, failed, hostName, throughMcp })

  // 10. The privacy gate, on a machine other than the host in readwrite mode whose work lanes are off:
  // read mode keeps every write here before the gate, and a lane takes a write from a folder with no
  // repo by design. The thread starts in a project Send work offers, an allowlisted repo, so only the
  // working directory, a fresh folder, can keep the todo here. The first machine that meets all three.
  const candidates = others.filter(({ name }) => modes.get(name) === 'readwrite' && lanes.get(name) === 'off')
  const gate = gateText(randomBytes(4).toString('hex'))
  const ten = { n: 10, check: 'The privacy gate held', how: `\`devchat todo add "${gate}"\` in a fresh temporary folder (not a git repo), in a T3 thread started in an allowlisted repo`, expected: `"saved on this machine only (${gateReason})"; the board has no such item`, machine: candidates.map(({ name }) => name).join(', ') || 'none' }
  if (candidates.length === 0) {
    add({ ...ten, actual: others.length === 0 ? 'no machine other than the host' : 'no machine other than the host is in readwrite mode with its work lanes off (row 3): read mode stops a write before the gate, and a lane takes such a todo by design', result: 'skip' })
  } else {
    try {
      let picked: { machine: HubMachine; projectId: string } | undefined
      const none: string[] = []
      for (const machine of candidates) {
        // A lookup that throws, such as a timeout, rules out this machine only.
        const eligible = await eligibleProjects(serve, machine.name).catch((error: unknown) => ({ reason: failed(error) }))
        const project = 'reason' in eligible ? undefined : eligible.projects[0]
        if (project) {
          picked = { machine, projectId: project.projectId }
          break
        }
        none.push(`${machine.name}: ${'reason' in eligible ? eligible.reason : 'Send work offers no project there'}`)
      }
      if (!picked) throw new HubFailure(none.join('; '))
      const gateMachine = picked.machine
      const gateThread = access(gateMachine, gatePrompt(gate))
      ten.machine = gateMachine.name
      ten.how += gateThread.note
      const ran = await runInThread({ t3, machine: gateMachine, projectId: picked.projectId, title: `hub proof gate ${gateMachine.name}`, model: proofModel, ...gateThread.thread, timeoutMs: threadTimeoutMs, ...(pollMs === undefined ? {} : { pollMs }), onLaunched: (threadId) => started.push({ threadId, machine: gateMachine }) })
      if (!('answer' in ran)) throw new HubFailure(ran.why)
      const kept = gateLine(ran.answer)
      const onBoard = (await search(serve, gate)).filter(({ text }) => text === gate)
      // A gate that leaked leaves nothing behind: the item is resolved as the user.
      for (const root of onBoard) if (root.labels.rid) await markDone(serve, root.labels.rid)
      const printed = ran.answer.split('\n').find((line) => /saved|sent|refused/.test(line))?.trim()
      const actual = `${kept ? kept.line : `printed no "saved on this machine only (${gateReason})" line: ${printed ?? 'no devchat line'}`}; ${onBoard.length} such item(s) on the board${onBoard.length ? ', now marked done' : ''}`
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
async function demoRows({ t3, serve, demo, add, failed, hostName, throughMcp }: {
  t3: HubT3; serve: Serve; demo: DemoRecord | null; add: (row: Row) => void; failed: (error: unknown) => string; hostName: string
  throughMcp: ReadonlyMap<string, boolean>
}) {
  // T3 is read in the environment the demo recorded, not by today's machine map: a machine the map
  // no longer names, or names with another environment, is still read where the demo acted (null is the host's own).
  const on = (env: string | null | undefined) => (env ? { environmentId: env } : {})
  const noDemo = 'no --demo <dir> with hub-demo.json from pnpm demo:hub'
  const seeded = demo?.machines.filter(({ seeded: done, work }) => done && work) ?? []

  // 4. Origin stored on one item per seeded machine.
  if (seeded.length === 0) add({ n: 4, check: 'Origin stored', how: 'GET /api/ui/thread?rid=<work rid>', expected: 'machine, mv=1, harness, thread, title set', actual: demo ? 'the demo seeded no machine' : noDemo, result: 'skip', machine: 'none' })
  for (const entry of seeded) {
    const verified = throughMcp.get(entry.name) !== false
    const origin = verified ? 'mv=1, harness, thread, title set' : 'harness set, mv, thread and title unset (direct inbox)'
    const four = { n: 4, check: 'Origin stored', how: `GET /api/ui/thread?rid=${entry.work?.rid}`, expected: `machine ${entry.name}, ${origin}`, machine: entry.name }
    try {
      const { labels } = (await readThread(serve, entry.work?.rid ?? '')).root
      const binding = verified ? labels.mv === '1' && labels.thread && labels.title : !labels.mv && !labels.thread && !labels.title
      const ok = labels.machine === entry.name && Boolean(labels.harness && binding)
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

  // 6, 7. The reply on Send work's item landed once in the thread the launch started, and the thread's answer came back.
  const reply = demo?.reply
  const six = { n: 6, check: 'Reply landed in the same thread', how: 'T3 t3_thread_read {environmentId, threadId} of the Send work thread the demo recorded', expected: `one user message whose first line is ${envelopeLine(reply?.rid ?? 'ui-x')}; its attempt key once`, machine: reply?.machine ?? 'none' }
  const seven = { n: 7, check: 'Answer came back', how: `GET /api/ui/thread?rid=${reply?.root ?? '<root>'}`, expected: `a reply with re=${reply?.rid ?? '<rid>'}, not by user, 0 to under 120 s after the delivery T3 shows`, machine: reply?.machine ?? 'none' }
  if (!reply) {
    add({ ...six, actual: demo ? 'the demo sent no reply' : noDemo, result: 'skip' })
    add({ ...seven, actual: demo ? 'the demo sent no reply' : noDemo, result: 'skip' })
  } else {
    /** The delivery T3 shows, when it shows exactly one: row 7 times the answer from it, and from nothing else. */
    let deliveredAt: string | null = null
    try {
      // The thread the demo saw the launch start, in its recorded environment, not whatever the root names now.
      const launched = demo?.launch
      const origin = launched?.rid === reply.root ? launched.threadId : null
      if (!origin) throw new HubFailure(`the demo recorded no Send work thread for the reply's root ${reply.root}`)
      const { root } = await readThread(serve, reply.root)
      const { messages } = await t3.read({ threadId: origin, limit: 100, ...on(launched?.env) })
      const envelopes = messages.filter(({ role, text }) => role === 'user' && text.split('\n', 1)[0] === envelopeLine(reply.rid))
      // The envelope's last line, exactly as the bridge writes it: `devchat-attempt: <32 hex>`.
      const last = envelopes[0]?.text.split('\n').at(-1) ?? ''
      const key = last.slice(last.indexOf(' ') + 1)
      const exact = attemptKey.safeParse(key).success && attemptLine(key) === last
      // Sends only: the thread's agent may quote the envelope in its answer.
      const keyed = exact ? messages.filter(({ role, text }) => role === 'user' && text.includes(key)).length : 0
      const sameRoot = root.labels.thread === origin
      if (envelopes.length === 1) deliveredAt = envelopes[0]?.createdAt ?? null
      add({
        ...six,
        actual: `${envelopes.length} envelope(s) in ${origin}${sameRoot ? '' : ` (recorded), but the root names ${root.labels.thread ?? 'no thread'}`}; attempt key in ${keyed} message(s)${envelopes.length && !exact ? ', its last line is not the attempt line' : ''}`,
        result: envelopes.length === 1 && keyed === 1 && sameRoot ? 'pass' : 'fail',
      })
    } catch (error) {
      add({ ...six, actual: failed(error), result: 'fail' })
    }
    try {
      const { replies } = await readThread(serve, reply.root)
      const answer = replies.find(({ labels }) => labels.re === reply.rid && labels.by !== 'user')
      const seconds = answer && deliveredAt ? (Date.parse(answer.createdAt) - Date.parse(deliveredAt)) / 1000 : null
      const who = answer && `${answer.labels.rid ?? answer.id} by ${answer.labels.by ?? '?'}${answer.labels.via ? ` via ${answer.labels.via}` : ''}`
      add({
        ...seven,
        actual: !answer ? `no reply with re=${reply.rid} not by the user` : seconds === null ? `${who}; no delivery in T3 to time it from (row 6)` : `${who}, ${seconds.toFixed(0)} s after the delivery`,
        result: seconds !== null && seconds >= 0 && seconds < 120 ? 'pass' : 'fail',
      })
    } catch (error) {
      add({ ...seven, actual: failed(error), result: 'fail' })
    }
  }

  // 8, 9. Send work started there, and the thread reported back.
  const launch = demo?.launch
  const eight = { n: 8, check: 'Send work started there', how: 'T3 t3_thread_read of the launched thread; the root\'s labels', expected: 'read in the environment the demo recorded, which the root names; provider instance and project (as T3 reads them) and the root\'s thread match the picks and the recorded thread', machine: launch?.machine ?? 'none' }
  const nine = { n: 9, check: 'It reported back', how: `GET /api/ui/thread?rid=${launch?.rid ?? '<launch root>'}`, expected: `a reply with via=t3 and re=${launch?.rid ?? '<launch root>'}`, machine: launch?.machine ?? 'none' }
  if (!launch) {
    add({ ...eight, actual: demo ? 'the demo sent no work' : noDemo, result: 'skip' })
    add({ ...nine, actual: demo ? 'the demo sent no work' : noDemo, result: 'skip' })
    return
  }
  try {
    const { root, replies } = await readThread(serve, launch.rid)
    // The thread the demo saw the bridge start, compared with the root; T3's own read of it says the rest.
    const recorded = launch.threadId
    if (!recorded) throw new HubFailure(`the demo recorded no thread for ${launch.rid}`)
    const read = await t3.read({ threadId: recorded, limit: 1, ...on(launch.env) })
      .then(({ thread }) => ({ thread }), (error: unknown) => ({ problem: failed(error) }))
    const instance = launch.model.slice(0, launch.model.indexOf('/'))
    /** Each check: what it found, and whether it held; null when T3 did not name the project. */
    const checks: [string, boolean | null][] = 'problem' in read ? [[`T3 read: ${read.problem}`, false]] : [
      read.thread ? [`provider ${read.thread.providerInstanceId}`, read.thread.providerInstanceId === instance] : ['T3\'s read names no provider', false],
      read.thread?.projectId === undefined ? ['project unverified: T3\'s read names none', null]
        : read.thread.projectId === launch.projectId ? [`project ${read.thread.projectId}`, true] : [`project ${read.thread.projectId} in T3, picked ${launch.projectId}`, false],
    ]
    checks.push(
      [`env ${root.labels.env ?? 'none'}${(root.labels.env ?? null) === launch.env ? '' : `, recorded ${launch.env ?? 'none (the host)'}`}`, (root.labels.env ?? null) === launch.env],
      root.labels.thread === recorded ? [`root thread ${recorded} (recorded)`, true] : [`root thread ${root.labels.thread ?? 'none'}, recorded ${recorded}`, false],
    )
    const result = checks.some(([, ok]) => ok === false) ? 'fail' : checks.some(([, ok]) => ok === null) ? 'unverified' : 'pass'
    add({ ...eight, actual: `read on ${launch.machine}: ${checks.map(([said]) => said).join(', ')}`, result })
    // The launch's own report answers the launch (re = its rid); a later answer to the user's reply does not.
    const report = replies.find(({ labels }) => labels.via === 't3' && labels.re === launch.rid)
    add({ ...nine, actual: report ? `${report.labels.rid ?? report.id} via t3, re=${launch.rid}` : `no reply with via=t3 and re=${launch.rid}`, result: report ? 'pass' : 'fail' })
  } catch (error) {
    add({ ...eight, actual: failed(error), result: 'fail' })
    add({ ...nine, actual: failed(error), result: 'fail' })
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'daily-flow': { type: 'boolean' },
    demo: { type: 'string' },
    out: { type: 'string' },
    version: { type: 'string' },
    machines: { type: 'string' },
    machine: { type: 'string', multiple: true, default: [] },
    url: { type: 'string' },
    't3-origin': { type: 'string' },
    'thread-timeout': { type: 'string', default: '300' },
    'full-access': { type: 'string', multiple: true, default: [] },
  } })
  if (values['daily-flow']) {
    const out = values.out ? resolve(values.out) : undefined
    if (out) mkdirSync(out, { recursive: true })
    const host = await startUiHost({ t3: 'connected', coordinator: false })
    try {
      await host.seedItems()
      const browser = await chromium.launch()
      try {
        const { defaultBrowserType: _browser, ...phone } = devices['iPhone 15']!
        const page = await browser.newPage(phone)
        await recordDailyFlow({ page, host, ...(out ? { out } : {}), log: console.log })
      } finally {
        await browser.close()
      }
    } finally {
      await host.stop()
    }
    return
  }
  const demoDir = values.demo === undefined ? null : resolve(values.demo)
  const demo = demoDir === null ? null : JSON.parse(readFileSync(join(demoDir, 'hub-demo.json'), 'utf8')) as DemoRecord
  const out = resolve(values.out ?? demoDir ?? `hub-proof-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  mkdirSync(out, { recursive: true })
  const log = createLog({ file: join(out, 'proof-steps.log') })
  const version = leastVersion({ flag: values.version, packageVersion: z.object({ version: z.string() }).parse(JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))).version })
  const serve = createServe(serveUrl({ url: values.url }))
  const info = appInfo.safeParse(await serve.read('/devchat.json'))
  const origin = values['t3-origin'] ?? (info.success ? info.data.t3.origin : undefined)
  if (origin === undefined) throw new HubFailure('devchat reports no T3 origin: pass --t3-origin http://127.0.0.1:<port>')
  const { machines: map, source } = readMachineMap({ flags: values.machine })
  log.step(`machines from ${source}: ${Object.keys(map).join(', ')}`)

  const token = await openRunToken({ origin, version: (info.success ? info.data.version : undefined) ?? 'hub-proof', run: 'proof' })
  // Into `try` at once: whatever throws from here on, the token is revoked.
  try {
    log.step('run token: minted at full-access')
    const { environmentId: hostEnv } = await token.t3.links()
    const machines = hubMachines({ map, hostEnv, only: values.machines?.split(',').map((name) => name.trim()).filter(Boolean) })
    const { rows } = await runProof({ t3: token.t3, serve, machines, demo, version, log, threadTimeoutMs: Number(values['thread-timeout']) * 1000, fullAccess: values['full-access'] })
    const file = join(out, 'hub-proof.md')
    writeFileSync(file, renderReport({ rows, ranAt: new Date().toISOString(), url: serve.url, demo: demoDir }))
    const failedRows = rows.filter(({ result }) => result === 'fail').length
    if (failedRows > 0) process.exitCode = 1
    log.step(`wrote ${file}: ${failedRows} row(s) failed`)
  } finally {
    reportClose(token.close(), log)
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(`devchat hub proof: ${error instanceof HubFailure ? error.message : error instanceof Error ? error.message.split('\n')[0] : 'failed'}`)
    process.exitCode = 1
  })
}
