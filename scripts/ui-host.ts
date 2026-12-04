import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { board } from '@vercel/board'
import { setupBoard } from '../src/host/grants.ts'
import { createApp } from '../src/server/app.ts'
import { createBridge, cutoverFileOf } from '../src/server/bridge.ts'
import { createOriginFill } from '../src/server/origins.ts'
import { createSendWork } from '../src/server/send-work.ts'
import { approvalCode, T3ConnectError } from '../src/server/t3-mcp.ts'
import { T3Error, type T3Link } from '../src/server/t3-port.ts'
import { guardReason } from '../src/server/guard.ts'
import { createPush, type PushSend } from '../src/server/push.ts'
import { createStateWriter } from '../src/server/writer.ts'
import { seedLegacyTodo } from '../src/testing/legacy-todo.ts'
import type { Intent } from '../src/shared/layout.ts'
import { createT3Fake, startBoardServer } from '../src/testing/index.ts'

type UiHostOptions = {
  /** The address the front server listens on: loopback, or the Tailscale address with `--serve`. */
  bind?: string
  port?: number
  /** The name the browser uses for this host; the app answers only this `Host`, and `loopbackAliases`. */
  host?: string
  /** Other loopback names the app answers too, such as `localhost` beside `127.0.0.1`; `pnpm dev` sets it. */
  loopbackAliases?: string[]
  login?: string
  allowlist?: string[]
  /** Without it the app has no text guard and refuses every write (503). */
  guard?: boolean
  /** Run an ingest pass this often and after each UI write, as the host's app does; off when unset. */
  ingestEvery?: number
  /**
   * A coordinator over an in-memory T3 (no real T3): each pass runs the bridge after the writer, and
   * `/devchat.json` reports its state. `not-connected` fails every T3 call, and `mode-denied` every
   * call as a thread above the token's level does; `expiring` is connected with a token that ends in 2
   * days; `unanswered` is a status check T3 does not answer, with a token that is still good. An
   * approval code in the UI connects it again. Off when unset.
   */
  t3?: T3Seed
  /**
   * With `t3`, whether the bridge has a coordinator thread, as the host's `coordinator` setting gives
   * it: without one, as the hub runs, a message whose root names no thread goes nowhere. On by default.
   */
  coordinator?: boolean
  /**
   * Push on (§14), over a sender that only records each push: nothing reaches a push service. Each
   * pass then runs push after the writer, and the Needs you view offers Turn on notifications. Off when unset.
   */
  push?: boolean
  /** Where the board keeps its data; inside the repository by default, so nothing lands in a system temp folder. */
  directory?: string
}

export type T3Seed = 'connected' | 'not-connected' | 'mode-denied' | 'expiring' | 'unanswered'
const day = 24 * 60 * 60 * 1000

/** A reply no browser accepts: two different lengths for one body. */
const brokenReply = 'HTTP/1.1 201 Created\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n'
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shell = join(repoRoot, 'dist', 'ui')

/**
 * A local devchat host for development and the UI tests: a real `vb serve` with devchat's grants,
 * the state writer, and the app with its UI route and built shell, behind a front server that
 * stands in for `tailscale serve`. Like `tailscale serve`, the front server sets the tailnet login
 * and forwards the browser's `Host`. It has no TLS, so it also stands in for the HTTPS origin: for a
 * request whose `Origin` is exactly its own http origin, it forwards `Origin: https://<host>`, and
 * `Sec-Fetch-Site: same-origin` when the browser sent none (browsers send it only to a secure
 * context, which a plain-http tailnet address is not). Any other request passes through unchanged,
 * so the app's checks still refuse it.
 */
