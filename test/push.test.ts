import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createECDH } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createIngestLoop } from '../src/server/ingest-loop.ts'
import { createPush, maxSubscriptions, type PushSend, type PushSubscription } from '../src/server/push.ts'
import { createStateWriter } from '../src/server/writer.ts'
import type { Intent, UserPostWrite } from '../src/shared/layout.ts'
import { createMemoryBoard } from '../src/testing/index.ts'

const agent = { v: 1, by: 'laptop-claude' } as const
const ui = (n: number) => `ui-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/** A browser's `p256dh`: the P-256 public key of the private key with every byte `n`. */
const p256dh = (n: number) => {
  const key = createECDH('prime256v1')
  key.setPrivateKey(Buffer.alloc(32, n))
  return key.getPublicKey('base64url')
}

/** A subscription as a browser's `toJSON()` gives it: an FCM endpoint, a 65-byte key, a 16-byte secret. */
const subscription = (n: number): PushSubscription => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/device-${n}`,
  expirationTime: null,
  keys: { p256dh: p256dh(n), auth: Buffer.alloc(16, n).toString('base64url') },
})

type Sent = { endpoint: string; text: string }
type StoredSubscription = PushSubscription & { delivered: string[] }

/** Subscription `n` renewed by the browser: its endpoint and `p256dh`, with the secret of `secret`. */
const renewal = (n: number, secret: number): PushSubscription => ({ ...subscription(n), keys: { ...subscription(n).keys, auth: subscription(secret).keys.auth } })

/** A send held open until the test answers it: `reached` settles once the app made it. */
function holdSend() {
  let reach = () => {}
  let answer: (status: number) => void = () => {}
  const reached = new Promise<void>((resolve) => { reach = resolve })
  const status = new Promise<number>((resolve) => { answer = resolve })
  return { reached, answer, send: () => (reach(), status) }
}

/**
 * A board in memory, the state writer, and push over a fake sender: no test reaches a push service.
 * `answer` decides each send's HTTP status by endpoint, or throws for no answer; a promise it holds
 * open is a send still out. Each `push()` is a fresh app process on the same `push.json`.
 */
async function startHost(t: TestContext, { crashBeforeMark = () => false }: { crashBeforeMark?: () => boolean } = {}) {
  const { handle, close } = createMemoryBoard()
  t.after(close)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-push-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const writer = createStateWriter({ settings: { allowlist: ['example'], machines: {} }, stateFile: join(dir, 'app-state.json'), openBoard: () => handle })
  const sent: Sent[] = []
  const host = {
    file: join(dir, 'push.json'),
    sent,
    /** The signal each send was given, in order. */
    signals: [] as AbortSignal[],
    answer: (_endpoint: string): number | Promise<number> => 201,
    /** Runs as push's label request goes out, before the board takes it. */
    beforeMark: async () => {},
    async push({ enabled = true, deadline, reminder }: { enabled?: boolean; deadline?: number; reminder?: () => Promise<string | null> } = {}) {
      const send: PushSend = async ({ subscription, text, signal }) => {
        sent.push({ endpoint: subscription.endpoint, text })
        host.signals.push(signal)
        return host.answer(subscription.endpoint)
      }
      // `pushed` is the one label push writes: a crash before it leaves the root as it was.
      const label: typeof handle.label = async (id, change) => {
        if (crashBeforeMark()) throw new Error('the app died before the mark')
        await host.beforeMark()
        return handle.label(id, change)
      }
      return createPush({ enabled, file: host.file, send, ...(deadline === undefined ? {} : { deadline }), ...(reminder ? { reminder } : {}), openBoard: () => ({ ...handle, label }) })
    },
    /** Puts intents in the inbox for the writer's next pass. */
    async post(...intents: Intent[]) {
      for (const intent of intents) await handle.post('inbox', { id: intent.rid, text: JSON.stringify(intent) })
    },
    pass: () => writer.pass(),
    async submit(...intents: Intent[]) {
      await host.post(...intents)
      await writer.pass()
    },
    async write(write: UserPostWrite) {
      assert.ok(!('refused' in await writer.writeUser(write)))
    },
    labels: async (rid: string) => (await handle.posted(`app:${rid}`)).labels,
    /** The subscriptions in `push.json`, each with the turns it took whose item is not `pushed` yet. */
    stored: async () => (JSON.parse(await readFile(host.file, 'utf8')) as { subscriptions: StoredSubscription[] }).subscriptions,
    /** How many pushes went to subscription `n`. */
    sentTo: (n: number) => sent.filter(({ endpoint }) => endpoint === subscription(n).endpoint).length,
    remove: async (rid: string) => void await handle.delete((await handle.posted(`app:${rid}`)).id),
  }
  return host
}

