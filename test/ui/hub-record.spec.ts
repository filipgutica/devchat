import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordDemo } from '../../scripts/hub-record.ts'
import { createLog, createServe, openRoots, readThread, sleep } from '../../scripts/hub-run.ts'
import type { UiHost } from '../../scripts/ui-host.ts'
import { envelopeLine } from '../../src/shared/delivery.ts'
import { expect, test } from './fixtures.ts'

// The hub demo's recording (scripts/hub-record.ts) of Send work and the reply on its item, in its own
// phone-size Chromium, over the seed's in-memory T3: desktop is online with repos. Passes run only when a test runs them.
test.use({ hostOptions: { t3: 'connected' } })

// Its own text: the seed already has a Send work item with the demo's.
const task = 'Report the HEAD commit of this repo, then ask whether to report the branch, for the recording spec.'
const reply = 'Yes, report the branch, for the recording spec.'
const devchat = { projectId: 'p-devchat', repository: { canonicalKey: 'github.com/example/devchat', owner: 'example', name: 'devchat' } }

/** Records only Send work to desktop's example/devchat, and the reply on it; each wait on the host takes at most `waitMs`. */
async function recordLaunch(host: UiHost, waitMs: number, log = createLog({ quiet: true })) {
  const out = await mkdtemp(join(tmpdir(), 'devchat-hub-record-'))
  const recording = recordDemo({
    url: host.url.replace(/\/$/, ''), out, browser: 'chromium', log, todos: [],
    launch: { machine: 'desktop', repo: 'example/devchat', projectId: 'p-devchat', model: 'codex/gpt-6.2-sol', text: task, reply },
    waits: { started: waitMs, reported: waitMs, delivered: waitMs, answered: waitMs },
  }).finally(() => rm(out, { recursive: true, force: true }))
  return { recording, log }
}

/** The launch root, once the recording's write reached the board. */
async function launchRoot(host: UiHost) {
  const serve = createServe(host.url)
  for (;;) {
    const root = (await openRoots(serve, 'work')).find(({ text }) => text === task)
    if (root?.labels.rid) return root.labels.rid
    await sleep(100)
  }
}

/** The thread's agent answers the turn `runId` is, its run ends, and the app mirrors the answer. */
async function answerTurn(host: UiHost, threadId: string, runId: string | undefined, text: string) {
  expect(runId).toBeTruthy()
  host.t3?.post(threadId, 'assistant', text, { runId: runId ?? '' })
  host.t3?.setRun(runId ?? '', 'completed')
  await host.pass()
  await host.pass()
}

/** As the host's app and T3 would: the bridge starts the thread, its agent reports with a question, and the app mirrors the report. */
async function startAndAnswer(host: UiHost) {
  await host.pass()
  const threadId = host.t3?.launched.find(({ message }) => message.includes(task))?.threadId ?? ''
  await answerTurn(host, threadId, host.t3?.messages(threadId)[0]?.runId, 'HEAD is abc1234. Shall I also report the branch?')
  return threadId
}

/** The user's reply under the launch root, once the recording wrote it; then the bridge delivers it to the thread, which answers. */
async function deliverAndAnswer(host: UiHost, rid: string, threadId: string) {
  const serve = createServe(host.url)
  for (;;) {
    const written = (await readThread(serve, rid)).replies.find(({ text, labels }) => text === reply && labels.by === 'user')
    if (written?.labels.rid) {
      await host.pass()
      const envelope = host.t3?.messages(threadId).find(({ text }) => text.startsWith(envelopeLine(written.labels.rid ?? '')))
      await answerTurn(host, threadId, envelope?.runId, 'The branch is main.')
      return written
    }
    await sleep(100)
  }
}

test('The recording picks the repo by its project, when T3\'s title for it differs from the repo, and replies on the item once its report is back', async ({ host }) => {
  test.setTimeout(120_000)
  await host.seed()
  // The select then reads "example/devchat (devchat app)".
  host.t3?.setProjects([{ ...devchat, title: 'devchat app' }], 'env-desktop')
  const before = host.t3?.launched.length ?? 0
  const { recording, log } = await recordLaunch(host, 30_000)
  const rid = await launchRoot(host)
  const threadId = await startAndAnswer(host)
  const written = await deliverAndAnswer(host, rid, threadId)
  const result = await recording
  expect(result.problems, log.lines.join('\n')).toEqual([])
  expect(result.launch).toMatchObject({ rid, started: true, reported: true })
  expect(host.t3?.launched.slice(before)).toEqual([expect.objectContaining({ projectId: 'p-devchat', environmentId: 'env-desktop' })])
  // The reply went on the launch item, after its report came back, and the thread's answer to it came back too.
  expect(result.reply).toMatchObject({ rid: written.labels.rid, delivered: true, answered: true })
  const { replies } = await readThread(createServe(host.url), rid)
  const report = replies.find(({ labels }) => labels.re === rid && labels.via === 't3')
  expect(Date.parse(written.createdAt)).toBeGreaterThan(Date.parse(report?.createdAt ?? ''))
  expect(replies.some(({ labels }) => labels.re === written.labels.rid && labels.via === 't3')).toBe(true)
})

test('A step log that stops taking lines after the launch still hands back the launch rid', async ({ host }) => {
  test.setTimeout(120_000)
  await host.seed()
  const log = createLog({ quiet: true })
  const write = log.step
  // The disk fills as the launch is logged: every line from there on throws, the step's own catch included.
  let full = false
  log.step = (text) => {
    full ||= text.startsWith('record: launch ')
    if (full) throw new Error('ENOSPC: no space left on device, write')
    write(text)
  }
  const { recording } = await recordLaunch(host, 5_000, log)
  const rid = await launchRoot(host)
  const result = await recording
  expect(result.launch?.rid).toBe(rid)
  expect(result.problems).toContainEqual(expect.stringMatching(/^the recording stopped: ENOSPC/))
})
