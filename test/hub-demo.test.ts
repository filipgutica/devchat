import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { demoFailed, launchModel, launchText, runDemo, todoText, workText, type DemoRecord } from '../scripts/hub-demo.ts'
import { createLog, HubFailure, readThread, type Serve } from '../scripts/hub-run.ts'
import { recordWrites, startHub, type Hub } from './hub-fixture.ts'

/** The recording's reply to the question the Send work thread's report ends with. */
const reply = 'Yes, report the branch.'

/** laptop's link reachable again, with its own repo, so Send work offers two machines other than the host. */
function linkLaptop(hub: Hub) {
  const links = [
    { environmentId: 'env-desktop', label: 'desktop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
    { environmentId: 'env-laptop', label: 'laptop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
  ] as const
  hub.host.setLinks([...links])
  hub.fake.setLinks([...links])
  hub.fake.setProjects([{ projectId: 'p-annoterm', title: 'annoterm', repository: { canonicalKey: 'github.com/example/annoterm', owner: 'example', name: 'annoterm' } }], 'env-laptop')
}

test('The demo seeds each machine it can, reports the others with the reason, records, marks every item done through the UI, and archives its threads', async (t) => {
  const hub = await startHub(t)
  const log = createLog({ quiet: true })
  const demo = await runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50,
    async record(plan) {
      assert.deepEqual(plan.todos, [{ machine: 'desktop', repo: 'example/devchat', text: todoText('desktop') }])
      assert.deepEqual(plan.launch, { machine: 'desktop', repo: 'example/devchat', projectId: 'p-devchat', model: launchModel, text: launchText, reply })
      return recordWrites(hub, plan)
    },
  })

  const saved = JSON.parse(await readFile(join(hub.out, 'hub-demo.json'), 'utf8')) as DemoRecord
  assert.deepEqual(saved, demo)
  const desktop = demo.machines.find(({ name }) => name === 'desktop')
  const desktopThread = desktop?.thread?.threadId ?? ''
  assert.deepEqual(demo.machines.map(({ name, env, host, seeded, reason }) => ({ name, env, host, seeded, reason })), [
    { name: 'desktop', env: 'env-desktop', host: false, seeded: true, reason: undefined },
    { name: 'laptop', env: 'env-laptop', host: false, seeded: false, reason: 'Send work offers no project there: the host\'s link to the machine expired' },
    // The host's own machine is named with no environment, as the bridge sends to it.
    { name: 'studio', env: null, host: true, seeded: false, reason: 'no T3 project with a repo devchat can show (P10)' },
  ])
  assert.deepEqual(desktop?.todo, { rid: 'demo-todo-1', repo: 'example/devchat', originThread: desktopThread })
  assert.deepEqual(desktop?.work, { rid: 'demo-work-1', repo: 'example/devchat', originThread: desktopThread })
  // The reply went on Send work's item, to the thread the launch started.
  assert.deepEqual(demo.reply && { ...demo.reply, rid: '', sentAt: '' }, { machine: 'desktop', root: demo.launch?.rid, rid: '', sentAt: '', delivered: true, answered: true })
  assert.match(demo.reply?.rid ?? '', /^ui-/)
  assert.equal(demo.launch?.projectId, 'p-devchat')
  assert.ok(demo.launch?.threadId, 'the launch root names the thread the bridge started')
  // The demo thread went to desktop with its environment; only desktop had a project to start one in.
  assert.deepEqual(hub.fake.launched.filter(({ title }) => title.startsWith('hub demo')).map(({ environmentId, model }) => ({ environmentId, model })),
    [{ environmentId: 'env-desktop', model: 'claudeAgent/claude-opus-5-5' }])

  // Every root the run made is done, by the user: the todo, the work item whose question is still open, and the launch root.
  assert.deepEqual(demo.cleanup?.done, ['demo-todo-1', 'demo-work-1', demo.launch?.rid])
  for (const rid of demo.cleanup?.done ?? []) {
    const { root } = await readThread(hub.serve, rid)
    assert.equal(root.labels.status, 'done', rid)
  }
  assert.deepEqual(hub.archived, [
    { threadId: desktopThread, environmentId: 'env-desktop' },
    { threadId: demo.launch?.threadId, environmentId: 'env-desktop' },
  ])
  assert.deepEqual(demo.cleanup?.problems, [])
  assert.equal(demoFailed(demo), false)
})