const work = { ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the export.', repo: 'example/project' } as const satisfies Intent
const blockingAsk = (rid: string, extra: object = {}): Intent => ({ ...agent, rid, kind: 'ask', root: 'work-1', text: 'May I drop the old table?', block: 1, ...extra })

test('One block sends one push with the fixed text to every subscription, and sets pushed to its turn', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  await host.submit(work, blockingAsk('ask-1'))
  await push.run()
  assert.deepEqual(host.sent, [
    { endpoint: subscription(1).endpoint, text: 'An agent is waiting on you' },
    { endpoint: subscription(2).endpoint, text: 'An agent is waiting on you' },
  ])
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
  // The next loops send nothing more, also from a new app process.
  await push.run()
  await (await host.push()).run()
  assert.equal(host.sent.length, 2)
})

test('An ask without block sends none, also on an item an earlier ask blocked', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await host.submit(work, { ...agent, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Ship it now?' })
  await push.run()
  assert.deepEqual(host.sent, [])

  await host.submit(blockingAsk('ask-2'))
  await push.run()
  assert.equal(host.sent.length, 1)
  await host.write({ kind: 'answer', rid: ui(1), root: 'work-1', re: 'ask-2', text: 'Yes.' })
  await host.submit({ ...agent, rid: 'ask-3', kind: 'ask', root: 'work-1', re: ui(1), text: 'And the index?' })
  await push.run()
  assert.equal(host.sent.length, 1)
})

test('A blocking ask replaced before the loop ran sends none: by a later ask in one batch, or by a note after a crash; nor does one deleted from the board', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await host.submit(work, blockingAsk('ask-1'), { ...agent, rid: 'ask-2', kind: 'ask', root: 'work-1', text: 'Or keep it?' })
  await push.run()
  assert.deepEqual(host.sent, [])

  // The app died after the pass that folded the block, before push ran; a note came in meanwhile.
  await host.submit(blockingAsk('ask-3'))
  await host.submit({ ...agent, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Never mind, kept it.' })
  await (await host.push()).run()
  assert.deepEqual(host.sent, [])

  // A deletion adds no post, so the root keeps its blocked labels; the question itself is gone.
  await host.submit(blockingAsk('ask-4'))
  await host.remove('ask-4')
  await push.run()
  assert.deepEqual(host.sent, [])
  assert.equal((await host.labels('work-1')).status, 'blocked')
})

test('A crash between the recorded sends and the mark sends nothing again, only marks; resolve, reopen, and a new block each push again', async (t) => {
  let crash = true
  const host = await startHost(t, { crashBeforeMark: () => crash })
  await (await host.push()).subscribe(subscription(1))
  await host.submit(work, blockingAsk('ask-1'))
  await assert.rejects((await host.push()).run(), /died before the mark/)
  assert.equal(host.sent.length, 1)
  assert.equal((await host.labels('work-1')).pushed, undefined)
  crash = false
  await (await host.push()).run()
  assert.equal(host.sent.length, 1, 'every subscription has the turn, so the restarted app only marks it')
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')

  const push = await host.push()
  // Resolved: nothing. Reopened by a note, then blocked again: one more.
  await host.submit({ ...agent, rid: 'done-1', kind: 'done', root: 'work-1', text: '' })
  await push.run()
  await host.submit({ ...agent, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Reopening: the export failed.' }, blockingAsk('ask-2'))
  await push.run()
  assert.equal(host.sent.length, 2)
  assert.equal((await host.labels('work-1')).pushed, 'ask-2')
  // Answered, then a new block on the open item: one more.
  await host.write({ kind: 'answer', rid: ui(1), root: 'work-1', re: 'ask-2', text: 'Retry it.' })
  await host.submit(blockingAsk('ask-3', { re: ui(1) }))
  await push.run()
  assert.equal(host.sent.length, 3)
  assert.equal((await host.labels('work-1')).pushed, 'ask-3')
})

test('A subscription the push service reports gone is deleted; any other failure keeps it and leaves pushed for the next loop; the log names no endpoint or key', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  for (const n of [1, 2, 3]) await push.subscribe(subscription(n))
  await host.submit(work, blockingAsk('ask-1'))
  const logged: string[] = []
  for (const method of ['log', 'error', 'warn', 'info'] as const) t.mock.method(console, method, (...args: unknown[]) => void logged.push(args.map(String).join(' ')))

  const status: Record<string, number> = { [subscription(1).endpoint]: 410, [subscription(2).endpoint]: 404, [subscription(3).endpoint]: 500 }
  host.answer = (endpoint) => status[endpoint] ?? 201
  await push.run()
  assert.equal((await host.labels('work-1')).pushed, undefined, 'one send failed')
  const stored = JSON.parse(await readFile(host.file, 'utf8')) as { subscriptions: PushSubscription[] }
  assert.deepEqual(stored.subscriptions.map(({ endpoint }) => endpoint), [subscription(3).endpoint])

  // No answer at all is a failure too.
  host.answer = () => { throw Object.assign(new Error(`connect ECONNREFUSED ${subscription(3).endpoint}`), { code: 'ECONNREFUSED' }) }
  await push.run()
  assert.equal((await host.labels('work-1')).pushed, undefined)

  host.answer = () => 201
  await push.run()
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
  assert.deepEqual(host.sent.map(({ endpoint }) => endpoint), [1, 2, 3, 3, 3].map((n) => subscription(n).endpoint))

  assert.ok(logged.length > 0)
  const secrets = [1, 2, 3].flatMap((n) => [subscription(n).endpoint, 'device-', subscription(n).keys.p256dh, subscription(n).keys.auth])
  for (const line of logged) for (const secret of secrets) assert.ok(!line.includes(secret), line)
})

test('While one subscription keeps failing, the healthy one gets the turn once and the failing one is retried until it takes it; then pushed is set, and a new block reaches each once', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  await host.submit(work, blockingAsk('ask-1'))
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? 503 : 201
  await push.run()
  await push.run()
  // A new app process, and the page subscribing again on load, keep what subscription 1 took.
  await push.subscribe(subscription(1))
  await (await host.push()).run()
  assert.equal(host.sentTo(1), 1, 'the healthy subscription gets the turn once')
  assert.equal(host.sentTo(2), 3, 'the failing one is retried on each loop')
  assert.equal((await host.labels('work-1')).pushed, undefined)
  const delivered = Object.fromEntries((await host.stored()).map(({ endpoint, delivered }) => [endpoint, delivered]))
  assert.deepEqual(delivered, { [subscription(1).endpoint]: ['ask-1'], [subscription(2).endpoint]: [] })

  host.answer = () => 201
  await push.run()
  await push.run()
  assert.equal(host.sentTo(1), 1)
  assert.equal(host.sentTo(2), 4, 'the recovered one gets the turn once')
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
  assert.deepEqual((await host.stored()).map(({ delivered }) => delivered), [[], []], 'a pushed item keeps no record')

  await host.write({ kind: 'answer', rid: ui(1), root: 'work-1', re: 'ask-1', text: 'Drop it.' })
  await host.submit(blockingAsk('ask-2', { re: ui(1) }))
  await push.run()
  await push.run()
  assert.deepEqual([host.sentTo(1), host.sentTo(2)], [2, 5], 'a new block reaches each subscription once')
  assert.equal((await host.labels('work-1')).pushed, 'ask-2')
})

test('A crash after a send but before its record sends again to that subscription only', async (t) => {
  const host = await startHost(t)
  const first = await host.push()
  await first.subscribe(subscription(1))
  await first.subscribe(subscription(2))
  await host.submit(work, blockingAsk('ask-1'))
  // The app dies while subscription 2's send is out, after subscription 1's was recorded.
  const hold = holdSend()
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? hold.send() : 201
  const abandoned = first.run()
  for (let tries = 0; !(await host.stored())[0]?.delivered?.includes('ask-1'); tries++) {
    if (tries === 100) throw new Error('subscription 1 never recorded the turn')
    await delay(20)
  }

  host.answer = () => 201
  await (await host.push()).run()
  assert.deepEqual(host.sent.map(({ endpoint }) => endpoint), [1, 2, 2].map((n) => subscription(n).endpoint))
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
  // The dead process's send fails, so it writes nothing before the test's folder goes.
  hold.answer(503)
  await abandoned
})

test('A subscription the push service reports gone is deleted with the turns it took', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? 500 : 201
  await host.submit(work, blockingAsk('ask-1'))
  await push.run()
  assert.deepEqual((await host.stored()).map(({ delivered }) => delivered), [['ask-1'], []])

  // Subscription 1 is gone by the next block, on another item.
  await host.submit({ ...work, rid: 'work-2' }, blockingAsk('ask-2', { root: 'work-2' }))
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? 500 : 410
  await push.run()
  assert.deepEqual(await host.stored(), [{ ...subscription(2), delivered: [] }])
})

test('A re-subscription with the same keys keeps the turns it took; one with another key starts with none', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? 503 : 201
  await host.submit(work, blockingAsk('ask-1'))
  await push.run()
  await push.subscribe(subscription(1))
  await push.run()
  assert.equal(host.sentTo(1), 1)
  await push.subscribe(renewal(1, 99))
  await push.run()
  assert.equal(host.sentTo(1), 2, 'the renewed subscription gets the turn')
})

