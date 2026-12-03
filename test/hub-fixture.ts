import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { launchModel, launchText, questionText, todoText, workText } from '../scripts/hub-demo.ts'
import type { RecordPlan, RecordResult } from '../scripts/hub-record.ts'
import { createServe, hubMachines, readThread, uiWriteRid, type HubT3 } from '../scripts/hub-run.ts'
import { startUiHost } from '../scripts/ui-host.ts'
import { envelopeLine } from '../src/shared/delivery.ts'

/** Test helpers for the hub scripts: a dev host with the hub's machines, and the recording's writes. */

const day = 24 * 60 * 60 * 1000
export const hubMap = { desktop: 'env-desktop', laptop: 'env-laptop', studio: 'env-host' }

/**
 * The dev host (scripts/ui-host.ts): the real app, UI route, board, and bridge, over the in-memory T3,
 * with the hub's machines: desktop online with repos, laptop's link expired, studio the host with no
 * repo. Each `hub demo <machine>` thread the run starts posts the three intents its agent would, from
 * that machine, unless the machine is `silent` (a plugin in `read` mode, P10), or only the todo when
 * it is in `todoOnly` (a thread that stopped part way). A thread whose title
 * `answers` names answers its first message with that text and ends its run, as the proof's threads do.
 */
export async function startHub(t: TestContext, { silent = [], todoOnly = [], answers = {} }: { silent?: string[]; todoOnly?: string[]; answers?: Record<string, string> } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'devchat-hub-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const host = await startUiHost({ directory, t3: 'connected' })
  t.after(host.stop)
  const fake = host.t3
  assert.ok(fake)
  const links = [
    { environmentId: 'env-desktop', label: 'desktop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 30 * day).toISOString() },
    { environmentId: 'env-laptop', label: 'laptop', status: 'expired', access: 'full-access', expiresAt: new Date(Date.now() - day).toISOString() },
  ] as const
  // The links as the app's bridge reads them, and as the run's own token does.
  host.setLinks([...links])
  fake.setLinks([...links])
  fake.setProjects([{ projectId: 'p-devchat', title: 'devchat', repository: { canonicalKey: 'github.com/example/devchat', owner: 'example', name: 'devchat' } }], 'env-desktop')
  fake.setProjects([{ projectId: 'p-notes', title: 'notes' }])
  const archived: { threadId: string; environmentId: string | undefined }[] = []
  let n = 0
  const t3: HubT3 = {
    ...fake.port,
    async launch(input) {
      const launched = await fake.port.launch(input)
      const machine = Object.entries(hubMap).find(([, env]) => env === (input.environmentId ?? 'env-host'))?.[0] ?? '?'
      if (input.title === `hub demo ${machine}` && !silent.includes(machine)) {
        const at = ++n
        const base = { v: 1, by: `${machine}-claude`, repo: 'example/devchat', machine, harness: 'claude', thread: launched.threadId } as const
        await host.submit({ ...base, rid: `demo-todo-${at}`, kind: 'todo', channel: 'todos', text: todoText(machine) })
        if (!todoOnly.includes(machine)) {
          await host.submit({ ...base, rid: `demo-work-${at}`, kind: 'work', channel: 'work', text: workText(machine) })
          await host.submit({ v: 1, by: `${machine}-claude`, rid: `demo-ask-${at}`, kind: 'ask', root: `demo-work-${at}`, text: questionText })
        }
        await host.pass()
      }
      const answer = answers[input.title]
      if (answer !== undefined && launched.runId) {
        fake.post(launched.threadId, 'assistant', answer, { runId: launched.runId })
        fake.setRun(launched.runId, 'completed')
      }
      return launched
    },
    async archive({ threadId, environmentId }) {
      archived.push({ threadId, environmentId })
    },
  }
  const out = await mkdtemp(join(tmpdir(), 'devchat-hub-out-'))
  t.after(() => rm(out, { recursive: true, force: true }))
  const serve = createServe(host.url)
  return { host, fake, t3, archived, out, serve, machines: hubMachines({ map: hubMap, hostEnv: 'env-host' }) }
}
export type Hub = Awaited<ReturnType<typeof startHub>>

/**
 * The recording's writes, as the page makes them through the UI route: the answer "Use B." to the
 * question, then Send work. Then, as the host's app and the threads would: the bridge delivers the
 * answer and starts the launch, each thread answers its turn, and the app mirrors both answers.
 */
export async function recordWrites(hub: Hub, plan: Omit<RecordPlan, 'url' | 'out' | 'browser' | 'log'>): Promise<RecordResult> {
  assert.ok(plan.reply && plan.launch)
  const ask = (await readThread(hub.serve, plan.reply.root)).replies.find(({ labels }) => labels.kind === 'ask')
  const sentAt = new Date().toISOString()
  const answer = await hub.serve.write({ kind: 'answer', rid: uiWriteRid(), root: plan.reply.root, re: ask?.labels.rid ?? '', text: 'Use B.' })
  assert.equal(answer.status, 201)
  const launch = await hub.serve.write({ kind: 'launch', rid: uiWriteRid(), machine: plan.launch.machine, project: plan.launch.projectId, model: launchModel, text: launchText })
  assert.equal(launch.status, 201)
  await hub.host.pass()
  const rid = (body: unknown) => (typeof body === 'object' && body !== null && 'rid' in body && typeof body.rid === 'string' ? body.rid : '')
  const [replyRid, launchRid] = [rid(answer.json), rid(launch.json)]
  // Each thread's agent answers the turn the devchat message started.
  const origin = (await readThread(hub.serve, plan.reply.root)).root.labels.thread ?? ''
  const envelope = hub.fake.messages(origin).find(({ text }) => text.startsWith(envelopeLine(replyRid)))
  const launched = (await readThread(hub.serve, launchRid)).root.labels.thread ?? ''
  const first = hub.fake.messages(launched)[0]
  for (const [threadId, runId, text] of [[origin, envelope?.runId, 'Going with B.'], [launched, first?.runId, 'Thread ID and HEAD abc1234.']] as const) {
    assert.ok(runId, `a run in ${threadId}`)
    hub.fake.post(threadId, 'assistant', text, { runId })
    hub.fake.setRun(runId, 'completed')
  }
  await hub.host.pass()
  await hub.host.pass()
  return {
    video: join(hub.out, 'hub-demo.webm'), problems: [],
    reply: { rid: replyRid, sentAt, delivered: true, answered: true },
    launch: { rid: launchRid, sentAt, started: true, reported: true },
  }
}
