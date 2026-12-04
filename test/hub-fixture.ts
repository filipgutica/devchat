import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { questionText, todoText, workText } from '../scripts/hub-demo.ts'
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
 * it is in `todoOnly` (a thread that stopped part way). Machines in `directInbox` use the older
 * path straight to the board. A thread whose title
 * `answers` names answers its first message with that text and ends its run, as the proof's threads do.
 */
export async function startHub(t: TestContext, { silent = [], todoOnly = [], answers = {}, directInbox = [] }: {
  silent?: string[]; todoOnly?: string[]; answers?: Record<string, string>; directInbox?: string[]
} = {}) {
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
        const submitRoot = directInbox.includes(machine) ? host.submit : host.submitVerified
        const { thread: _thread, ...origin } = base
        await submitRoot({ ...origin, rid: `demo-todo-${at}`, kind: 'item', channel: 'work', text: todoText(machine) })
        if (!todoOnly.includes(machine)) {
          await submitRoot({ ...base, rid: `demo-work-${at}`, kind: 'work', channel: 'work', text: workText(machine) })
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
 * The recording's writes, as the page makes them through the UI route: Send work, then, once the
 * thread's report (which ends with its question) is mirrored back, the user's reply on that item.
 * Between them, as the host's app and the thread would: the bridge starts the launch and delivers the
 * reply to the same thread, the thread's agent answers each turn, and the app mirrors both answers.
 */
export async function recordWrites(hub: Hub, plan: Omit<RecordPlan, 'url' | 'out' | 'browser' | 'log'>): Promise<RecordResult> {
  assert.ok(plan.launch)
  const rid = (body: unknown) => (typeof body === 'object' && body !== null && 'rid' in body && typeof body.rid === 'string' ? body.rid : '')
  const launchSentAt = new Date().toISOString()
  const launch = await hub.serve.write({ kind: 'launch', rid: uiWriteRid(), machine: plan.launch.machine, project: plan.launch.projectId, model: plan.launch.model, text: plan.launch.text })
  assert.equal(launch.status, 201)
  await hub.host.pass()
  const launchRid = rid(launch.json)
  const launched = (await readThread(hub.serve, launchRid)).root.labels.thread ?? ''
  await answerTurn(hub, launched, hub.fake.messages(launched)[0]?.runId, 'HEAD is abc1234. Shall I also report the branch?')
  // The reply goes only once the launch item reads Answered: the report is on the board.
  assert.ok((await readThread(hub.serve, launchRid)).replies.some(({ labels }) => labels.via === 't3'), 'the report is mirrored before the reply')
  const replySentAt = new Date().toISOString()
  const reply = await hub.serve.write({ kind: 'answer', rid: uiWriteRid(), root: launchRid, text: plan.launch.reply })
  assert.equal(reply.status, 201)
  await hub.host.pass()
  const replyRid = rid(reply.json)
  const envelope = hub.fake.messages(launched).find(({ text }) => text.startsWith(envelopeLine(replyRid)))
  await answerTurn(hub, launched, envelope?.runId, 'The branch is main.')
  return {
    video: join(hub.out, 'hub-demo.webm'), problems: [],
    launch: { rid: launchRid, sentAt: launchSentAt, started: true, reported: true },
    reply: { rid: replyRid, sentAt: replySentAt, delivered: true, answered: true },
  }
}

/** The thread's agent answers the turn `runId` is, its run ends, and the app mirrors the answer. */
async function answerTurn(hub: Hub, threadId: string, runId: string | undefined, text: string) {
  assert.ok(runId, `a run in ${threadId}`)
  hub.fake.post(threadId, 'assistant', text, { runId })
  hub.fake.setRun(runId, 'completed')
  await hub.host.pass()
  await hub.host.pass()
}