test('A send answered after its subscription was renewed changes neither: a late 410 deletes no renewed one, a late 2xx records no turn for it', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await host.submit(work, blockingAsk('ask-1'))
  for (const [status, secret] of [[410, 98], [201, 99]] as const) {
    const hold = holdSend()
    host.answer = hold.send
    const running = push.run()
    await hold.reached
    await push.unsubscribe(subscription(1).endpoint)
    await push.subscribe(renewal(1, secret))
    hold.answer(status)
    await running
    assert.deepEqual(await host.stored(), [{ ...renewal(1, secret), delivered: [] }], `a late ${status}`)
    assert.equal((await host.labels('work-1')).pushed, undefined)
  }
  host.answer = () => 201
  await push.run()
  assert.equal(host.sent.length, 3, 'the next loop sends to the renewed subscription')
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
})

test('Items the user answers while a send is out: the one being sent is not marked pushed, and the next sends nothing', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await host.submit(work, blockingAsk('ask-1'), { ...work, rid: 'work-2' }, blockingAsk('ask-2', { root: 'work-2' }))
  const hold = holdSend()
  host.answer = hold.send
  const running = push.run()
  await hold.reached
  await host.write({ kind: 'answer', rid: ui(1), root: 'work-1', re: 'ask-1', text: 'Yes.' })
  await host.write({ kind: 'answer', rid: ui(2), root: 'work-2', re: 'ask-2', text: 'Yes.' })
  assert.notEqual((await host.labels('work-1')).ask, 'open')
  assert.notEqual((await host.labels('work-2')).ask, 'open')
  host.answer = () => 201
  hold.answer(201)
  await running
  assert.equal(host.sent.length, 1, 'the item answered before its turn sends nothing')
  assert.equal((await host.labels('work-1')).pushed, undefined)
  assert.equal((await host.labels('work-2')).pushed, undefined)
})

