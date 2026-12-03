import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordDemo } from '../../scripts/hub-record.ts'
import { createLog, createServe, openRoots, sleep } from '../../scripts/hub-run.ts'
import type { UiHost } from '../../scripts/ui-host.ts'
import { expect, test } from './fixtures.ts'

// The hub demo's recording (scripts/hub-record.ts) of Send work, in its own phone-size Chromium, over
// the seed's in-memory T3: desktop is online with repos. Passes run only when a test runs them.
test.use({ hostOptions: { t3: 'connected' } })

// Its own text: the seed already has a Send work item with the demo's.
const task = 'Reply with the HEAD commit of this repo, for the recording spec.'
const devchat = { projectId: 'p-devchat', repository: { canonicalKey: 'github.com/example/devchat', owner: 'example', name: 'devchat' } }

/** Records only Send work to desktop's example/devchat; each wait on the host takes at most `waitMs`. */
async function recordLaunch(host: UiHost, waitMs: number, log = createLog({ quiet: true })) {
  const out = await mkdtemp(join(tmpdir(), 'devchat-hub-record-'))
  const recording = recordDemo({
    url: host.url.replace(/\/$/, ''), out, browser: 'chromium', log, todos: [],
    launch: { machine: 'desktop', repo: 'example/devchat', projectId: 'p-devchat', model: 'codex/gpt-6.2-sol', text: task },
    waits: { started: waitMs, reported: waitMs },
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

/** As the host's app and T3 would: the bridge starts the thread, its agent answers, and the app mirrors the answer. */
async function startAndAnswer(host: UiHost) {
  await host.pass()
  const threadId = host.t3?.launched.find(({ title }) => title === task)?.threadId ?? ''
  const runId = host.t3?.messages(threadId)[0]?.runId
  expect(runId).toBeTruthy()
  host.t3?.post(threadId, 'assistant', 'thread-1 at abc1234.', { runId: runId ?? '' })
  host.t3?.setRun(runId ?? '', 'completed')
  await host.pass()
  await host.pass()
}

test('The recording picks the repo by its project, when T3\'s title for it differs from the repo', async ({ host }) => {
  test.setTimeout(120_000)
  await host.seed()
  // The select then reads "example/devchat (devchat app)".
  host.t3?.setProjects([{ ...devchat, title: 'devchat app' }], 'env-desktop')
  const before = host.t3?.launched.length ?? 0
  const { recording, log } = await recordLaunch(host, 30_000)
  const rid = await launchRoot(host)
  await startAndAnswer(host)
  const result = await recording
  expect(result.problems, log.lines.join('\n')).toEqual([])
  expect(result.launch).toMatchObject({ rid, started: true, reported: true })
  expect(host.t3?.launched.slice(before)).toEqual([expect.objectContaining({ projectId: 'p-devchat', environmentId: 'env-desktop' })])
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
