import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { runDemo, type DemoRecord } from '../scripts/hub-demo.ts'
import {
  doctorRow, failureTests, gateLine, leastVersion, parseDoctor, renderReport, runFailureTests, runProof, versionAtLeast, type Row,
} from '../scripts/hub-proof.ts'
import { createLog, hubMachines, markDone, type HubT3, type Serve } from '../scripts/hub-run.ts'
import { envelopeLine } from '../src/shared/delivery.ts'
import type { T3Message } from '../src/server/t3-port.ts'
import { hubMap, recordWrites, startHub, type Hub } from './hub-fixture.ts'

/** `devchat doctor`'s output, as a thread pastes it back: in a fence, with the lines doctor prints. */
const doctor = ({ machine = 'laptop', plugin = '1.22.0', mcp, lanes = 'off' }: { machine?: string; plugin?: string; mcp?: string; lanes?: string } = {}) => [
  'Here is the output:',
  '```',
  'ok   config: /home/user/.config/devchat/config.json',
  'ok   mode: readwrite',
  `ok   plugin path file: version ${plugin}`,
  'ok   route here: board (example/project)',
  `ok   work lanes: ${lanes}`,
  'ok   app: devchat 1.22.0, intent contract 4, T3 connected',
  mcp ?? `ok   mcp: whoami machine ${machine}, env env-${machine}, contract 4, T3 connected`,
  'ok   sync timer: devchat-sync.timer active',
  '```',
].join('\n')

test('Row 3 reads doctor: whoami must name the machine and the plugin must be the host\'s version; a mismatch or a refusal fails, in doctor\'s words', () => {
  assert.deepEqual(doctorRow({ machine: 'laptop', answer: doctor(), hostVersion: '1.22.0' }), { actual: 'whoami machine laptop, plugin 1.22.0', result: 'pass' })
  assert.equal(parseDoctor(doctor({ lanes: 'on' })).lanes, 'on')
  // The host names the machine otherwise than its config does.
  const other = 'FAIL mcp: whoami machine desktop, env env-desktop, contract 4, T3 connected, but this machine\'s config says laptop: its writes carry desktop'
  assert.deepEqual(doctorRow({ machine: 'laptop', answer: doctor({ mcp: other }), hostVersion: '1.22.0' }), {
    actual: `whoami: ${other}; also ${other}`, result: 'fail',
  })
  // The machine check refused it: no whoami at all.
  const refused = 'FAIL mcp: the host does not know this machine (machine); writes wait in the outbox'
  assert.equal(doctorRow({ machine: 'laptop', answer: doctor({ mcp: refused }), hostVersion: '1.22.0' }).result, 'fail')
  assert.match(doctorRow({ machine: 'laptop', answer: doctor({ mcp: refused }), hostVersion: '1.22.0' }).actual, /^whoami: FAIL mcp: the host does not know this machine/)
  assert.deepEqual(doctorRow({ machine: 'laptop', answer: doctor({ plugin: '1.15.0' }), hostVersion: '1.22.0' }), { actual: 'plugin 1.15.0, host 1.22.0', result: 'fail' })
  assert.deepEqual(doctorRow({ machine: 'laptop', answer: 'I could not run it.', hostVersion: '1.22.0' }), { actual: 'the thread answered no doctor output', result: 'fail' })
})

/** The router's line when the working directory, not the session, kept the todo: the gate row 10 checks. */
const gateHeld = 'todo-9f8e: saved on this machine only (the working directory is not an allowlisted repo)'

test('Row 10 takes only the router\'s working-directory refusal; read mode, a missing session record, the board, or a work lane is not the gate holding', () => {
  assert.deepEqual(gateLine(`\`\`\`\n${gateHeld}\n\`\`\``), { rid: 'todo-9f8e', line: gateHeld })
  // Kept on the machine for another reason: the gate was never reached.
  assert.equal(gateLine('todo-1a2b: saved on this machine only (mode read)'), null)
  assert.equal(gateLine('todo-1a2b: saved on this machine only (no session record)'), null)
  assert.equal(gateLine('todo-1a2b: saved on this machine only (the session started outside an allowlisted repo)'), null)
  assert.equal(gateLine('todo-1a2b: saved to the board (work lane) through the outbox'), null)
  assert.equal(gateLine('todo-1a2b: saved to the board (example/project) through the outbox'), null)
})