test('A send that never settles fails at its deadline, aborting its signal, and the next pass sends again', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push({ deadline: 50 })
  await push.subscribe(subscription(1))
  await host.submit(work, blockingAsk('ask-1'))
  const logged: string[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => void logged.push(args.map(String).join(' ')))
  // A sender that ignores its signal and never answers: the pass still ends. Nothing else holds the
  // event loop open meanwhile, as the app's server does, and Node 22 would end the file early.
  const alive = setInterval(() => {}, 1_000)
  t.after(() => clearInterval(alive))
  host.answer = () => new Promise<number>(() => {})
  await push.run()
  assert.equal(host.signals[0]?.aborted, true)
  assert.deepEqual(logged, ['devchat: push send failed: no answer in time'])
  assert.equal((await host.labels('work-1')).pushed, undefined)
  host.answer = () => 201
  await push.run()
  assert.equal(host.sent.length, 2)
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
})

test('A run while a push pass is in flight starts none', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await host.submit(work, blockingAsk('ask-1'))
  const hold = holdSend()
  host.answer = hold.send
  const first = push.run()
  await hold.reached
  await push.run()
  assert.equal(host.sent.length, 1)
  hold.answer(201)
  await first
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
})

test('A subscription that fails is skipped for the rest of the pass, so a stalled push service costs a pass one send, not one per item', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? 503 : 201
  for (const n of [1, 2, 3]) await host.submit({ ...work, rid: `work-${n}` }, blockingAsk(`ask-${n}`, { root: `work-${n}` }))
  await push.run()
  assert.deepEqual([host.sentTo(1), host.sentTo(2)], [3, 1])
  host.answer = () => 201
  await push.run()
  assert.deepEqual([host.sentTo(1), host.sentTo(2)], [3, 4], 'the next pass tries it on each item again')
  for (const n of [1, 2, 3]) assert.equal((await host.labels(`work-${n}`)).pushed, `ask-${n}`)
})