test('A machine whose items never reach the board is not seeded once the wait runs out, which names what is missing; the run goes on', async (t) => {
  const hub = await startHub(t, { silent: ['desktop'] })
  const log = createLog({ quiet: true })
  const demo = await runDemo({ t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: null, seedTimeoutMs: 300, pollMs: 50 })
  const desktop = demo.machines.find(({ name }) => name === 'desktop')
  assert.equal(desktop?.seeded, false)
  assert.match(desktop?.reason ?? '', /^the board showed no todo or open question from it within 0 s/)
  assert.ok(log.lines.some((line) => line.endsWith('the board still misses:')))
  assert.ok(log.lines.some((line) => line.endsWith(`- desktop: the todo "${todoText('desktop')}"`)))
  assert.ok(log.lines.some((line) => line.endsWith(`- desktop: the open question on "${workText('desktop')}"`)))
  // Nothing reached the board, so nothing is marked done; the thread the run started is archived all the same.
  assert.deepEqual(demo.cleanup?.done, [])
  assert.deepEqual(hub.archived, [{ threadId: desktop?.thread?.threadId, environmentId: 'env-desktop' }])
})

test('A recording that fails, and a machine that made only its todo, still leave every item the run made done and its threads archived', async (t) => {
  const hub = await startHub(t, { todoOnly: ['desktop'] })
  const log = createLog({ quiet: true })
  const demo = await runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'webkit', seedTimeoutMs: 300, pollMs: 50,
    record: async () => { throw new Error('browserType.launch: Host system is missing dependencies to run browsers.') },
  })
  const desktop = demo.machines.find(({ name }) => name === 'desktop')
  assert.equal(desktop?.seeded, false)
  assert.match(desktop?.reason ?? '', /^the board showed no open question from it within/)
  // No machine was seeded, so the recording ran with nothing to answer, and failed.
  assert.deepEqual(demo.recording, { video: null, problems: ['the recording failed: browserType.launch: Host system is missing dependencies to run browsers.'] })
  assert.deepEqual(demo.cleanup?.done, ['demo-todo-1'])
  assert.equal((await readThread(hub.serve, 'demo-todo-1')).root.labels.status, 'done')
  assert.deepEqual(hub.archived, [{ threadId: desktop?.thread?.threadId, environmentId: 'env-desktop' }])
  // The failed recording fails the run: `pnpm demo:hub` exits 1.
  assert.equal(demoFailed(demo), true)
})

test('A read that throws part way through seeding still marks done what the run made and archives the threads it started', async (t) => {
  const hub = await startHub(t)
  const log = createLog({ quiet: true })
  // desktop is seeded first; then the app stops answering, at laptop's project list.
  const serve: Serve = {
    ...hub.serve,
    get: (path) => (path.includes('machine=laptop') ? Promise.reject(new HubFailure('GET /api/ui/send-work/projects through the app did not answer')) : hub.serve.get(path)),
  }
  await assert.rejects(runDemo({ t3: hub.t3, serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: null, seedTimeoutMs: 10_000, pollMs: 50 }),
    { message: 'GET /api/ui/send-work/projects through the app did not answer' })
  const desktopThread = hub.fake.launched.find(({ title }) => title === 'hub demo desktop')?.threadId
  assert.ok(desktopThread)
  assert.deepEqual(hub.archived, [{ threadId: desktopThread, environmentId: 'env-desktop' }])
  for (const rid of ['demo-todo-1', 'demo-work-1']) assert.equal((await readThread(hub.serve, rid)).root.labels.status, 'done', rid)
  const saved = JSON.parse(await readFile(join(hub.out, 'hub-demo.json'), 'utf8')) as DemoRecord
  assert.deepEqual(saved.cleanup, { done: ['demo-todo-1', 'demo-work-1'], archived: [desktopThread], problems: [] })
})

test('A step log that fails right after the recording keeps the launch rid: the launch root is done and its thread archived', async (t) => {
  const hub = await startHub(t)
  const log = createLog({ quiet: true })
  const write = log.step
  // The disk fills as the recording's problem is logged.
  log.step = (text) => {
    if (text.startsWith('record: 2.')) throw new Error('ENOSPC: no space left on device, write')
    write(text)
  }
  let launchRid = ''
  await assert.rejects(runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50,
    async record(plan) {
      const recorded = await recordWrites(hub, plan)
      launchRid = recorded.launch?.rid ?? ''
      return { ...recorded, problems: ['2. Send work to desktop: the thread did not report back in time'] }
    },
  }), /ENOSPC/)
  assert.match(launchRid, /^ui-/)
  const launched = await readThread(hub.serve, launchRid)
  assert.equal(launched.root.labels.status, 'done')
  assert.ok(hub.archived.some(({ threadId }) => threadId === launched.root.labels.thread), JSON.stringify(hub.archived))
})