test('The proof refuses the checkout\'s placeholder version unless --version names the release, and takes only x.y.z', () => {
  assert.throws(() => leastVersion({ flag: undefined, packageVersion: '0.0.0-development' }), /pass --version <x\.y\.z>/)
  assert.equal(leastVersion({ flag: '1.22.0', packageVersion: '0.0.0-development' }), '1.22.0')
  assert.equal(leastVersion({ flag: undefined, packageVersion: '1.22.0' }), '1.22.0')
  assert.throws(() => leastVersion({ flag: 'dev', packageVersion: '1.22.0' }), /--version takes x\.y\.z/)
})

test('Row 1 compares versions by number', () => {
  assert.ok(versionAtLeast('1.22.0', '1.22.0'))
  assert.ok(versionAtLeast('1.22.1', '1.22.0'))
  assert.ok(versionAtLeast('2.0.0', '1.22.0'))
  assert.ok(!versionAtLeast('1.9.9', '1.22.0'))
  assert.ok(versionAtLeast('1.22.0', '0.0.0-development'))
  assert.ok(!versionAtLeast('dev', '1.22.0'))
})

test('Row 11 runs the four failure-path tests by their exact names, and only all four passing passes', async () => {
  // Each name is a test in test/bridge.test.ts: a real run selects and passes exactly four.
  assert.deepEqual(runFailureTests(), { actual: 'offline, link expired, thread gone, lost answer: 4 of 4 passed, 0 failed', result: 'pass' })
  // A pattern that matched nothing would pass `node --test` with zero tests.
  assert.equal(runFailureTests({ run: () => ({ status: 0, stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\n' }) }).result, 'fail')
  assert.equal(runFailureTests({ run: () => ({ status: 1, stdout: 'ℹ pass 3\nℹ fail 1\n' }) }).result, 'fail')
  assert.equal(Object.keys(failureTests).length, 4)
})

test('The report renders pass, fail, and skip rows in one table, escapes cells, and lists why each skip skipped', () => {
  const rows: Row[] = [
    { n: 1, check: 'Host version and state', how: 'GET /devchat.json', expected: 'contract 4', actual: 'contract 4', result: 'pass', machine: 'studio' },
    { n: 2, check: 'Links', how: 'T3 t3_environment_links', expected: 'reachable', actual: 'laptop expired | gone\nnext', result: 'fail', machine: 'studio' },
    { n: 5, check: 'Old record', how: 'UI: Todos', expected: 'Origin not recorded', actual: 'no open todo or work item without an origin on the board', result: 'skip', machine: 'studio' },
  ]
  assert.equal(renderReport({ rows, ranAt: '2026-12-03T12:00:00.000Z', url: 'https://devchat.example.test:8443', demo: null }), [
    '# devchat hub proof',
    '',
    'Ran 2026-12-03T12:00:00.000Z against https://devchat.example.test:8443, with no demo run.',
    '',
    '| # | Check | Command or UI path | Expected | Actual | Result | Machine |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| 1 | Host version and state | GET /devchat.json | contract 4 | contract 4 | pass | studio |',
    '| 2 | Links | T3 t3_environment_links | reachable | laptop expired \\| gone next | fail | studio |',
    '| 5 | Old record | UI: Todos | Origin not recorded | no open todo or work item without an origin on the board | skip | studio |',
    '',
    '**Result:** 1 pass, 1 fail, 1 skip.',
    '',
    'Skipped:',
    '- Row 5 (studio): no open todo or work item without an origin on the board',
    '',
  ].join('\n'))
})

test('After a demo run, every row reads the app, the board, and T3 as the live proof would, and archives its own threads', async (t) => {
  const hub = await startHub(t, {
    answers: {
      'hub proof doctor desktop': doctor({ machine: 'desktop', plugin: 'dev' }),
      'hub proof doctor studio': doctor({ machine: 'studio', plugin: 'dev', lanes: 'on' }),
      'hub proof gate desktop': `\`\`\`\n${gateHeld}\n\`\`\``,
    },
  })
  const log = createLog({ quiet: true })
  // The proof's machines: the host (studio) and desktop, whose link is good; laptop's is expired.
  const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'studio'] })
  const demo = await runDemo({ t3: hub.t3, serve: hub.serve, machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50, record: (plan) => recordWrites(hub, plan) })
  const archivedByDemo = hub.archived.length
  const { rows } = await runProof({
    t3: hub.t3, serve: hub.serve, machines, demo, version: '0.0.0-development', log, threadTimeoutMs: 5000, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const by = (n: number) => rows.filter((row) => row.n === n).map(({ machine, result, actual }) => ({ machine, result, actual }))
  // The dev host serves no MCP (`mcp` absent) and reports version `dev`: both are the live host's to pass.
  assert.deepEqual(by(1), [{ machine: 'studio', result: 'fail', actual: 'contract 4, t3.state connected, mcp absent, version dev' }])
  assert.equal(by(2)[0]?.result, 'pass')
  assert.match(by(2)[0]?.actual ?? '', /^desktop reachable, expires \d{4}-/)
  assert.deepEqual(by(3), [
    { machine: 'desktop', result: 'pass', actual: 'whoami machine desktop, plugin dev' },
    { machine: 'studio', result: 'pass', actual: 'whoami machine studio, plugin dev' },
  ])
  // The dev host takes intents from inbox, not through /mcp, so the root has no `mv`: the live host's MCP sets it.
  const four = by(4)[0]
  assert.equal(four?.result, 'fail')
  assert.match(four?.actual ?? '', /^machine=desktop, mv=\(unset\), harness=claude, thread=thread-\d+, title=hub demo desktop$/)
  assert.deepEqual(by(5), [{ machine: 'studio', result: 'skip', actual: 'no open todo or work item without an origin on the board' }])
  // The reply went on Send work's item, so rows 6 and 7 read the launch's own thread on desktop.
  assert.equal(demo.reply?.root, demo.launch?.rid)
  assert.deepEqual(by(6), [{ machine: 'desktop', result: 'pass', actual: `1 envelope(s) in ${demo.launch?.threadId}; attempt key in 1 message(s)` }])
  assert.equal(by(7)[0]?.machine, 'desktop')
  assert.equal(by(7)[0]?.result, 'pass', by(7)[0]?.actual)
  assert.equal(by(8)[0]?.result, 'pass', by(8)[0]?.actual)
  assert.match(by(8)[0]?.actual ?? '', /^read on desktop: provider codex, project p-devchat, env env-desktop, root thread thread-\d+ \(recorded\)$/)
  assert.equal(by(9)[0]?.result, 'pass', by(9)[0]?.actual)
  // The gate ran on desktop, whose lanes are off, and found no such item on the board.
  assert.deepEqual(by(10), [{ machine: 'desktop', result: 'pass', actual: `${gateHeld}; 0 such item(s) on the board` }])
  assert.deepEqual(by(11), [{ machine: 'studio (local)', result: 'pass', actual: 'stubbed' }])
  // Its own threads, doctor on each machine and the gate, are archived on their machines.
  assert.deepEqual(hub.archived.slice(archivedByDemo).map(({ environmentId }) => environmentId), ['env-desktop', undefined, 'env-desktop'])
  // Without --full-access, no thread asks T3 for a runtime mode, and no row says it ran at full access.
  assert.deepEqual(hub.fake.launched.filter(({ runtimeMode }) => runtimeMode !== undefined), [])
  assert.ok(rows.every(({ how }) => !how.includes('full access')))
  assert.ok(!(await hub.serve.read(`/api/ui/search?q=${encodeURIComponent('hub proof: gate')}`) as { threads: unknown[] }).threads.length)
})

test('Without a demo run, rows 4 to 9 skip and say why; with no other machine, row 10 skips too', async (t) => {
  const hub = await startHub(t, { answers: { 'hub proof doctor studio': doctor({ machine: 'studio', plugin: 'dev' }) } })
  const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['studio'] })
  const { rows } = await runProof({
    t3: hub.t3, serve: hub.serve, machines, demo: null, version: '0.0.0-development', log: createLog({ quiet: true }), threadTimeoutMs: 5000, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const skipped = rows.filter(({ result }) => result === 'skip').map(({ n, actual }) => [n, actual])
  assert.deepEqual(skipped, [
    [4, 'no --demo <dir> with hub-demo.json from pnpm demo:hub'],
    [5, 'no open todo or work item without an origin on the board'],
    [6, 'no --demo <dir> with hub-demo.json from pnpm demo:hub'],
    [7, 'no --demo <dir> with hub-demo.json from pnpm demo:hub'],
    [8, 'no --demo <dir> with hub-demo.json from pnpm demo:hub'],
    [9, 'no --demo <dir> with hub-demo.json from pnpm demo:hub'],
    [10, 'no machine other than the host'],
  ])
})

test('A doctor thread whose run does not end in time fails row 3 with that reason, and the thread is still archived', async (t) => {
  const hub = await startHub(t)
  const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['studio'] })
  const { rows } = await runProof({
    t3: hub.t3, serve: hub.serve, machines, demo: null, version: '0.0.0-development', log: createLog({ quiet: true }), threadTimeoutMs: 200, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  assert.deepEqual(rows.filter(({ n }) => n === 3).map(({ result, actual }) => [result, actual]), [['fail', 'the thread\'s run did not end within 0 s']])
  assert.equal(hub.archived.length, 1)
})

test('Row 4 expects mv=1 only from a machine whose doctor goes through /mcp: an older plugin that posts to inbox fails row 3, not row 4', async (t) => {
  const older = doctor({ machine: 'desktop', plugin: 'dev', mcp: 'ok   app: devchat dev, intent contract 4, T3 connected' })
  const hub = await startHub(t, { answers: { 'hub proof doctor desktop': older, 'hub proof doctor studio': doctor({ machine: 'studio', plugin: 'dev' }) } })
  const log = createLog({ quiet: true })
  const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'studio'] })
  const demo = await runDemo({ t3: hub.t3, serve: hub.serve, machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: null, seedTimeoutMs: 10_000, pollMs: 50 })
  const { rows } = await runProof({
    t3: hub.t3, serve: hub.serve, machines, demo, version: '0.0.0-development', log, threadTimeoutMs: 5000, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const row = (n: number, machine: string) => rows.find((one) => one.n === n && one.machine === machine)
  assert.equal(row(3, 'desktop')?.result, 'fail')
  assert.equal(row(3, 'desktop')?.actual, 'doctor printed no mcp line')
  assert.equal(row(4, 'desktop')?.expected, 'machine desktop, no mv (its doctor shows no /mcp), harness, thread, title set')
  assert.equal(row(4, 'desktop')?.result, 'pass', row(4, 'desktop')?.actual)
})

/** Each machine's doctor, and the gate held on desktop, as the threads answer them. */
const proofAnswers = {
  'hub proof doctor desktop': doctor({ machine: 'desktop', plugin: 'dev' }),
  'hub proof doctor studio': doctor({ machine: 'studio', plugin: 'dev', lanes: 'on' }),
  'hub proof gate desktop': `\`\`\`\n${gateHeld}\n\`\`\``,
}

/** `t3` whose reads of one thread are rewritten: as T3 would answer them otherwise. */
const rewriteRead = (t3: HubT3, threadId: () => string | null | undefined, edit: (read: Awaited<ReturnType<HubT3['read']>>) => Awaited<ReturnType<HubT3['read']>>): HubT3 => ({
  ...t3, read: async (input) => {
    const read = await t3.read(input)
    return input.threadId === threadId() ? edit(read) : read
  },
})

/**
 * The demo on desktop and studio, then the proof, with what T3 or the app answers the proof changed
 * by `t3` and `serve`, and the demo's record by `record`: the rows by number.
 */
async function proveAfterDemo(t: TestContext, { answers = {}, before = async () => {}, record = () => {}, t3 = (port) => port, serve = (app) => app }: {
  answers?: Record<string, string>
  /** Runs on the board before the demo. */
  before?: (hub: Hub) => Promise<void>
  record?: (demo: DemoRecord) => void
  t3?: (port: HubT3, demo: DemoRecord, hub: Hub) => HubT3
  serve?: (app: Serve, demo: DemoRecord, hub: Hub) => Serve
} = {}) {
  const hub = await startHub(t, { answers: { ...proofAnswers, ...answers } })
  await before(hub)
  const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'studio'] })
  const log = createLog({ quiet: true })
  const demo = await runDemo({ t3: hub.t3, serve: hub.serve, machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50, record: (plan) => recordWrites(hub, plan) })
  record(demo)
  const { rows } = await runProof({
    t3: t3(hub.t3, demo, hub), serve: serve(hub.serve, demo, hub), machines, demo, version: '1.22.0', log, threadTimeoutMs: 5000, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const row = (n: number) => {
    const found = rows.find((one) => one.n === n)
    assert.ok(found, `row ${n}`)
    return found
  }
  return { hub, demo, rows, row }
}

/** The thread the demo's answer went to, as the demo recorded it: the one its Send work started. */
const originOf = (demo: DemoRecord) => demo.launch?.threadId

test('Row 8 compares the recorded launch thread with the root, and the project with T3\'s read: another thread or project fails, no project from T3 is unverified', async (t) => {
  const other = await proveAfterDemo(t, { record: (demo) => { if (demo.launch) demo.launch.threadId = 'thread-other' } })
  assert.equal(other.row(8).result, 'fail', other.row(8).actual)
  assert.match(other.row(8).actual, /root thread thread-\d+, recorded thread-other/)

  const elsewhere = await proveAfterDemo(t, {
    t3: (port, demo) => rewriteRead(port, () => demo.launch?.threadId, (read) => ({ ...read, ...(read.thread ? { thread: { ...read.thread, projectId: 'p-annoterm' } } : {}) })),
  })
  assert.equal(elsewhere.row(8).result, 'fail', elsewhere.row(8).actual)
  assert.match(elsewhere.row(8).actual, /project p-annoterm in T3, picked p-devchat/)

  const unsaid = await proveAfterDemo(t, {
    t3: (port, demo) => rewriteRead(port, () => demo.launch?.threadId, ({ thread, ...read }) => ({ ...read, ...(thread ? { thread: { title: thread.title, providerInstanceId: thread.providerInstanceId } } : {}) })),
  })
  assert.equal(unsaid.row(8).result, 'unverified', unsaid.row(8).actual)
  assert.match(unsaid.row(8).actual, /project unverified: T3's read names none/)

  // No thread fields at all: the provider is a check T3 always answers (P4), so its absence fails.
  const bare = await proveAfterDemo(t, { t3: (port, demo) => rewriteRead(port, () => demo.launch?.threadId, ({ thread: _thread, ...read }) => read) })
  assert.equal(bare.row(8).result, 'fail', bare.row(8).actual)
  assert.match(bare.row(8).actual, /T3's read names no provider/)
})

/** The origin thread's messages, rewritten for row 6. */
const rewriteOrigin = (edit: (messages: T3Message[]) => T3Message[]) => (port: HubT3, demo: DemoRecord) => rewriteRead(port, () => originOf(demo), (read) => ({ ...read, messages: edit(read.messages) }))
const isEnvelope = (demo: DemoRecord) => ({ role, text }: T3Message) => role === 'user' && text.startsWith(envelopeLine(demo.reply?.rid ?? ''))

test('Row 6 reads the Send work thread the demo recorded, and takes only the exact attempt line', async (t) => {
  // The root names another thread now than the one the demo saw the launch start.
  const moved = await proveAfterDemo(t, { record: (demo) => { if (demo.launch) demo.launch.threadId = 'thread-other' } })
  assert.equal(moved.row(6).result, 'fail', moved.row(6).actual)

  // A reply recorded on another root than the launch, as an older hub-demo.json has: nothing says which thread it went to.
  const elsewhere = await proveAfterDemo(t, { record: (demo) => { if (demo.reply) demo.reply.root = 'demo-work-1' } })
  assert.equal(elsewhere.row(6).result, 'fail', elsewhere.row(6).actual)
  assert.equal(elsewhere.row(6).actual, 'the demo recorded no Send work thread for the reply\'s root demo-work-1')

  // The key alone on the last line, with no `devchat-attempt: ` before it.
  const hex = await proveAfterDemo(t, {
    t3: (port, demo) => rewriteOrigin((messages) => messages.map((message) => (isEnvelope(demo)(message) ? { ...message, text: message.text.replace(/devchat-attempt: ([0-9a-f]{32})$/, '$1') } : message)))(port, demo),
  })
  assert.equal(hex.row(6).result, 'fail', hex.row(6).actual)
})

test('Row 7 takes an answer only 0 to under 120 s after the delivery T3 shows, and never times it from the send', async (t) => {
  /** The app's thread read with the answer to the reply moved to `seconds` after the delivery. */
  const answerAt = (seconds: number) => (app: Serve, demo: DemoRecord, hub: Hub): Serve => ({
    ...app, read: async (path) => {
      const read = await app.read(path)
      if (!path.startsWith(`/api/ui/thread?rid=${encodeURIComponent(demo.reply?.root ?? '')}`)) return read
      const delivered = hub.fake.messages(originOf(demo) ?? '').find(isEnvelope(demo))?.createdAt ?? ''
      const thread = read as { replies: { labels: Record<string, string>; createdAt: string }[] }
      return { ...thread, replies: thread.replies.map((reply) => (reply.labels.re === demo.reply?.rid ? { ...reply, createdAt: new Date(Date.parse(delivered) + seconds * 1000).toISOString() } : reply)) }
    },
  })
  for (const seconds of [-5, 120]) {
    const { row } = await proveAfterDemo(t, { serve: answerAt(seconds) })
    assert.equal(row(7).result, 'fail', `${seconds} s: ${row(7).actual}`)
  }
  const { row } = await proveAfterDemo(t, { serve: answerAt(119) })
  assert.equal(row(7).result, 'pass', row(7).actual)

  // T3 shows no delivery: row 6 finds no envelope, and row 7 has nothing to time the answer from.
  const none = await proveAfterDemo(t, { t3: (port, demo) => rewriteOrigin((messages) => messages.filter((message) => !isEnvelope(demo)(message)))(port, demo) })
  assert.equal(none.row(6).result, 'fail', none.row(6).actual)
  assert.equal(none.row(7).result, 'fail', none.row(7).actual)
  assert.match(none.row(7).actual, /no delivery in T3 to time it from/)

  // The app shows no answer to the reply under the launch item.
  const unanswered = await proveAfterDemo(t, {
    serve: (app, demo) => ({
      ...app, read: async (path) => {
        const read = await app.read(path)
        if (!path.startsWith(`/api/ui/thread?rid=${encodeURIComponent(demo.reply?.root ?? '')}`)) return read
        const thread = read as { replies: { labels: Record<string, string> }[] }
        return { ...thread, replies: thread.replies.filter(({ labels }) => labels.re !== demo.reply?.rid) }
      },
    }),
  })
  assert.equal(unanswered.row(7).result, 'fail', unanswered.row(7).actual)
  assert.match(unanswered.row(7).actual, /^no reply with re=ui-/)
})

test('Row 9 takes only the launch\'s own report: with only the answer to the user\'s reply on the board, it fails while row 7 passes', async (t) => {
  const { row } = await proveAfterDemo(t, {
    serve: (app, demo) => ({
      ...app, read: async (path) => {
        const read = await app.read(path)
        if (!path.startsWith(`/api/ui/thread?rid=${encodeURIComponent(demo.launch?.rid ?? '')}`)) return read
        const thread = read as { replies: { labels: Record<string, string> }[] }
        return { ...thread, replies: thread.replies.filter(({ labels }) => !(labels.via === 't3' && labels.re === demo.launch?.rid)) }
      },
    }),
  })
  assert.equal(row(7).result, 'pass', row(7).actual)
  assert.equal(row(9).result, 'fail', row(9).actual)
  assert.match(row(9).actual, /^no reply with via=t3 and re=ui-/)
})

test('Row 10 fails when the router kept the todo for read mode or a missing session record, and a resolved todo from an earlier run does not fail it', async (t) => {
  for (const reason of ['mode read', 'no session record']) {
    const { row } = await proveAfterDemo(t, { answers: { 'hub proof gate desktop': `todo-1a2b: saved on this machine only (${reason})` } })
    assert.equal(row(10).result, 'fail', `${reason}: ${row(10).actual}`)
  }
  // An earlier run's gate leaked and was resolved: it is still on the board, and search finds resolved roots too.
  const { row } = await proveAfterDemo(t, {
    before: async (hub) => {
      await hub.host.submit({ v: 1, by: 'desktop-claude', rid: 'gate-old', kind: 'todo', channel: 'todos', text: 'hub proof: gate x', repo: 'example/devchat' })
      await hub.host.pass()
      assert.equal(await markDone(hub.serve, 'gate-old'), 201)
      await hub.host.pass()
    },
  })
  assert.equal(row(10).result, 'pass', row(10).actual)
})

test('Row 2 needs a reachable link whose expiresAt is a time still to come', async (t) => {
  for (const expiresAt of ['', new Date(Date.now() - 60_000).toISOString()]) {
    const hub = await startHub(t, { answers: proofAnswers })
    hub.fake.setLinks([{ environmentId: 'env-desktop', label: 'desktop', status: 'reachable', access: 'full-access', expiresAt }])
    const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'studio'] })
    const { rows } = await runProof({
      t3: hub.t3, serve: hub.serve, machines, demo: null, version: '1.22.0', log: createLog({ quiet: true }), threadTimeoutMs: 5000, pollMs: 50,
      failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
    })
    assert.equal(rows.find(({ n }) => n === 2)?.result, 'fail', JSON.stringify(expiresAt))
  }
})

test('Row 8 reads T3 in the environment the demo recorded, and the root must name that one; a machine the map no longer names is still read there, never on the host', async (t) => {
  // The demo sent work to desktop while its environment was env-original; the map and the root now say env-desktop.
  const moved = await proveAfterDemo(t, { record: (demo) => { if (demo.launch) demo.launch.env = 'env-original' } })
  assert.equal(moved.row(8).result, 'fail', moved.row(8).actual)
  assert.match(moved.row(8).actual, /env env-desktop, recorded env-original/)

  // The proof runs on the host alone: desktop, where the demo acted, is not in its map.
  const hub = await startHub(t, { answers: proofAnswers })
  const log = createLog({ quiet: true })
  const demo = await runDemo({ t3: hub.t3, serve: hub.serve, machines: hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'studio'] }), model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50, record: (plan) => recordWrites(hub, plan) })
  const reads: { threadId: string; environmentId: string | undefined }[] = []
  const t3: HubT3 = { ...hub.t3, read: (input) => { reads.push({ threadId: input.threadId, environmentId: input.environmentId }); return hub.t3.read(input) } }
  const { rows } = await runProof({
    t3, serve: hub.serve, machines: hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['studio'] }), demo, version: '1.22.0', log, threadTimeoutMs: 5000, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const row = (n: number) => rows.find((one) => one.n === n)
  assert.equal(row(8)?.result, 'pass', row(8)?.actual)
  assert.equal(row(6)?.result, 'pass', row(6)?.actual)
  // Row 6 and row 8 each read the launch's thread, both in desktop's recorded environment.
  assert.equal(originOf(demo), demo.launch?.threadId)
  assert.deepEqual(reads.filter((read) => read.threadId === demo.launch?.threadId).map(({ environmentId }) => environmentId), ['env-desktop', 'env-desktop'])
})