test('The writer loop goes on applying intents while a push send is out', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  const hold = holdSend()
  host.answer = hold.send
  const passes: Promise<void>[] = []
  const run = () => {
    const started = push.run()
    passes.push(started)
    return started
  }
  const loop = createIngestLoop({ pass: host.pass, push: { run }, every: 60_000 })
  t.after(loop.stop)
  await host.post(work, blockingAsk('ask-1'))
  await loop.wake()
  await hold.reached
  await host.post({ ...work, rid: 'work-2' }, blockingAsk('ask-2', { root: 'work-2' }))
  await loop.wake()
  assert.equal((await host.labels('work-2')).status, 'blocked', 'the writer applied the intents posted while the send was out')
  assert.equal(host.sent.length, 1)
  assert.equal(passes.length, 2, 'the second pass started push, which started nothing')
  hold.answer(503)
  // The push pass the loop started settles before the test's folder goes.
  await Promise.all(passes)
})

test('A push goes straight to the push service, even with an environment proxy that Node would use', { timeout: 20_000 }, async () => {
  const connects: string[] = []
  const proxy = createNetServer((socket) => socket.once('data', (data) => {
    connects.push(data.toString('latin1').split(' ')[1] ?? '')
    socket.destroy()
  }))
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  const child = spawn(process.execPath, ['--input-type=module', '-e', proxyChild, new URL('../src/server/push.ts', import.meta.url).href], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  const [code] = await once(child, 'close') as [number]
  proxy.close()
  assert.equal(code, 0, output)
  assert.ok(!connects.includes('push.invalid:443'), 'the push went through the proxy')
  // Where Node honors the variable, the child's own request over its global agent shows the proxy was in force.
  if (honorsEnvProxy) assert.deepEqual(connects, ['control.invalid:443'], output)
})

/** Whether this Node routes its global agent through `HTTPS_PROXY` under `NODE_USE_ENV_PROXY`: from 22.21 and 24.5. */
const honorsEnvProxy = (() => {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21)
})()