test('A cleanup search that fails is a problem that fails the run, and the roots the run kept are still done', async (t) => {
  const hub = await startHub(t)
  const log = createLog({ quiet: true })
  const serve: Serve = {
    ...hub.serve,
    read: (path) => (path.startsWith('/api/ui/search') ? Promise.reject(new HubFailure('GET /api/ui/search answered HTTP 502')) : hub.serve.read(path)),
  }
  const demo = await runDemo({ t3: hub.t3, serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: null, seedTimeoutMs: 10_000, pollMs: 50 })
  assert.deepEqual(demo.cleanup?.done, ['demo-todo-1', 'demo-work-1'])
  assert.deepEqual(demo.cleanup?.problems, ['could not search the board for items that came late; resolve any "hub demo:" item left open in the UI'])
  // `pnpm demo:hub` exits 1 on it.
  assert.equal(demoFailed(demo), true)
})

test('With no machine other than the host seeded, the demo still replies: on Send work\'s item, once its report is back, to the thread the launch started', async (t) => {
  // desktop's plugin writes nothing (read mode, P10), and the host has no project: no machine is seeded.
  const hub = await startHub(t, { silent: ['desktop'] })
  const log = createLog({ quiet: true })
  const demo = await runDemo({ t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 300, pollMs: 50, record: (plan) => recordWrites(hub, plan) })
  assert.deepEqual(demo.machines.filter(({ seeded }) => seeded), [])
  assert.equal(demo.launch?.machine, 'desktop')
  assert.equal(demo.reply?.machine, 'desktop')
  assert.equal(demo.reply?.root, demo.launch?.rid)
  assert.deepEqual([demo.reply?.delivered, demo.reply?.answered], [true, true])
  // The reply reached the launch's own thread, and its answer came back under the launch item.
  const { root, replies } = await readThread(hub.serve, demo.launch?.rid ?? '')
  assert.equal(root.labels.thread, demo.launch?.threadId)
  assert.ok(replies.some(({ labels }) => labels.re === demo.reply?.rid && labels.via === 't3'), JSON.stringify(replies.map(({ labels }) => labels)))
  assert.deepEqual(demo.recording?.problems, [])
})

test('Send work goes to the first machine other than the host by name, or to the one --launch-machine names; an unknown machine or the host is refused before any thread starts', async (t) => {
  const run = async (launchMachine?: string) => {
    const hub = await startHub(t)
    linkLaptop(hub)
    const demo = await runDemo({
      t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log: createLog({ quiet: true }), browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50,
      record: (plan) => recordWrites(hub, plan), ...(launchMachine === undefined ? {} : { launchMachine }),
    })
    return { hub, demo }
  }
  const first = await run()
  assert.deepEqual([first.demo.launch?.machine, first.demo.launch?.env, first.demo.reply?.machine], ['desktop', 'env-desktop', 'desktop'])
  const named = await run('laptop')
  assert.deepEqual([named.demo.launch?.machine, named.demo.launch?.env, named.demo.launch?.projectId, named.demo.reply?.machine], ['laptop', 'env-laptop', 'p-annoterm', 'laptop'])
  assert.equal(named.demo.reply?.root, named.demo.launch?.rid)

  for (const [name, refusal] of [['nowhere', /--launch-machine names nowhere, not one of this run's machines \(desktop, laptop, studio\)/], ['studio', /--launch-machine names studio, the host: Send work goes to another machine/]] as const) {
    const hub = await startHub(t)
    await assert.rejects(runDemo({ t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log: createLog({ quiet: true }), browser: null, seedTimeoutMs: 300, pollMs: 50, launchMachine: name }),
      (error: unknown) => error instanceof HubFailure && refusal.test(error.message))
    assert.deepEqual(hub.fake.launched, [], name)
  }
})

test('A machine --launch-machine names that cannot take Send work, such as one whose link expired, fails the demo with its reason', async (t) => {
  const hub = await startHub(t)
  const demo = await runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log: createLog({ quiet: true }), browser: 'chromium', seedTimeoutMs: 300, pollMs: 50,
    // A recording given no Send work records nothing and meets no problem of its own.
    record: async () => ({ video: null, problems: [] }), launchMachine: 'laptop',
  })
  assert.equal(demo.launch, undefined)
  assert.equal(demo.reply, undefined)
  assert.deepEqual(demo.recording?.problems.map((problem) => problem.split(': ')[0]), ['--launch-machine laptop cannot take Send work'])
  assert.equal(demoFailed(demo), true)
})