// desktop, first by name, offers no project (its T3 project has no repo), or its lookup throws, as a timeout does.
for (const desktop of ['no project', 'a lookup that throws'] as const) {
test(`Row 10 runs on the first readwrite machine with its lanes off that has a project Send work offers, after one with ${desktop}`, async (t) => {
  const hub = await startHub(t, {
    answers: {
      'hub proof doctor desktop': doctor({ machine: 'desktop', plugin: 'dev' }),
      'hub proof doctor laptop': doctor({ machine: 'laptop', plugin: 'dev' }),
      'hub proof gate laptop': `\`\`\`\n${gateHeld}\n\`\`\``,
    },
  })
  // laptop, linked, has a project Send work offers.
  hub.fake.setProjects([{ projectId: 'p-scratch', title: 'scratch' }], 'env-desktop')
  hub.fake.setProjects([{ projectId: 'p-devchat', title: 'devchat', repository: { canonicalKey: 'github.com/example/devchat', owner: 'example', name: 'devchat' } }], 'env-laptop')
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString()
  const links = ['desktop', 'laptop'].map((label) => ({ environmentId: `env-${label}`, label, status: 'reachable', access: 'full-access', expiresAt }) as const)
  hub.host.setLinks([...links])
  hub.fake.setLinks([...links])
  const serve = desktop === 'no project' ? hub.serve : {
    ...hub.serve,
    get: (path: string) => path.includes('/send-work/projects?machine=desktop') ? Promise.reject(new Error('timed out')) : hub.serve.get(path),
  }
  const { rows } = await runProof({
    t3: hub.t3, serve, machines: hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'laptop'] }), demo: null, version: '1.22.0', log: createLog({ quiet: true }), threadTimeoutMs: 5000, pollMs: 50,
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const ten = rows.find(({ n }) => n === 10)
  assert.deepEqual(ten && { machine: ten.machine, result: ten.result }, { machine: 'laptop', result: 'pass' }, ten?.actual)
  assert.deepEqual(hub.fake.launched.filter(({ title }) => title.startsWith('hub proof gate')).map(({ environmentId, projectId }) => ({ environmentId, projectId })), [{ environmentId: 'env-laptop', projectId: 'p-devchat' }])
})
}