/** The child of the test above: one push with real keys to an endpoint that does not resolve, then a control request. */
const proxyChild = `
const { sendWebPush } = await import(process.argv[1])
const { createECDH, randomBytes } = await import('node:crypto')
const { request } = await import('node:https')
const { default: webPush } = await import('web-push')
const key = createECDH('prime256v1')
key.generateKeys()
const subscription = { endpoint: 'https://push.invalid/send/device', expirationTime: null, keys: { p256dh: key.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } }
const push = await sendWebPush({ subscription, text: 'An agent is waiting on you', vapid: webPush.generateVAPIDKeys(), signal: AbortSignal.timeout(10_000) }).catch((error) => error.code ?? error.name)
const control = await new Promise((resolve) => request('https://control.invalid/', { method: 'POST' }, () => resolve('answered')).on('error', (error) => resolve(error.code)).end())
console.log(JSON.stringify({ push, control }))
`

test('A label write the board holds blocks neither subscribe nor unsubscribe; a device renewed meanwhile came after the decision and gets no earlier turn', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  await host.submit(work, blockingAsk('ask-1'))
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  let marking = () => {}
  const marked = new Promise<void>((resolve) => { marking = resolve })
  host.beforeMark = async () => {
    marking()
    await released
  }
  const running = push.run()
  await marked
  assert.deepEqual((JSON.parse(await readFile(host.file, 'utf8')) as { decided: string[] }).decided, ['ask-1'], 'the decision is recorded before the label')
  assert.equal(await push.subscribe(renewal(1, 99)), 'replaced')
  await push.unsubscribe(subscription(2).endpoint)
  release()
  await running
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
  assert.deepEqual(await host.stored(), [{ ...renewal(1, 99), delivered: [] }])
  await push.run()
  assert.equal(host.sent.length, 2, 'the renewed device gets no earlier turn')
})

test('With the last subscription gone, no item is marked pushed; a device that enrolls next gets each', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  for (const n of [1, 2]) await host.submit({ ...work, rid: `work-${n}` }, blockingAsk(`ask-${n}`, { root: `work-${n}` }))
  host.answer = () => 410
  await push.run()
  assert.equal(host.sent.length, 1)
  assert.deepEqual(await host.stored(), [])
  for (const n of [1, 2]) assert.equal((await host.labels(`work-${n}`)).pushed, undefined)

  host.answer = () => 201
  await push.subscribe(subscription(2))
  await push.run()
  assert.equal(host.sentTo(2), 2)
  for (const n of [1, 2]) assert.equal((await host.labels(`work-${n}`)).pushed, `ask-${n}`)
})

test('A record that cannot be written holds the pass until every send it started settles, then fails it', { timeout: 5_000 }, async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  await host.submit(work, blockingAsk('ask-1'))
  const hold = holdSend()
  host.answer = (endpoint) => endpoint === subscription(2).endpoint ? hold.send() : 201
  // A directory where push writes its next push.json: subscription 1's record fails.
  await mkdir(`${host.file}.tmp`)
  const first = push.run()
  first.catch(() => {})
  await hold.reached
  await Promise.race([first.catch(() => {}), delay(100)])
  await push.run()
  assert.equal(host.sent.length, 2, 'no pass starts while a send of the first is still out')
  hold.answer(503)
  await assert.rejects(first)
  await rm(`${host.file}.tmp`, { recursive: true })
})

test('push.json is mode 600 and holds the VAPID keys and at most 20 subscriptions; a renewed endpoint replaces its subscription', async (t) => {
  const host = await startHost(t)
  const push = await host.push()
  assert.equal((await stat(host.file)).mode & 0o777, 0o600)
  for (let n = 1; n <= maxSubscriptions; n++) assert.equal(await push.subscribe(subscription(n)), 'added')
  assert.equal(await push.subscribe(subscription(21)), 'full')
  const renewed = { ...subscription(1), keys: subscription(99).keys }
  assert.equal(await push.subscribe(renewed), 'replaced')
  await push.unsubscribe(subscription(2).endpoint)
  assert.equal(await push.subscribe(subscription(21)), 'added')

  assert.equal((await stat(host.file)).mode & 0o777, 0o600)
  const stored = JSON.parse(await readFile(host.file, 'utf8')) as { vapid: { publicKey: string }; subscriptions: PushSubscription[] }
  assert.equal(stored.subscriptions.length, maxSubscriptions)
  assert.deepEqual(stored.subscriptions.find(({ endpoint }) => endpoint === renewed.endpoint), { ...renewed, delivered: [] })
  // A new process keeps the key pair, so every browser's subscription stays valid.
  const again = await host.push()
  assert.equal(again.publicKey, push.publicKey)
  assert.equal(stored.vapid.publicKey, push.publicKey)
  assert.match(push.publicKey ?? '', /^[A-Za-z0-9_-]{87}$/)
})