export async function startUiHost({
  bind = '127.0.0.1', port = 0, host = '127.0.0.1', login = 'user@example.com', allowlist = ['example'],
  guard = true, ingestEvery, t3, coordinator: coordinatorOn = true, push: pushOn = false, directory = join(repoRoot, '.board', 'ui-host'), loopbackAliases = [],
}: UiHostOptions = {}) {
  await mkdir(directory, { recursive: true })
  const server = await startBoardServer({ directory })
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), login, () => {})
  const stateDir = await mkdtemp(join(directory, 'app-'))
  // The seed's machines, so a root from any gets `env`, and with `t3` its thread's title and its answers' delivery.
  // `studio` is the host itself, whose T3 has no project devchat may show (P10).
  const machines: Record<string, string> = { desktop: 'env-desktop', laptop: 'env-laptop', server: 'env-server', studio: 'env-host' }
  const writer = createStateWriter({ settings: { allowlist, machines }, stateFile: join(stateDir, 'app-state.json') })
  // The coordinator: one T3 thread a day, as S2.2 will start it with the brief.
  const fake = createT3Fake()
  /** What every T3 call fails with, until the UI connects again. */
  let failing = t3 === 'not-connected' || t3 === 'mode-denied' ? t3 : t3 === 'unanswered' ? 'not-connected' : null
  fake.failAll(failing)
  /** A thread the seed starts itself, as an earlier day's coordinator thread: T3 takes it whatever the bridge meets. */
  const seedThread = async (title: string, clientRequestId: string) => {
    fake.failAll(null)
    try {
      return (await fake.port.launch({ title, projectId: 'dev', model: 'dev', message: 'dev', clientRequestId })).threadId
    } finally {
      fake.failAll(failing)
    }
  }
  /** When the seed's token ends: in 2 days when `expiring`, else in 20. */
  let expiresAt = new Date(Date.now() + (t3 === 'expiring' ? 2 : 20) * day).toISOString()
  const coordinator = new Map<string, string>()
  /** The seed's stand-in for an older coordinator thread, which the seed then deletes or has refuse every send. */
  let goneThread: string | undefined
  /** Threads that stay readable but refuse every send, as a T3 thread whose permissions changed. */
  const refusing = new Set<string>()
  /** Threads where every send and read times out, so a check of an earlier send never finishes. */
  const stalled = new Set<string>()
  /** Launches T3 performs whose answer is then lost, by `clientRequestId`: Send work reads Start uncertain. */
  const lostLaunches = new Set<string>()
  /** Launches T3 refuses every time, by `clientRequestId`, since the machine's provider does not offer the model. */
  const unofferedModels = new Set<string>()
  /** The machines the host's T3 links to, which `seed` sets. */
  let links: T3Link[] = []
  const t3Port: typeof fake.port = {
    ...fake.port,
    async send(input) {
      if (refusing.has(input.threadId)) throw new T3Error('permission denied for this thread', { kind: 'definite' })
      if (stalled.has(input.threadId)) throw new T3Error('the send timed out', { kind: 'uncertain' })
      return fake.port.send(input)
    },
    async read(input) {
      if (stalled.has(input.threadId)) throw new T3Error('the read timed out', { kind: 'uncertain' })
      return fake.port.read(input)
    },
    async launch(input) {
      if (unofferedModels.has(input.clientRequestId)) throw new T3Error('T3 refused the launch: the model is not available on that machine', { kind: 'definite', reason: 'model-unavailable' })
      const launched = await fake.port.launch(input)
      // Once: Send again then gets T3's answer, which names the same thread (one token session).
      if (lostLaunches.delete(input.clientRequestId)) throw new T3Error('the answer was lost', { kind: 'uncertain' })
      return launched
    },
    // Apart from the fake's queued failures, which the seed aims at one send each: every run that
    // has an answer for another machine lists the links first.
    async links() {
      if (failing !== null) throw new T3Error('T3 refused the call', { kind: 'definite', state: failing })
      return { environmentId: 'env-host', links }
    },
    async status() {
      // As the T3 client reports a ping T3 does not answer: not connected, the token kept.
      if (t3 === 'unanswered' && failing !== null) return { state: 'not-connected', expiresAt, reason: 'unanswered' }
      return { ...await fake.port.status(), expiresAt }
    },
  }
  /** The UI's approval: any well-formed code connects the in-memory T3 again, with a 30-day token. */
  const connect = async (code: string) => {
    if (!approvalCode.safeParse(code).success) throw new T3ConnectError('code')
    failing = null
    fake.failAll(null)
    expiresAt = new Date(Date.now() + 30 * day).toISOString()
    return { expiresAt }
  }
  /** Each push the app sent, by the subscription's endpoint, with its text. */
  const pushes: { endpoint: string; text: string }[] = []
  const send: PushSend = async ({ subscription, text }) => {
    pushes.push({ endpoint: subscription.endpoint, text })
    return 201
  }
  const push = await createPush({ enabled: pushOn, file: join(stateDir, 'push.json'), send })
  const bridgeStateFile = join(stateDir, 'bridge-state.json')
  /** How far the bridge's clock runs from the real one: the seed sends one delivery a day early, so its watch has run out. */
  let clockShift = 0
  /** With `t3`, Send work: the seed's machines, their links, and each machine's projects in the fake. */
  const sendWork = t3 ? createSendWork({ t3: t3Port, settings: { machines, allowlist } }) : undefined
  const bridge = t3 && createBridge({
    t3: t3Port,
    stateFile: bridgeStateFile,
    now: () => new Date(Date.now() + clockShift),
    // A thread's answer comes back through the writer, as on the host (hub plan §3.3).
    mirror: { write: writer.mirror, allowlist },
    machines,
    ...(sendWork ? { itemLaunch: { check: sendWork.check, serialize: writer.serialize, allowlist } } : {}),
    ...(coordinatorOn ? {
      async coordinatorThread(date: string) {
        if (goneThread) return goneThread
        const thread = coordinator.get(date) ?? await seedThread(`devchat coordinator ${date}`, `coordinator@${date}`)
        coordinator.set(date, thread)
        return thread
      },
    } : {}),
  })
  /** With `t3`, the origin fill: a root's title and harness from its T3 thread, once the token works. */
  const origins = t3 && createOriginFill({ t3: t3Port, machines, serialize: writer.serialize })

  // The front server listens first: the app's route needs its port, which is the page's origin.
  const front = createServer((req, res) => void forward(req, res))
  front.listen(port, bind)
  await once(front, 'listening')
  const frontPort = (front.address() as AddressInfo).port
  const authority = `${host}:${frontPort}`
  /** Every `Host` the app takes, so a page at any of them gets its stand-in HTTPS origin. */
  const authorities = [host, ...loopbackAliases].map((name) => `${name}:${frontPort}`)

  let timer: NodeJS.Timeout | undefined
  // Passes run one at a time, each the writer's, then push, then the bridge's and the origin fill's, as the host's app loop runs them.
  let passes: Promise<unknown> = Promise.resolve()
  const pass = () => {
    const run = passes.then(async () => {
      await writer.pass()
      await push.run()
      await bridge?.run()
      if (bridge && origins && bridge.status().state === 'connected') await origins.run()
    })
    passes = run.catch(() => {})
    return run
  }
  const wake = () => {
    if (ingestEvery === undefined) return
    clearTimeout(timer)
    void pass().catch((error: unknown) => console.error('devchat dev: ingest pass failed:', error))
      .finally(() => { timer = setTimeout(wake, ingestEvery) })
  }
  const app = createApp({
    version: 'dev', shell, writerStats: writer.stats, push, ...(bridge ? { t3: { status: bridge.status, access: 'auto', origin: 'http://127.0.0.1:37915' } } : {}),
    ui: {
      settings: { login, host, httpsPort: frontPort, allowlist }, guard: guard ? guardReason : undefined, writer, onWrite: wake, loopbackAliases,
      ...(bridge ? { bridge, t3: { status: bridge.status, access: 'auto' as const, connect } } : {}),
      ...(sendWork ? { sendWork } : {}),
    },
  })
  // As the host's app does, the bridge's cutover comes before the app takes a write.
  await bridge?.cutover()
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  const appPort = (app.address() as AddressInfo).port
  wake()

  let reachable = true
  let dropNext = false
  /** The body of every UI write the front server forwarded, in order. */
  const writes: string[] = []

  function upstreamHeaders(req: IncomingMessage): IncomingHttpHeaders {
    const headers: IncomingHttpHeaders = { ...req.headers, 'tailscale-user-login': login }
    const page = req.headers.host
    if (page !== undefined && authorities.includes(page) && req.headers.origin === `http://${page}`) {
      headers.origin = `https://${page}`
      headers['sec-fetch-site'] ??= 'same-origin'
    }
    return headers
  }

  async function forward(req: IncomingMessage, res: ServerResponse) {
    // Unreachable: the connection drops, as it does when the host is down.
    if (!reachable) return void req.socket.destroy()
    // Node keeps only the first of several Host lines, so forwarding would hide the others from the
    // app's one-Host check: refuse here, before any Origin or Sec-Fetch-Site rewrite.
    if (req.headersDistinct.host?.length !== 1) {
      return void res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'wrong host' }))
    }
    const isWrite = req.method === 'POST' && req.url === '/api/ui/posts'
    const chunks: Buffer[] = []
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (isWrite) writes.push(body.toString('utf8'))
    const drop = isWrite && dropNext
    if (drop) dropNext = false
    const upstream = request({ host: '127.0.0.1', port: appPort, method: req.method, path: req.url, headers: upstreamHeaders(req) }, (answer) => {
      // A lost answer: the app finished the write, and the browser gets a reply it must reject, so
      // fetch fails as on a dropped connection. An empty reply would not do: a browser silently
      // resends the request after one, and the page never sees the failure.
      if (drop) return void answer.resume().on('end', () => req.socket.end(brokenReply))
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end())
    upstream.end(body)
  }

  /** Posts an agent's intent in `inbox`, as the tailnet login; a pass applies it. */
  async function submit(intent: Intent) {
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: 'inbox', text: JSON.stringify(intent), id: intent.rid } })
    if (response.status !== 201) throw new Error(`inbox post failed: ${response.status} ${response.body}`)
  }

  /** Seeds a root through the writer as if MCP already verified its machine. */
  async function submitVerified(intent: Extract<Intent, { kind: 'item' | 'work' | 'start' }> & { machine: string }) {
    const decision = await writer.post({ intent, machine: intent.machine })
    if ('refused' in decision) throw new Error(`the seed's verified write was refused: ${decision.refused}`)
  }

  /**
   * Four work items from T3 threads on desktop, each with a question the user answered, so the
   * bridge delivers each answer and watches its turn (hub plan §3.5): one sent a day early, whose
   * watch ran out with no answer; one whose turn waits behind a turn already running; one whose turn
   * completes, so the app mirrors its final message; and one whose turn fails.
   */
  async function seedWatches() {
    const agent = { v: 1, by: 'desktop-codex', machine: 'desktop', harness: 'codex', repo: 'example/devchat' } as const
    const items = [
      { n: 21, thread: '1f4c8a2e-7b3d-4e9a-8c51-6d2e0b7f3a14', title: 'Check how long a board restore takes', ask: 'Time the restore on the old drive too?', answer: 'Yes, both drives.' },
      { n: 22, thread: '2a5d9b3f-8c4e-4fab-9d62-7e3f1c8a4b25', title: 'Upgrade the board to Board 0.57', ask: 'Upgrade now, or after the release?', answer: 'After the release.' },
      { n: 23, thread: '3b6eac40-9d5f-40bc-ae73-8f402d9b5c36', title: 'Fix the flaky push test', ask: 'Wait for the subscription write in the test?', answer: 'Yes, wait for it.' },
      { n: 24, thread: '4c7fbd51-ae60-41cd-bf84-90513eac6d47', title: 'Trim the export size', ask: 'Drop the deleted posts from the export?', answer: 'Keep them, but compress.' },
    ]
    const rid = (n: number) => `ui-00000000-0000-4000-8000-0000000000${n}`
    for (const { n, thread, title, ask } of items) {
      fake.addThread({ threadId: thread, title, providerInstanceId: 'codex', environmentId: 'env-desktop' })
      await submitVerified({ ...agent, rid: `seed-work-${n}`, kind: 'work', channel: 'work', text: title, thread })
      await submit({ v: 1, by: agent.by, rid: `seed-ask-${n}`, kind: 'ask', root: `seed-work-${n}`, text: ask })
    }
    await pass()
    const [old, busy, done, failed] = items
    if (!old || !busy || !done || !failed) return
    // Sent a day early: the next pass finds its watch over, with no answer.
    clockShift = -day
    await writer.writeUser({ kind: 'answer', rid: rid(old.n), root: `seed-work-${old.n}`, re: `seed-ask-${old.n}`, text: old.answer })
    await pass()
    clockShift = 0
    // A turn already running in the thread, so the delivery's waits behind it.
    await fake.port.send({ threadId: busy.thread, environmentId: 'env-desktop', message: 'Run the release checks first.', clientRequestId: 'seed-busy' })
    for (const { n, answer } of [busy, done, failed]) {
      await writer.writeUser({ kind: 'answer', rid: rid(n), root: `seed-work-${n}`, re: `seed-ask-${n}`, text: answer })
    }
    await pass()
    const runOf = (thread: string) => fake.runs(thread).at(-1)?.runId ?? ''
    fake.post(done.thread, 'assistant', 'The push test now waits for the subscription write before it checks the push. It passed 50 runs in a row; the fix is in example/devchat#14.', { runId: runOf(done.thread) })
    fake.setRun(runOf(done.thread), 'completed')
    fake.post(failed.thread, 'assistant', 'Compressing the export…', { runId: runOf(failed.thread) })
    fake.setRun(runOf(failed.thread), 'failed')
    // One pass sees the turn complete; the next, after a writer pass, mirrors its final message.
    await pass()
    await pass()
  }

  /**
   * Send work (hub plan §3.4, §3.5): the projects on each machine, so the sheet shows desktop with
   * repos, studio (the host) with none, laptop's link expired, and server offline; a work item started on desktop
   * whose first turn reported back; one whose launch answer was lost (Start uncertain); one T3
   * refuses, since desktop's provider does not offer the model; and a reply
   * whose thread is gone, which offers Start a new thread with this.
   */
  async function seedSendWork() {
    if (!sendWork) return
    fake.setProjects([
      { projectId: 'p-devchat', title: 'devchat', repository: { canonicalKey: 'github.com/example/devchat', owner: 'example', name: 'devchat' } },
      { projectId: 'p-annoterm', title: 'annoterm', repository: { canonicalKey: 'github.com/example/annoterm', owner: 'example', name: 'annoterm' } },
      { projectId: 'p-tools', title: 'tools', repository: { canonicalKey: 'github.com/other/tools', owner: 'other', name: 'tools' } },
    ], 'env-desktop')
    // The host's own T3 has a folder with no git repo, so Send work offers no repo there.
    fake.setProjects([{ projectId: 'p-notes', title: 'notes' }])
    const launch = async (n: number, text: string) => {
      const write = { kind: 'launch' as const, rid: `ui-00000000-0000-4000-8000-0000000000${n}`, machine: 'desktop', project: 'p-devchat', model: 'codex/gpt-6.2-sol', text }
      const result = await writer.launch(write, () => sendWork.check(write))
      if ('refused' in result) throw new Error(`the seed's launch was refused: ${result.refused}`)
      return write.rid
    }
    await launch(31, 'Reply with your thread ID and this repo\'s HEAD commit.')
    await pass()
    const threadId = fake.launched.at(-1)?.threadId ?? ''
    const runId = fake.runs(threadId)[0]?.runId ?? ''
    fake.post(threadId, 'assistant', `Thread ${threadId}. HEAD is f3216ee, "feat: mirror a T3 thread's answer onto the board (#41)".`, { runId })
    fake.setRun(runId, 'completed')
    await pass()
    await pass()
    lostLaunches.add(await launch(32, 'Bump Board to 0.57 and run the board tests.'))
    await pass()
    unofferedModels.add(await launch(34, 'Profile the board read on a slow phone.'))
    await pass()
    // A work item whose thread was deleted before the user's answer reached it.
    fake.addThread({ threadId: '5d8a0c62-bf71-42de-a395-a1624fbd7e58', title: 'Tidy the export folder', providerInstanceId: 'claudeAgent', environmentId: 'env-desktop' })
    await submitVerified({ v: 1, by: 'desktop-claude', rid: 'seed-work-33', kind: 'work', channel: 'work', text: 'Tidy the export folder', repo: 'example/devchat', machine: 'desktop', harness: 'claude', thread: '5d8a0c62-bf71-42de-a395-a1624fbd7e58' })
    await submit({ v: 1, by: 'desktop-claude', rid: 'seed-ask-33', kind: 'ask', root: 'seed-work-33', text: 'Delete exports older than 90 days?' })
    await pass()
    fake.removeThread('5d8a0c62-bf71-42de-a395-a1624fbd7e58')
    await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000033', root: 'seed-work-33', re: 'seed-ask-33', text: 'Yes, and keep the newest ten whatever their age.' })
    await pass()
  }

  return {
    url: `http://${authority}/`,
    /** The page's address at each name the app takes. */
    urls: authorities.map((name) => `http://${name}/`),
    writes,
    /** The in-memory T3 behind the bridge, when `t3` is set: a test can fail its calls or read what it got. */
    t3: bridge ? fake : undefined,
    /** Sets the machines the host's T3 links to, as `seed` does, for a test that seeds its own items. */
    setLinks: (list: T3Link[]) => { links = list },
    /** Every push the app sent, when `push` is on. */
    pushes,
    /** The board's owner, to read what the app wrote, or to write a post as an earlier app did. */
    owner: board(),
    pass,
    /** Posts an agent's intent in `inbox`, as the tailnet login; a pass applies it. */
    submit,
    submitVerified,
    seedLegacyTodo: (todo: Extract<Intent, { kind: 'todo' }>) => {
      const env = todo.machine !== undefined && Object.hasOwn(machines, todo.machine) ? machines[todo.machine] : undefined
      return seedLegacyTodo({ board: board(), todo, ...(env ? { env, verified: todo.thread !== undefined } : {}) })
    },
    /**
     * Sample items, as agents and the user would make them: open, blocked, and answered work items,
     * todos in #global and a project channel, among them the user's own, a long one, a resolved todo, every
     * origin line a root shows, a root from before the machine map (no `env`) and one with no thread, each
     * with a reply from before this release first ran, and a queued message whose question the user answered with 👍. Repos are under the `example` owner. With `t3`, the messages also
     * show each delivery line: one saved before the bridge was on (first enable leaves it unsent),
     * one whose coordinator thread is gone, one T3 took whose thread then went before the bridge
     * could confirm it, one T3 refuses (paused, with Stop trying), one the user stopped trying, one
     * whose send timed out (Delivery uncertain, with Send again and Stop trying), one sent again whose check of the
     * earlier send keeps timing out (checking, with Stop trying), and the rest
     * sent to the coordinator, one with its reply. Answers in work threads go to each root's own T3
     * thread (hub plan §3.5): one delivered on desktop, one waiting while the host's link to laptop
     * has expired, and one waiting while server is offline; and on desktop, as the bridge watches
     * each turn, one whose turn waits behind another, one answered with the turn's final message,
     * which the app mirrored, one whose turn failed, and one with no answer after 24 hours.
     */
    async seed() {
      // Two work items in #global with the user's reply from before this release first ran. One is from
      // a T3 thread on desktop, written before the host had a machine map (release 1.4.0): its root has
      // `machine` and `thread` but no `env`. The map spells the machine name in another case.
      // The bridge sends to it through the map now, but never sends that old reply ("Not sent: … Send it
      // again."). The other names no thread, so the writer saves the answer on the board.
      const oldThread = '6e2f9a14-3b7c-4d81-9a5e-0c4b7d2f8e61'
      fake.addThread({ threadId: oldThread, title: 'Restore the board backup to the old drive', providerInstanceId: 'claudeAgent', environmentId: 'env-desktop' })
      await this.owner.post('work', {
        id: 'app:seed-work-41', text: 'Restore last week\'s board backup to the old drive',
        labels: { by: 'desktop-claude', rid: 'seed-work-41', machine: 'Desktop', harness: 'claude', thread: oldThread },
      })
      await this.submit({ v: 1, by: 'desktop-claude', rid: 'seed-ask-41', kind: 'ask', root: 'seed-work-41', text: 'Did the restore finish?' })
      await this.submit({ v: 1, by: 'laptop-claude', rid: 'seed-work-42', kind: 'work', channel: 'work', text: 'Swap the backup drive', machine: 'laptop' })
      await this.submit({ v: 1, by: 'laptop-claude', rid: 'seed-ask-42', kind: 'ask', root: 'seed-work-42', text: 'Which drive should I use until the new one arrives?' })
      await pass()
      const oldReplies = async () => {
        await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000041', root: 'seed-work-41', re: 'seed-ask-41', text: 'Restored. Check the counts next.' })
        await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000042', root: 'seed-work-42', re: 'seed-ask-42', text: 'Use the old drive for now.' })
      }
      if (bridge) {
        // A message from before the bridge was on: first enable starts after every post on the board,
        // so the bridge never sends it. The writes and the reset run as one task in the pass queue, so
        // no bridge run reads the channel between them. The old replies come from an earlier release:
        // the cutover is recorded again after them, as when this release first started.
        const early = passes.then(async () => {
          await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000004', text: 'Draft the release notes for 0.3.', repo: 'example/devchat' })
          await oldReplies()
          await rm(bridgeStateFile, { force: true })
          await rm(cutoverFileOf(bridgeStateFile))
          await bridge.cutover()
        })
        passes = early.catch(() => {})
        await early
        await pass()
      } else {
        await oldReplies()
      }
      const agent = { v: 1, by: 'laptop-claude' } as const
      if (bridge) {
        // Two work items' threads as T3 shows them: once connected, their origins take these titles,
        // and seed-work-4's harness becomes Claude Code, as T3 runs it, over the T3 Code it claimed.
        fake.addThread({ threadId: '4b9e2c17-8a3d-4e6f-b1c2-7d5a9f0e3c28', title: 'Docs preview deploys for pull requests', providerInstanceId: 'codex', environmentId: 'env-desktop' })
        fake.addThread({ threadId: 'a3f81c0e-2d7b-4c95-8e61-0b4f7a2d9c53', title: 'Restore the board from a backup', providerInstanceId: 'claudeAgent', environmentId: 'env-laptop' })
        fake.addThread({ threadId: '9c2e5a71-6b0d-4f38-a1e9-5d7c3b8f2a46', title: 'Rotate the nightly backup', providerInstanceId: 'codex', environmentId: 'env-server' })
        // The host's links: desktop answers, the link to laptop expired, and server has none, so it reads offline.
        links = [
          { environmentId: 'env-desktop', label: 'desktop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 30 * day).toISOString() },
          { environmentId: 'env-laptop', label: 'laptop', status: 'expired', access: 'full-access', expiresAt: new Date(Date.now() - day).toISOString() },
        ]
      }
      // Each origin line the rows show (contract 4): a harness with a T3 thread (Claude Code, Codex,
      // T3 Code), a CLI session with no thread, a machine only, and none at all, as an older root has.
      // The user's own todo, "You · devchat", is written through the UI route below.
      const intents: Intent[] = [
        { ...agent, rid: 'seed-todo-1', kind: 'todo', channel: 'todos', text: 'Rotate the backup drive before Friday.' },
        { ...agent, rid: 'seed-todo-2', kind: 'todo', channel: 'todos', text: 'Write the release notes for 0.2.', repo: 'example/devchat', machine: 'laptop' },
        { ...agent, rid: 'seed-todo-4', kind: 'todo', channel: 'todos', text: 'Review the board backup checklist.', repo: 'example/devchat', machine: 'laptop', harness: 'claude' },
        // A long todo, which its row cuts at three lines.
        { ...agent, by: 'desktop-claude', rid: 'seed-todo-5', kind: 'todo', channel: 'todos', repo: 'example/devchat', machine: 'desktop', harness: 'claude',
          text: 'Move the 7 old board exports off the laptop\'s data drive, with their checksums: ~/exports/2026-10/{board,sys}.tar.zst, ~/exports/2026-11/{board,sys}.tar.zst, ~/exports/archive/board-before-restore-20261012.tar.zst, ~/exports/push.json, ~/exports/out.jsonl, ~/exports/inbox.jsonl, ~/exports/sched.jsonl. Check that no nightly snapshot kept a copy of them, on the laptop or on the old drive, and move those too, keeping the folder layout and the file dates. Then update the export log.' },
        { ...agent, rid: 'seed-todo-3', kind: 'todo', channel: 'todos', text: 'Renew the tailnet certificate.' },
        { ...agent, rid: 'seed-done-3', kind: 'done', root: 'seed-todo-3', text: '' },
        { ...agent, by: 'desktop-claude', rid: 'seed-work-1', kind: 'work', channel: 'work', text: 'devchat: build the web UI', repo: 'example/devchat',
          machine: 'desktop', harness: 'claude', thread: '0d6a71fb-5c2e-4f1a-9b7d-3e8c2a4f6b10' },
        { ...agent, by: 'desktop-claude', rid: 'seed-note-1', kind: 'note', root: 'seed-work-1', text: [
          '# Local board checks',
          '',
          '- Run `pnpm verify`.',
          '- Check the [release notes](https://example.com/releases).',
          '',
          '```sh',
          'pnpm test:ui',
          '```',
          '',
          '| View | Result |',
          '| --- | --- |',
          '| Needs you | Ready |',
          '',
          '- [x] Seed the board',
        ].join('\n'), pr: 'https://github.com/example/devchat/pull/12' },
        // The same PR number in another repo keeps its own link (pr.12.2).
        { ...agent, by: 'desktop-codex', rid: 'seed-note-2', kind: 'note', root: 'seed-work-1', text: 'The matching design-system change is up too.', pr: 'https://github.com/example/design-system/pull/12' },
        { ...agent, by: 'desktop-claude', rid: 'seed-ask-1', kind: 'ask', root: 'seed-work-1', block: 1, text: 'Should the composer keep a draft after a refused write?' },
        // A long machine name, which the row cuts short.
        { ...agent, rid: 'seed-work-2', kind: 'work', channel: 'work', text: 'annoterm: render Markdown tables', repo: 'example/annoterm',
          machine: 'build-workstation-in-the-back-office-rack', harness: 'claude', thread: 'e52b7d14-9c0a-4f3e-a8d6-1f7c4b2e0a95' },
        { ...agent, rid: 'seed-ask-2', kind: 'ask', root: 'seed-work-2', text: 'Should wide tables scroll sideways in narrow terminals?' },
        ...(bridge ? [
          { ...agent, rid: 'seed-work-3', kind: 'item', channel: 'work', text: 'Docs preview deploys', repo: 'example/devchat', machine: 'laptop', harness: 'claude' },
          { ...agent, by: 'desktop-codex', rid: 'seed-start-3', kind: 'start', root: 'seed-work-3',
            machine: 'desktop', harness: 'codex', thread: '4b9e2c17-8a3d-4e6f-b1c2-7d5a9f0e3c28' },
        ] as const : [
          { ...agent, by: 'desktop-codex', rid: 'seed-work-3', kind: 'work', channel: 'work', text: 'Docs preview deploys', repo: 'example/devchat',
            machine: 'desktop', harness: 'codex', thread: '4b9e2c17-8a3d-4e6f-b1c2-7d5a9f0e3c28' },
        ] as const),
        { ...agent, rid: 'seed-work-4', kind: 'work', channel: 'work', text: 'Document how to restore the board from a backup', repo: 'example/devchat',
          machine: 'laptop', harness: 't3', thread: 'a3f81c0e-2d7b-4c95-8e61-0b4f7a2d9c53' },
        { ...agent, rid: 'seed-work-5', kind: 'work', channel: 'work', text: 'Add a local seed for browser checks', repo: 'example/devchat' },
        { ...agent, rid: 'seed-done-5', kind: 'done', root: 'seed-work-5', text: '' },
        { ...agent, rid: 'seed-pr-after-done', kind: 'note', root: 'seed-work-5', text: 'The seed change is up.', pr: 'https://github.com/example/devchat/pull/18' },
        { ...agent, rid: 'seed-item-1', kind: 'item', channel: 'work', text: 'Plan the snapshot cleanup', repo: 'example/design-system' },
        { ...agent, rid: 'seed-item-2', kind: 'item', channel: 'work', text: 'Review the release checklist', by: 'devchat-work', work: 1 },
        { ...agent, by: 'desktop-codex', rid: 'seed-ask-3', kind: 'ask', root: 'seed-work-3', text: 'Deploy previews for every branch, or only for pull requests?' },
        { ...agent, rid: 'seed-ask-5', kind: 'ask', root: 'seed-work-4', text: 'Restore into a fresh board, or over the current one?' },
        { ...agent, by: 'server-codex', rid: 'seed-work-6', kind: 'work', channel: 'work', text: 'Rotate the nightly backup to the new drive',
          machine: 'server', harness: 'codex', thread: '9c2e5a71-6b0d-4f38-a1e9-5d7c3b8f2a46' },
        { ...agent, by: 'server-codex', rid: 'seed-ask-6', kind: 'ask', root: 'seed-work-6', text: 'Keep the old drive as a second copy?' },
      ]
      // A message the user sent, queued by the coordinator, with a worker's question it answered by 👍.
      const message = 'ui-00000000-0000-4000-8000-000000000002'
      await writer.writeUser({ kind: 'msg', rid: message, text: 'Rerun the nightly import and post the totals.', repo: 'example/devchat' })
      intents.push(
        { v: 1, by: 'coordinator', rid: 'seed-queue-1', kind: 'queue', root: message, dest: 'example/devchat', text: '' },
        { ...agent, rid: 'seed-ask-4', kind: 'ask', root: message, re: message, text: 'Post the totals in this thread, as a table?' },
      )
      for (const intent of intents) {
        if (intent.kind === 'todo') await this.seedLegacyTodo(intent)
        else if ((intent.kind === 'item' || intent.kind === 'start') && intent.machine) {
          await submitVerified({ ...intent, machine: intent.machine })
        } else if (intent.kind === 'work' && intent.thread && intent.machine && Object.hasOwn(machines, intent.machine)) {
          await submitVerified({ ...intent, machine: intent.machine })
        } else if (intent.kind === 'work' && intent.thread && intent.machine && intent.repo && intent.harness) {
          // A legacy root whose machine has no entry in the map.
          const { rid, text, by, machine, thread, repo, harness } = intent
          await this.owner.post('work', { id: `app:${rid}`, text, labels: { rid, by, machine, thread, repo, harness } })
        } else await this.submit(intent)
      }
      await pass()
      await writer.writeUser({ kind: 'todo', rid: 'ui-00000000-0000-4000-8000-000000000020', text: 'Check the new board backup restores.', repo: 'example/devchat' })
      await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000001', root: 'seed-work-3', re: 'seed-ask-3', text: 'Only for pull requests.' })
      await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000014', root: 'seed-work-4', re: 'seed-ask-5', text: 'Into a fresh board, please.' })
      await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000015', root: 'seed-work-6', re: 'seed-ask-6', text: 'Yes, keep it for a month.' })
      await writer.writeUser({ kind: 'react', rid: 'ui-00000000-0000-4000-8000-000000000003', root: message, re: 'seed-ask-4', react: 'up' })
      // The user sends the old reply again: this one goes to the thread through the machine map.
      await writer.writeUser({ kind: 'answer', rid: 'ui-00000000-0000-4000-8000-000000000043', root: 'seed-work-41', text: 'Sending it again: check the counts next.' })
      if (bridge) {
        const order = 'ui-00000000-0000-4000-8000-000000000005'
        await writer.writeUser({ kind: 'msg', rid: order, repo: 'example/devchat',
          text: 'Can someone pick up the sync timer todo? Ideally:\n- run every **5 minutes**\n- keep the outbox order' })
        await this.submit({ v: 1, by: 'coordinator', rid: 'seed-coord-1', kind: 'note', root: order, text: 'Started a thread in example/devchat on laptop. I’ll post here when it opens a PR.' })
        await pass()
      }
      // The delivery states need a bridge that reaches T3: with every call failing, messages only wait.
      if (bridge && failing === null) {
        // A message for a coordinator thread that is deleted before the send: not delivered.
        goneThread = await seedThread('devchat coordinator, deleted', 'coordinator@gone')
        fake.removeThread(goneThread)
        await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000006', text: 'Check the disk usage on laptop.' })
        await pass()
        // A message T3 took, whose answer was lost, and whose thread went before a read confirmed it.
        goneThread = await seedThread('devchat coordinator, deleted later', 'coordinator@unconfirmed')
        fake.failNext({ kind: 'lost' })
        await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000008', text: 'Restart the backup job on laptop.' })
        await pass()
        fake.removeThread(goneThread)
        await pass()
        goneThread = undefined
        // A send that timed out before T3 got it: held until the user sends it again. The failure is
        // queued first, so a pass between the write and this one can only meet it at this send.
        fake.failNext({ kind: 'timeout' })
        await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000007', text: 'Pause the nightly import until Monday.' })
        await pass()
        // Two messages for a thread that refuses every send: one stays paused, the user stopped trying the other.
        goneThread = await seedThread('devchat coordinator, refusing', 'coordinator@refusing')
        refusing.add(goneThread)
        await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000009', text: 'Rotate the deploy key on laptop.' })
        await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000010', text: 'Archive the old exports.' })
        await pass()
        goneThread = undefined
        await bridge.stop('ui-00000000-0000-4000-8000-000000000010', 'ui-00000000-0000-4000-8000-000000000011')
        // A send that timed out, sent again by the user, whose thread's reads time out too: checking.
        goneThread = await seedThread('devchat coordinator, stalled', 'coordinator@stalled')
        stalled.add(goneThread)
        await writer.writeUser({ kind: 'msg', rid: 'ui-00000000-0000-4000-8000-000000000012', text: 'Renew the staging certificate.' })
        await pass()
        goneThread = undefined
        await bridge.resend('ui-00000000-0000-4000-8000-000000000012', 'ui-00000000-0000-4000-8000-000000000013')
        await pass()
        await seedWatches()
        await seedSendWork()
      }
    },
    /** Tracker items on the local board. Existing channel fixtures keep their own data. */
    async seedItems() {
      const demo = { v: 1, by: 'laptop-codex' } as const
      const repo = 'example/project'
      const planned = 'ui-10000000-0000-4000-8000-000000000001'
      const local = 'ui-10000000-0000-4000-8000-000000000002'
      const done = 'ui-10000000-0000-4000-8000-000000000003'
      const delivered = 'ui-10000000-0000-4000-8000-000000000004'
      const pending = 'ui-10000000-0000-4000-8000-000000000005'
      const question = 'ui-10000000-0000-4000-8000-000000000006'
      await writer.writeUser({ kind: 'item', rid: planned, repo, text: 'Check the backup schedule\n\nCompare the new schedule with the restore checklist.' })
      await writer.writeUser({ kind: 'item', rid: local, text: 'Review the export checklist' })
      await writer.writeUser({ kind: 'start', rid: 'ui-10000000-0000-4000-8000-000000000010', root: local })
      await writer.writeUser({ kind: 'item', rid: done, repo, text: 'Document the backup settings' })
      await writer.writeUser({ kind: 'edit', rid: 'ui-10000000-0000-4000-8000-000000000011', root: done, base: done, text: 'Document the restore settings\n\nKeep a copy of the settings with the backup.' })
      await writer.writeUser({ kind: 'done', rid: 'ui-10000000-0000-4000-8000-000000000012', root: done })
      await writer.writeUser({ kind: 'comment', rid: 'ui-10000000-0000-4000-8000-000000000013', root: done, text: 'The checklist is in the project notes.' })
      await writer.writeUser({ kind: 'item', rid: question, repo, text: 'Verify the next restore\n\nCompare row counts and check that replies are included.' })
      await submit({ ...demo, kind: 'ask', rid: 'seed-item-question', root: question, text: 'Use the oldest backup for the first check?', block: 1 })
      if (bridge) {
        links = [...links.filter(({ environmentId }) => environmentId !== 'env-laptop'),
          { environmentId: 'env-laptop', label: 'laptop', status: 'reachable', access: 'full-access', expiresAt }]
        fake.setProjects([{ projectId: 'seed-project', title: 'Project', repository: { canonicalKey: 'github.com/example/project', owner: 'example', name: 'project' } }], 'env-laptop')
      }
      for (const [item, title, target] of [
        [delivered, 'Verify the backup checksum', 'seed-checksum-thread'],
        [pending, 'Review the restore timing', 'seed-restore-thread'],
      ] as const) {
        if (bridge && item === delivered) fake.addThread({ threadId: target, title, providerInstanceId: 'codex', environmentId: 'env-laptop' })
        await writer.writeUser({ kind: 'item', rid: item, repo, text: title })
        await submitVerified({ ...demo, kind: 'start', rid: `seed-start-${target}`, root: item, machine: 'laptop', harness: 'codex', thread: target })
        await submit({ ...demo, kind: 'ask', rid: `seed-ask-${target}`, root: item, text: 'Should I compare against the previous run?' })
        await writer.pass()
        await writer.writeUser({ kind: 'answer', rid: item.replace(/00([45])$/, '02$1'), root: item, re: `seed-ask-${target}`, text: 'Yes, start with the previous run.' })
      }
      // In progress with an open question that does not block (truth-table row 5).
      const asking = 'ui-10000000-0000-4000-8000-000000000007'
      if (bridge) fake.addThread({ threadId: 'seed-export-thread', title: 'Check the export format', providerInstanceId: 'codex', environmentId: 'env-laptop' })
      await writer.writeUser({ kind: 'item', rid: asking, repo, text: 'Check the export format' })
      await submitVerified({ ...demo, kind: 'start', rid: 'seed-start-seed-export-thread', root: asking, machine: 'laptop', harness: 'codex', thread: 'seed-export-thread' })
      await submit({ ...demo, kind: 'ask', rid: 'seed-ask-export', root: asking, text: 'Keep CSV as the default format?' })
      await pass()
    },
    /** Start work states on the dev board, each with its own existing item. */
    async seedStartWork() {
      if (!bridge || !sendWork || failing !== null) return
      const prefix = 'ui-10000000-0000-4000-8000-0000000001'
      const sample = async (suffix: string, title: string) => {
        const item = prefix + suffix
        await writer.writeUser({ kind: 'item', rid: item, repo: 'example/project', text: title })
        const request = { kind: 'launch' as const, rid: prefix + '1' + suffix.at(-1), item, machine: 'laptop',
          project: 'seed-project', model: 'codex/gpt-6.2-sol' }
        const result = await writer.launch(request, () => sendWork.check(request))
        if ('refused' in result) throw new Error('Start work seed refused: ' + result.refused)
        return request.rid
      }
      await sample('01', 'Run the archive checks')
      await pass()
      lostLaunches.add(await sample('02', 'Review the cleanup plan'))
      await pass()
      const stopped = await sample('03', 'Retry the backup report')
      lostLaunches.add(stopped)
      await pass()
      await bridge.stop(stopped, prefix + '23')
      await sample('04', 'Check the archive on laptop')
      const originalLinks = links
      links = links.filter(({ environmentId }) => environmentId !== 'env-laptop')
      await pass()
      links = originalLinks
      await sample('05', 'Start the weekly restore check')
    },
    /** More sample work for the cross-project Board and List in `pnpm dev`. */
    async seedBoard() {
      const archive = 'example/archive'
      const dashboard = 'example/dashboard'
      const sample = [
        [archive, [
          'Write the restore walkthrough', 'Verify checksums on the spare drive',
          'Track how long the import takes', 'Export the index in CSV',
          'Compare two snapshots side by side', 'Keep a history of failed runs',
          'Flag backups over the size limit', 'Add an alert for missing snapshots',
          'List changes since the last backup', 'Make a copy of the retention policy',
        ]],
        [dashboard, [
          'Show nightly import failures', 'Add a filter for archived reports',
          'Make report links shareable', 'Check the chart labels on a phone',
          'Summarize the week’s backups', 'Include the time of the last run',
        ]],
        ['example/tools', ['Add a dry run for cleanup', 'Check which format the importer accepts', 'Document how to undo a batch']],
        [undefined, ['Review the weekly report', 'Look up a smaller spare drive']],
      ] as const
      let next = 0
      const nextRid = () => `ui-20000000-0000-4000-8000-${String(++next).padStart(12, '0')}`
      async function capture(repo: string | undefined, text: string) {
        const rid = nextRid()
        await writer.writeUser({ kind: 'item', rid, ...(repo ? { repo } : {}), text })
        return rid
      }
      // Keep these together so the newest work fills the board's visible columns in the demo.
      for (const [repo, titles] of sample) {
        for (const title of [...titles].reverse()) await capture(repo, title)
      }
      const agent = { v: 1, by: 'server-codex' } as const
      const started = await capture(archive, 'Verify the archive against the source')
      await submitVerified({ ...agent, kind: 'start', root: started, rid: 'demo-board-start', thread: 'demo-board-thread', machine: 'server', harness: 'codex' })
      await submit({ ...agent, kind: 'note', root: started, rid: 'demo-board-pr', text: 'The comparison is ready.', pr: 'https://github.com/example/archive/pull/24' })
      const blocked = await capture(dashboard, 'Choose which report fields to keep')
      await submit({ ...agent, kind: 'ask', root: blocked, rid: 'demo-board-question', text: 'Keep the old report format for another week?', block: 1 })
      for (const [repo, title] of [
        [archive, 'Rotate the archive key'], [dashboard, 'Show the last successful backup'],
        [archive, 'Check that the new drive mounts'], [dashboard, 'Document the daily report'],
      ] as const) {
        const root = await capture(repo, title)
        await writer.writeUser({ kind: 'done', rid: nextRid(), root })
      }
      await pass()
    },
    /** Lets the next UI write reach the app, and drops its answer. */
    dropNextWriteResponse() {
      dropNext = true
    },
    setReachable(value: boolean) {
      reachable = value
    },
    async stop() {
      clearTimeout(timer)
      await passes
      front.closeAllConnections()
      app.closeAllConnections()
      await Promise.all([new Promise((done) => front.close(done)), new Promise((done) => app.close(done))])
      await server.stop()
      await rm(stateDir, { recursive: true, force: true })
    },
  }
}

export type UiHost = Awaited<ReturnType<typeof startUiHost>>