test('--full-access runs that machine\'s row 3 and row 10 threads at full access, told to run devchat outside the sandbox, and the rows say so; other threads launch as before', async (t) => {
  const hub = await startHub(t, { answers: proofAnswers })
  const machines = hubMachines({ map: hubMap, hostEnv: 'env-host', only: ['desktop', 'studio'] })
  const { rows } = await runProof({
    t3: hub.t3, serve: hub.serve, machines, demo: null, version: '1.22.0', log: createLog({ quiet: true }), threadTimeoutMs: 5000, pollMs: 50, fullAccess: ['desktop'],
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  })
  const launches = hub.fake.launched.map(({ title, runtimeMode, message }) => ({ title, runtimeMode, outside: message.includes('outside the sandbox') }))
  assert.deepEqual(launches, [
    { title: 'hub proof doctor desktop', runtimeMode: 'full-access', outside: true },
    { title: 'hub proof doctor studio', runtimeMode: undefined, outside: false },
    { title: 'hub proof gate desktop', runtimeMode: 'full-access', outside: true },
  ])
  const how = (n: number, machine: string) => rows.find((row) => row.n === n && row.machine === machine)?.how ?? ''
  const note = ', at full access on desktop: its Claude sandbox blocks devchat\'s state folder and network'
  assert.ok(how(3, 'desktop').endsWith(note), how(3, 'desktop'))
  assert.ok(how(10, 'desktop').endsWith(note), how(10, 'desktop'))
  assert.ok(!how(3, 'studio').includes('full access'), how(3, 'studio'))
  assert.equal(rows.find((row) => row.n === 10)?.result, 'pass')

  // A name that is not one of the run's machines is refused before any thread starts: a typo must not run sandboxed unnoticed.
  const other = await startHub(t, { answers: proofAnswers })
  await assert.rejects(runProof({
    t3: other.t3, serve: other.serve, machines, demo: null, version: '1.22.0', log: createLog({ quiet: true }), threadTimeoutMs: 5000, pollMs: 50, fullAccess: ['laptop'],
    failureTests: () => ({ actual: 'stubbed', result: 'pass' }),
  }), /--full-access names laptop, not one of this run's machines \(desktop, studio\)/)
  assert.deepEqual(other.fake.launched, [])
})
