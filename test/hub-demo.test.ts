import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { launchModel, launchText, questionText, runDemo, todoText, workText, type DemoRecord } from '../scripts/hub-demo.ts'
import { createLog, createServe, hubMachines, readThread, uiWriteRid, type HubT3 } from '../scripts/hub-run.ts'
import { startUiHost } from '../scripts/ui-host.ts'

const day = 24 * 60 * 60 * 1000
const map = { desktop: 'env-desktop', laptop: 'env-laptop', studio: 'env-host' }

/**
 * The dev host (scripts/ui-host.ts): the real app, UI route, board, and bridge, over the in-memory T3,
 * with the hub's machines: desktop online with repos, laptop's link expired, studio the host with no
 * repo. Each `hub demo <machine>` thread the demo starts posts the three intents its agent would,
 * from that machine, unless the machine is `silent` (a plugin in `read` mode, P10).
 */
async function startHub(t: TestContext, { silent = [] as string[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'devchat-hub-demo-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const host = await startUiHost({ directory, t3: 'connected' })
  t.after(host.stop)
  const fake = host.t3
  assert.ok(fake)
  host.setLinks([
    { environmentId: 'env-desktop', label: 'desktop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 30 * day).toISOString() },
    { environmentId: 'env-laptop', label: 'laptop', status: 'expired', access: 'full-access', expiresAt: new Date(Date.now() - day).toISOString() },
  ])
  fake.setProjects([{ projectId: 'p-devchat', title: 'devchat', repository: { canonicalKey: 'github.com/example/devchat', owner: 'example', name: 'devchat' } }], 'env-desktop')
  fake.setProjects([{ projectId: 'p-notes', title: 'notes' }])
  const archived: { threadId: string; environmentId: string | undefined }[] = []
  let n = 0
  const t3: HubT3 = {
    ...fake.port,
    async launch(input) {
      const launched = await fake.port.launch(input)
      const machine = Object.entries(map).find(([, env]) => env === (input.environmentId ?? 'env-host'))?.[0] ?? '?'
      if (input.title === `hub demo ${machine}` && !silent.includes(machine)) {
        const at = ++n
        const base = { v: 1, by: `${machine}-claude`, repo: 'example/devchat', machine, harness: 'claude', thread: launched.threadId } as const
        await host.submit({ ...base, rid: `demo-todo-${at}`, kind: 'todo', channel: 'todos', text: todoText(machine) })
        await host.submit({ ...base, rid: `demo-work-${at}`, kind: 'work', channel: 'work', text: workText(machine) })
        await host.submit({ v: 1, by: `${machine}-claude`, rid: `demo-ask-${at}`, kind: 'ask', root: `demo-work-${at}`, text: questionText })
        await host.pass()
      }
      return launched
    },
    async archive({ threadId, environmentId }) {
      archived.push({ threadId, environmentId })
    },
  }
  const out = await mkdtemp(join(tmpdir(), 'devchat-hub-demo-out-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  const serve = createServe(host.url)
  const machines = hubMachines({ map, hostEnv: 'env-host' })
  return { host, fake, t3, archived, out, serve, machines }
}

test('The demo seeds each machine it can, reports the others with the reason, records, marks every item done through the UI, and archives its threads', async (t) => {
  const hub = await startHub(t)
  const log = createLog({ quiet: true })
  const demo = await runDemo({
    t3: hub.t3, serve: hub.serve, machines: hub.machines, model: 'claudeAgent/claude-opus-5-5', out: hub.out, log, browser: 'chromium', seedTimeoutMs: 10_000, pollMs: 50,
    // The recording's writes, as the page makes them through the UI route: the answer, then Send work.
    async record(plan) {
      assert.deepEqual(plan.todos, [{ machine: 'desktop', repo: 'example/devchat', text: todoText('desktop') }])
      assert.deepEqual(plan.reply, { machine: 'desktop', repo: 'example/devchat', root: 'demo-work-1', text: questionText })
      assert.deepEqual(plan.launch, { machine: 'desktop', repo: 'example/devchat', model: launchModel, text: launchText })
      const work = await readThread(hub.serve, 'demo-work-1')
      const ask = work.replies.find(({ labels }) => labels.kind === 'ask')
      const answer = await hub.serve.write({ kind: 'answer', rid: uiWriteRid(), root: 'demo-work-1', re: ask?.labels.rid ?? '', text: 'Use B.' })
      assert.equal(answer.status, 201)
      const launch = await hub.serve.write({ kind: 'launch', rid: uiWriteRid(), machine: 'desktop', project: 'p-devchat', model: launchModel, text: launchText })
      assert.equal(launch.status, 201)
      await hub.host.pass()
      const rid = (rid: unknown) => (typeof rid === 'object' && rid !== null && 'rid' in rid && typeof rid.rid === 'string' ? rid.rid : '')
      const at = new Date().toISOString()
      return {
        video: join(hub.out, 'hub-demo.webm'), problems: [],
        reply: { rid: rid(answer.json), sentAt: at, delivered: true, answered: true },
        launch: { rid: rid(launch.json), sentAt: at, started: true, reported: true },
      }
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