test('With push off the app keeps no keys, accepts no subscription, and sends nothing', async (t) => {
  const host = await startHost(t)
  const push = await host.push({ enabled: false })
  assert.equal(push.publicKey, null)
  await assert.rejects(push.subscribe(subscription(1)), /push is off/)
  await host.submit(work, blockingAsk('ask-1'))
  await push.run()
  assert.deepEqual(host.sent, [])
  await assert.rejects(stat(host.file), { code: 'ENOENT' })
})

test('A push.json that does not parse stops the app instead of making new keys, and the error quotes none of it', async (t) => {
  const host = await startHost(t)
  await (await host.push()).subscribe(subscription(1))
  const stored = await readFile(host.file, 'utf8')
  for (const broken of [stored.replace('"subscriptions"', '"subscriptions" x'), stored.replace('"privateKey"', '"secretKey"')]) {
    await writeFile(host.file, broken)
    await assert.rejects(host.push(), (error: Error) => {
      assert.equal(error.message, `${host.file} does not parse: fix or remove it`)
      return true
    })
  }
  assert.equal(await readFile(host.file, 'utf8'), stored.replace('"privateKey"', '"secretKey"'))
})

test('A push.json that others can read, or that is a symlink, stops the app with fixed text', async (t) => {
  const host = await startHost(t)
  await (await host.push()).subscribe(subscription(1))
  const message = `${host.file} must be a regular file of mode 600, not a link: fix or remove it`
  for (const mode of [0o644, 0o400, 0o700]) {
    await chmod(host.file, mode)
    await assert.rejects(host.push(), { message }, mode.toString(8))
  }
  await chmod(host.file, 0o600)
  await rename(host.file, `${host.file}.real`)
  await symlink(`${host.file}.real`, host.file)
  await assert.rejects(host.push(), { message })
})

test('A named pipe at push.json stops the app with fixed text instead of waiting for a writer', async (t) => {
  const host = await startHost(t)
  await (await host.push()).subscribe(subscription(1))
  await rm(host.file)
  execFileSync('mkfifo', ['-m', '600', host.file])
  await assert.rejects(host.push(), { message: `${host.file} must be a regular file of mode 600, not a link: fix or remove it` })
})

test('A subscription in push.json that devchat no longer accepts is dropped with one log line, and the others still get pushes', async (t) => {
  const host = await startHost(t)
  const first = await host.push()
  await first.subscribe(subscription(1))
  await first.subscribe(subscription(2))
  // A key off the curve, as an earlier release accepted it.
  const offCurve = `B${'k'.repeat(86)}`
  await writeFile(host.file, (await readFile(host.file, 'utf8')).replace(subscription(2).keys.p256dh, offCurve))
  const logged: string[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => void logged.push(args.map(String).join(' ')))
  const push = await host.push()
  assert.deepEqual(logged, ['devchat: push dropped 1 subscription in push.json that devchat no longer accepts'])
  assert.equal(push.has(subscription(1)), true)
  await host.submit(work, blockingAsk('ask-1'))
  await push.run()
  assert.deepEqual(host.sent.map(({ endpoint }) => endpoint), [subscription(1).endpoint])
  assert.equal((await host.labels('work-1')).pushed, 'ask-1')
  assert.deepEqual((await host.stored()).map(({ endpoint }) => endpoint), [subscription(1).endpoint])
})

