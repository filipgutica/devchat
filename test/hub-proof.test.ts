import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runDemo } from '../scripts/hub-demo.ts'
import {
  doctorRow, failureTests, gateLine, gateText, parseDoctor, renderReport, runFailureTests, runProof, versionAtLeast, type Row,
} from '../scripts/hub-proof.ts'
import { createLog, hubMachines } from '../scripts/hub-run.ts'
import { hubMap, recordWrites, startHub } from './hub-fixture.ts'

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

test('Row 10 takes only the router\'s "saved on this machine only" line; the board or a work lane is not the gate holding', () => {
  assert.deepEqual(gateLine('```\ntodo-1a2b: saved on this machine only (not a git repo)\n```'), { rid: 'todo-1a2b', line: 'todo-1a2b: saved on this machine only (not a git repo)' })
  assert.equal(gateLine('todo-1a2b: saved to the board (work lane) through the outbox'), null)
  assert.equal(gateLine('todo-1a2b: saved to the board (example/project) through the outbox'), null)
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
      'hub proof gate desktop': `\`\`\`\ntodo-9f8e: saved on this machine only (not a git repo)\n\`\`\``,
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
  assert.equal(by(6)[0]?.result, 'pass', by(6)[0]?.actual)
  assert.match(by(6)[0]?.actual ?? '', /^1 envelope\(s\) in thread-\d+; attempt key in 1 message\(s\)$/)
  assert.equal(by(7)[0]?.result, 'pass', by(7)[0]?.actual)
  assert.equal(by(8)[0]?.result, 'pass', by(8)[0]?.actual)
  assert.match(by(8)[0]?.actual ?? '', /^read on desktop: provider codex, project p-devchat, env env-desktop, root thread thread-\d+$/)
  assert.equal(by(9)[0]?.result, 'pass', by(9)[0]?.actual)
  // The gate ran on desktop, whose lanes are off, and found no such item on the board.
  assert.deepEqual(by(10), [{ machine: 'desktop', result: 'pass', actual: 'todo-9f8e: saved on this machine only (not a git repo); 0 such item(s) on the board' }])
  assert.deepEqual(by(11), [{ machine: 'studio (local)', result: 'pass', actual: 'stubbed' }])
  // Its own threads, doctor on each machine and the gate, are archived on their machines.
  assert.deepEqual(hub.archived.slice(archivedByDemo).map(({ environmentId }) => environmentId), ['env-desktop', undefined, 'env-desktop'])
  assert.ok(!(await hub.serve.read(`/api/ui/search?q=${encodeURIComponent(gateText)}`) as { threads: unknown[] }).threads.length)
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
