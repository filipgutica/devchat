import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { demoFailed, launchModel, launchText, questionText, runDemo, todoText, workText, type DemoRecord } from '../scripts/hub-demo.ts'
import { createLog, HubFailure, readThread, type Serve } from '../scripts/hub-run.ts'
import { recordWrites, startHub } from './hub-fixture.ts'

test('The demo seeds each machine it can, reports the others with the reason, records, marks every item done through the UI, and archives its threads', async (t) => {
  const hub = await startHub(t)
  const log = createLog({ quiet: true })
  const demo = await runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50,
    async record(plan) {
      assert.deepEqual(plan.todos, [{ machine: 'desktop', repo: 'example/devchat', text: todoText('desktop') }])
      assert.deepEqual(plan.reply, { machine: 'desktop', repo: 'example/devchat', root: 'demo-work-1', text: questionText })
      assert.deepEqual(plan.launch, { machine: 'desktop', repo: 'example/devchat', projectId: 'p-devchat', model: launchModel, text: launchText })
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
  assert.equal(demo.reply?.root, 'demo-work-1')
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
    if (text.startsWith('record: 4.')) throw new Error('ENOSPC: no space left on device, write')
    write(text)
  }
  let launchRid = ''
  await assert.rejects(runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50,
    async record(plan) {
      const recorded = await recordWrites(hub, plan)
      launchRid = recorded.launch?.rid ?? ''
      return { ...recorded, problems: ['4. Send work to desktop: the thread did not report back in time'] }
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