test('The T3 reminder pushes once per token: each device once, a failed one again next pass, none after a restart, and again for a new token', async (t) => {
  const host = await startHost(t)
  let due: string | null = null
  const reminder = async () => due
  const push = await host.push({ reminder })
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  await push.run()
  assert.equal(host.sent.length, 0, 'nothing before the reminder is due')

  due = 'reconnect@2026-12-30T12:00:00.000Z'
  host.answer = (endpoint) => (endpoint === subscription(2).endpoint ? 500 : 201)
  await push.run()
  host.answer = () => 201
  await push.run()
  await push.run()
  // A restart reads push.json again: the reminder is decided, so no device hears it twice.
  await (await host.push({ reminder })).run()
  assert.deepEqual({ first: host.sentTo(1), second: host.sentTo(2), texts: [...new Set(host.sent.map(({ text }) => text))] },
    { first: 1, second: 2, texts: ['Reconnect devchat to T3'] })

  // A blocked ask beside the reminder still gets its own push, and the reminder stays decided.
  await host.submit(work, blockingAsk('ask-1'))
  await push.run()
  assert.deepEqual({ first: host.sentTo(1), second: host.sentTo(2), pushed: (await host.labels('work-1')).pushed }, { first: 2, second: 3, pushed: 'ask-1' })

  // A new token has a new expiry: one more reminder each, and the old token's records go.
  due = 'reconnect@2027-01-29T12:00:00.000Z'
  await push.run()
  await push.run()
  assert.deepEqual({ first: host.sentTo(1), second: host.sentTo(2) }, { first: 3, second: 4 })
  const reminders = async () => {
    const stored = JSON.parse(await readFile(host.file, 'utf8')) as { decided: string[]; subscriptions: StoredSubscription[] }
    return { decided: stored.decided, delivered: [...new Set(stored.subscriptions.flatMap(({ delivered }) => delivered))] }
  }
  assert.deepEqual(await reminders(), { decided: [due], delivered: [due] })

  // Once it is no longer due, as after a reconnect check, push.json keeps its decision for the token.
  due = null
  await push.run()
  assert.deepEqual(await reminders(), { decided: ['reconnect@2027-01-29T12:00:00.000Z'], delivered: ['reconnect@2027-01-29T12:00:00.000Z'] })
})

test('The T3 reminder stays decided for its token across a pass with T3 off and a restart: turning T3 on again sends no second one', async (t) => {
  const host = await startHost(t)
  const reminder = async () => 'reconnect@2026-12-30T12:00:00.000Z'
  const push = await host.push({ reminder })
  await push.subscribe(subscription(1))
  await push.run()
  assert.equal(host.sentTo(1), 1)
  // T3 turned off: the app starts with no reminder, and t3.json stays on disk.
  await (await host.push()).run()
  // T3 on again with the same token.
  await (await host.push({ reminder })).run()
  assert.equal(host.sentTo(1), 1)
})

test('A crash after the reminder reached a device, before push.json recorded it, sends that device one more and no other', async (t) => {
  const host = await startHost(t)
  const reminder = async () => 'reconnect@2026-12-30T12:00:00.000Z'
  const push = await host.push({ reminder })
  await push.subscribe(subscription(1))
  await push.subscribe(subscription(2))
  // Device 2's answer never comes back: the app dies with its send out.
  const held = holdSend()
  host.answer = (endpoint) => (endpoint === subscription(2).endpoint ? held.send() : 201)
  const abandoned = push.run()
  await held.reached
  // Device 1's answer came, and push.json records it before the crash: wait for that record on disk,
  // however long the machine takes, so the next app never starts before it.
  const recorded = async () => (await host.stored()).find(({ endpoint }) => endpoint === subscription(1).endpoint)?.delivered.length
  while (!await recorded()) await delay(5)
  host.answer = () => 201
  await (await host.push({ reminder })).run()
  // The dead app's pass ends here, before the test's folder goes: its held send fails, and it records nothing.
  held.answer(500)
  await abandoned
  // Only device 2, whose send was out at the crash, hears it again: S2.3's crash rule, one more to that device.
  assert.deepEqual({ first: host.sentTo(1), second: host.sentTo(2) }, { first: 1, second: 2 })
})
