import { seedLegacyTodo } from '../src/testing/legacy-todo.ts'
import assert from 'node:assert/strict'
import { createECDH, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request, type IncomingHttpHeaders } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { board, BoardError, type Board, type MessageView } from '@vercel/board'
import { setupBoard } from '../src/host/grants.ts'
import { createApp } from '../src/server/app.ts'
import { guardReason } from '../src/server/guard.ts'
import { createPush, type PushSubscription } from '../src/server/push.ts'
import { guideRecord } from '../src/server/guide-ui.ts'
import { createSendWork } from '../src/server/send-work.ts'
import { createStateWriter } from '../src/server/writer.ts'
import { guideFingerprint, guideRid } from '../src/shared/guide.ts'
import type { Intent } from '../src/shared/layout.ts'
import { sha256, withoutDigest } from './digest.ts'
import { createT3Fake, startBoardServer } from '../src/testing/index.ts'

type Labels = Record<string, string>
type Headers = Record<string, string | string[] | undefined>
/** A UI write's answer: its post's rid and its root's state, or why it was refused. */
type WriteBody = { rid: string; state: Labels; refused?: string }
type Thread = { message: MessageView }

/** A promise and the function that resolves it. */
function deferred() {
  let resolve = () => {}
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const settings = { login: 'user@example.com', host: 'devchat.example.test', httpsPort: 8443, allowlist: ['example'] }
/** A new rid in the UI namespace, as the browser makes one per write. */
const uiRid = () => `ui-${randomUUID()}`
/** What `tailscale serve` and a browser on the devchat page send. */
const browser: Headers = {
  Host: 'devchat.example.test:8443',
  'Tailscale-User-Login': 'user@example.com',
  'Sec-Fetch-Site': 'same-origin',
  Origin: 'https://devchat.example.test:8443',
  'Content-Type': 'application/json',
}

/**
 * A real `vb serve` with devchat's grants, a state writer, and the app with its UI route on
 * loopback. `openBoard` lets a test watch the writer's board calls.
 */
async function startHost(t: TestContext, {
  withGuard = true, openBoard = () => board(), readBoard = () => board(), httpsPort = settings.httpsPort, host = settings.host, bridge, push, loopbackAliases, t3, sendWork, machines = {},
}: {
  withGuard?: boolean; openBoard?: () => Board; readBoard?: () => Board; httpsPort?: number; host?: string
  bridge?: NonNullable<Parameters<typeof createApp>[0]['ui']>['bridge']
  t3?: NonNullable<Parameters<typeof createApp>[0]['ui']>['t3']
  sendWork?: NonNullable<Parameters<typeof createApp>[0]['ui']>['sendWork']
  /** The host's machine map, which the writer derives a root's `env` from. */
  machines?: Record<string, string>
  /** Push on or off, over a sender that fails the test if called; without it the app has no push. */
  push?: 'on' | 'off'
  loopbackAliases?: string[]
} = {}) {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), settings.login, () => {})
  const dir = await mkdtemp(join(tmpdir(), 'devchat-ui-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const writer = createStateWriter({ settings: { allowlist: ['example'], machines }, stateFile: join(dir, 'app-state.json'), openBoard })
  const pushFile = join(dir, 'push.json')
  const pushing = push && await createPush({ enabled: push === 'on', file: pushFile, send: () => assert.fail('no push is sent here') })
  const app = createApp({ version: '0.0.0', openBoard: readBoard, ...(pushing ? { push: pushing } : {}), ui: {
    settings: { ...settings, host, httpsPort }, guard: withGuard ? guardReason : undefined, writer,
    ...(bridge ? { bridge } : {}), ...(loopbackAliases ? { loopbackAliases } : {}), ...(t3 ? { t3 } : {}), ...(sendWork ? { sendWork } : {}),
  } })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const port = (app.address() as AddressInfo).port
  const owner = board()

  /** An HTTP call to the app; `node:http`, because `fetch` cannot set `Host`. */
  const call = (path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Headers; body?: unknown } = {}) => {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    // A browser frames every body with its length; node frames a DELETE body only when told it.
    const length = text === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(text)) }
    // Raw header lines, so a test can send one header twice.
    const sent = Object.entries({ ...browser, ...length, ...headers }).flatMap(([name, value]) => [value ?? []].flat().flatMap((one) => [name, one]))
    return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; json: <T = WriteBody>() => T }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, headers: sent }, (res) => {
        let text = ''
        res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk })
          .on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: <T>() => JSON.parse(text) as T }))
      })
      req.on('error', reject)
      req.end(text)
    })
  }
  /** A UI write; an object body without a `rid` gets a new one. */
  const write = (body: unknown, headers: Headers = {}) => call('/api/ui/posts', {
    method: 'POST', headers, body: typeof body === 'object' && body !== null && !('rid' in body) ? { rid: uiRid(), ...body } : body,
  })
  /** An agent's intent, posted in `inbox` as the tailnet login. */
  const submit = async (intent: Intent) => {
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: 'inbox', text: JSON.stringify(intent), id: intent.rid } })
    assert.equal(response.status, 201, response.body)
  }
  const messages = async (channel: string) => {
    const all: MessageView[] = []
    for (let page = await owner.channel(channel).messages({ after: '0' }); page.messages.length > 0;
      page = await owner.channel(channel).messages({ after: page.cursor })) all.push(...page.messages)
    return all
  }
  /** The app's post for `rid` without its `digest`, which tests check on their own. */
  const posted = async (rid: string) => withoutDigest(await owner.posted(`app:${rid}`))
  /** The endpoints push keeps, from its file, or none before it has one. */
  const subscriptions = async () => {
    try {
      return (JSON.parse(await readFile(pushFile, 'utf8')) as { subscriptions: PushSubscription[] }).subscriptions.map(({ endpoint }) => endpoint)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
  /** A post as the tailnet login, the way a client writes a guidance record in `guide/*`. */
  const asClient = server.tailnet.request
  return { owner, writer, call, write, submit, messages, posted, subscriptions, port, asClient }
}

const agent = { v: 1, by: 'laptop-claude' } as const

test('The route refuses a wrong login, a wrong Host, a cross-origin request, a non-POST write, and guarded text, and writes nothing', async (t) => {
  const host = await startHost(t)
  const todo = { kind: 'todo', text: 'Review the handoff.' }
  const cases: [string, Promise<{ status: number | undefined }>, number][] = [
    ['wrong login', host.write(todo, { 'Tailscale-User-Login': 'other@example.com' }), 403],
    ['no login', host.write(todo, { 'Tailscale-User-Login': undefined }), 403],
    ['wrong Host', host.write(todo, { Host: '127.0.0.1' }), 403],
    ['Host without the HTTPS port', host.write(todo, { Host: 'devchat.example.test' }), 403],
    ['Host with another port', host.write(todo, { Host: 'devchat.example.test:443' }), 403],
    ['another host on the port', host.write(todo, { Host: 'other.example.test:8443' }), 403],
    ['Host in other case', host.write(todo, { Host: 'DEVCHAT.example.test:8443' }), 403],
    ['Host sent twice', host.write(todo, { Host: ['devchat.example.test:8443', 'devchat.example.test:8443'] }), 403],
    ['Origin with the default port', host.write(todo, { Origin: 'https://devchat.example.test' }), 403],
    ['cross-site request', host.write(todo, { 'Sec-Fetch-Site': 'cross-site' }), 403],
    ['same-site request', host.write(todo, { 'Sec-Fetch-Site': 'same-site' }), 403],
    ['no Sec-Fetch-Site', host.write(todo, { 'Sec-Fetch-Site': undefined }), 403],
    ['other Origin', host.write(todo, { Origin: 'https://evil.example.test' }), 403],
    ['no Origin', host.write(todo, { Origin: undefined }), 403],
    ['form post', host.write('kind=todo&text=x', { 'Content-Type': 'application/x-www-form-urlencoded' }), 415],
    ['PUT', host.call('/api/ui/posts', { method: 'PUT', body: todo }), 405],
    ['GET', host.call('/api/ui/posts'), 405],
    ['guarded text', host.write({ kind: 'todo', text: 'api_key=<secret>' }), 422],
    ['a credential in repo', host.write({ kind: 'todo', text: 'Review the handoff.', repo: 'example/ghp_abcdefghijklmnopqrstuvwx' }), 422],
    ['repo not a GitHub name', host.write({ kind: 'todo', text: 'Review the handoff.', repo: 'example/foo bar' }), 400],
    ['repo named ..', host.write({ kind: 'todo', text: 'Review the handoff.', repo: 'example/..' }), 400],
    ['owner over 39 characters', host.write({ kind: 'todo', text: 'Review the handoff.', repo: `${'e'.repeat(40)}/project` }), 400],
    ['owner with an edge hyphen', host.write({ kind: 'todo', text: 'Review the handoff.', repo: 'example-/project' }), 400],
    ['repo over 100 characters', host.write({ kind: 'todo', text: 'Review the handoff.', repo: `example/${'p'.repeat(101)}` }), 400],
    ['rid outside the UI namespace', host.write({ ...todo, rid: 'work-9' }), 400],
    ['guarded reply text', host.write({ kind: 'answer', root: 'work-1', text: 'Check /home/someone/notes.txt' }), 422],
    ['a read with a wrong login', host.call('/api/ui/needs-you', { headers: { 'Tailscale-User-Login': 'other@example.com' } }), 403],
    ['a read with a wrong Host', host.call('/api/ui/needs-you', { headers: { Host: 'localhost' } }), 403],
  ]
  for (const [name, response, status] of cases) assert.equal((await response).status, status, name)
  assert.deepEqual([...await host.messages('todos'), ...await host.messages('work')], [])
  // The same request with the browser's headers goes through.
  assert.equal((await host.write(todo)).status, 201)
})

test('On HTTPS port 443 the route takes the bare Host and Origin, and refuses the explicit :443', async (t) => {
  const host = await startHost(t, { httpsPort: 443 })
  const todo = { kind: 'todo', text: 'Review the handoff.' }
  const bare = { Host: 'devchat.example.test', Origin: 'https://devchat.example.test' }
  assert.equal((await host.write(todo, { ...bare, Host: 'devchat.example.test:443' })).status, 403)
  assert.equal((await host.write(todo, { ...bare, Origin: 'https://devchat.example.test:443' })).status, 403)
  assert.equal((await host.write(todo, { ...bare, Host: 'devchat.example.test:8443' })).status, 403)
  assert.equal((await host.write(todo)).status, 403, 'the :8443 headers of another install')
  assert.deepEqual(await host.messages('todos'), [])
  assert.equal((await host.write(todo, bare)).status, 201)
})

test('The dev host takes 127.0.0.1 and localhost at its port, each with its own Origin, and names both when it refuses a Host', async (t) => {
  const host = await startHost(t, { host: '127.0.0.1', httpsPort: 5180, loopbackAliases: ['localhost'] })
  const todo = { kind: 'todo', text: 'Review the handoff.' }
  for (const name of ['127.0.0.1:5180', 'localhost:5180']) {
    const page = { Host: name, Origin: `https://${name}` }
    assert.equal((await host.call('/api/ui/needs-you', { headers: page })).status, 200, `a read at ${name}`)
    assert.equal((await host.write(todo, page)).status, 201, `a write at ${name}`)
  }
  // The Origin must be the page's own Host: one loopback name's page does not write through the other.
  assert.equal((await host.write(todo, { Host: 'localhost:5180', Origin: 'https://127.0.0.1:5180' })).status, 403)
  assert.equal((await host.write(todo, { Host: '127.0.0.1:5180', Origin: 'https://localhost:5180' })).status, 403)
  // Only the names it was given, at its own port.
  for (const name of ['localhost:5181', 'localhost', '[::1]:5180', 'devchat.example.test:5180']) {
    const refused = await host.call('/api/ui/needs-you', { headers: { Host: name } })
    assert.equal(refused.status, 403, name)
    assert.deepEqual(refused.json(), { error: 'wrong host', hosts: ['127.0.0.1:5180', 'localhost:5180'] }, name)
  }
  assert.equal((await host.messages('todos')).length, 2)
})

/** A raw HTTP/1.0 request with no `Host` line, which `node:http` cannot send; resolves to the status line and body. */
function withoutHost(port: number, path: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.end(`GET ${path} HTTP/1.0\r\nTailscale-User-Login: user@example.com\r\n\r\n`))
    let text = ''
    socket.setEncoding('utf8').on('data', (chunk: string) => { text += chunk }).on('error', reject)
      .on('end', () => resolve({ status: Number(text.split(' ')[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) }))
  })
}

test('The route refuses a Host with a trailing dot, and a request with no Host, as a wrong host', async (t) => {
  for (const [route, name] of [[await startHost(t), 'devchat.example.test.:8443'], [await startHost(t, { host: '127.0.0.1', httpsPort: 5180, loopbackAliases: ['localhost'] }), 'localhost.:5180']] as const) {
    const refused = await route.call('/api/ui/needs-you', { headers: { Host: name } })
    assert.equal(refused.status, 403, name)
    assert.equal(refused.json<{ error: string }>().error, 'wrong host', name)
    const bare = await withoutHost(route.port, '/api/ui/needs-you')
    assert.equal(bare.status, 403, `no Host, beside ${name}`)
    assert.equal((JSON.parse(bare.body) as { error: string }).error, 'wrong host')
  }
})

test('The route will not take loopback aliases beside a host that is not loopback', async (t) => {
  await assert.rejects(startHost(t, { loopbackAliases: ['localhost'] }), /loopback/)
  await assert.rejects(startHost(t, { host: 'laptop.example.ts.net', httpsPort: 5180, loopbackAliases: ['localhost'] }), /loopback/)
})

test('A production route refuses localhost and does not say its own name when it refuses a Host', async (t) => {
  const host = await startHost(t)
  const todo = { kind: 'todo', text: 'Review the handoff.' }
  for (const name of ['localhost:8443', '127.0.0.1:8443']) {
    const refused = await host.call('/api/ui/needs-you', { headers: { Host: name } })
    assert.equal(refused.status, 403, name)
    // A DNS-rebinding page reads this answer: it must not learn the host's tailnet name.
    assert.deepEqual(refused.json(), { error: 'wrong host' }, name)
    assert.equal((await host.write(todo, { Host: name, Origin: `https://${name}` })).status, 403, name)
  }
  assert.deepEqual(await host.messages('todos'), [])
})

test('The route refuses every write while its guard is missing', async (t) => {
  const host = await startHost(t, { withGuard: false })
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Goal.' })
  await host.writer.pass()
  const before = await host.messages('work')
  for (const body of [
    { kind: 'todo', text: 'Review the handoff.' },
    { kind: 'work', text: 'A goal.' },
    { kind: 'answer', root: 'work-1', text: 'Yes.' },
    { kind: 'done', root: 'work-1' },
  ]) assert.equal((await host.write(body)).status, 503, body.kind)
  assert.deepEqual(await host.messages('todos'), [])
  assert.deepEqual(await host.messages('work'), before)
})

test('A UI post carries by=user and the browser\'s UI rid; no request field sets by, labels, or status', async (t) => {
  // That no intent yields by=user: writer.test.ts, "Ingest: kind=answer, by=user, …".
  const host = await startHost(t)
  const root = await host.write({ kind: 'work', text: 'Ship the export.', repo: 'Example/project' })
  assert.equal(root.status, 201)
  const { rid, state } = root.json()
  assert.match(rid, /^ui-[0-9a-f-]{36}$/)
  assert.deepEqual(state, { status: 'open', stage: 'planned' })
  const stored = await host.posted(rid)
  assert.equal(stored.channel, 'work')
  assert.deepEqual(stored.labels, { rid, by: 'user', repo: 'Example/project', status: 'open', stage: 'planned' })

  const todo = (await host.write({ kind: 'todo', text: 'Review the handoff.' })).json()
  assert.equal((await host.posted(todo.rid)).channel, 'todos')
  assert.deepEqual((await host.posted(todo.rid)).labels, { rid: todo.rid, by: 'user', status: 'open' })

  for (const extra of [{ by: 'laptop-claude' }, { rid: 'chosen' }, { rid: uiRid().toUpperCase() }, { labels: { by: 'agent' } }, { status: 'done' }]) {
    assert.equal((await host.write({ kind: 'todo', text: 'Review.', ...extra })).status, 400, JSON.stringify(extra))
  }
  assert.equal((await host.write({ kind: 'todo', text: 'Review.', repo: 'stranger/project' })).json().refused, 'repo')
  assert.equal((await host.messages('todos')).length, 1)
})

test('A UI reply sets ask=answered and turn; Resolve sets status=done, and a later reply reopens the thread', async (t) => {
  const host = await startHost(t)
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Goal.', repo: 'example/project' })
  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'Started.' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?', block: 1 })
  await host.writer.pass()
  assert.deepEqual((await host.posted('work-1')).labels.ask, 'open')

  // `re` must name a question in this thread.
  assert.equal((await host.write({ kind: 'answer', root: 'work-1', re: 'note-1', text: '8443.' })).json().refused, 're')
  assert.equal((await host.write({ kind: 'answer', root: 'work-1', re: 'missing', text: '8443.' })).json().refused, 're')

  const answer = await host.write({ kind: 'answer', root: 'work-1', re: 'ask-1', text: '8443.' })
  assert.equal(answer.status, 201)
  const answerRid = answer.json().rid
  const answered = { rid: 'work-1', by: 'laptop-claude', repo: 'example/project', status: 'blocked', stage: 'started', ask: 'answered', turn: answerRid }
  assert.deepEqual(answer.json().state, { status: 'blocked', stage: 'started', ask: 'answered', turn: answerRid })
  assert.deepEqual((await host.posted('work-1')).labels, answered)
  assert.deepEqual((await host.posted(answerRid)).labels, { rid: answerRid, by: 'user', kind: 'answer', re: 'ask-1', local: '1' })
  // Answering a blocking question moves the item from the first Needs you list to the second.
  const needsYou = (await host.call('/api/ui/needs-you')).json<{ open: Thread[]; answered: Thread[] }>()
  assert.deepEqual([needsYou.open.length, needsYou.answered.map(({ message }) => message.labels.rid)], [0, ['work-1']])

  const done = await host.write({ kind: 'done', root: 'work-1' })
  assert.equal(done.status, 201)
  const resolved = await host.posted(done.json().rid)
  assert.equal(resolved.text, 'Resolved.')
  assert.deepEqual(resolved.labels, { rid: done.json().rid, by: 'user', kind: 'done' })
  assert.deepEqual((await host.posted('work-1')).labels, { rid: 'work-1', by: 'laptop-claude', repo: 'example/project', status: 'done', stage: 'started' })

  const reopen = await host.write({ kind: 'answer', root: 'work-1', text: 'One more thing.' })
  assert.deepEqual(reopen.json().state, { status: 'open', stage: 'started', ask: 'answered', turn: reopen.json().rid })
  assert.deepEqual((await host.posted(reopen.json().rid)).labels, { rid: reopen.json().rid, by: 'user', kind: 'answer', local: '1' })

  // A todo resolves from the UI; answers go to work items only, and never to a reply.
  const todo = (await host.write({ kind: 'todo', text: 'Review the handoff.' })).json().rid
  assert.equal((await host.write({ kind: 'answer', root: todo, text: 'Hi.' })).json().refused, 'root')
  assert.equal((await host.write({ kind: 'answer', root: 'ask-1', text: 'Hi.' })).json().refused, 'root')
  assert.equal((await host.write({ kind: 'done', root: 'missing' })).status, 404)
  assert.deepEqual((await host.write({ kind: 'done', root: todo })).json().state, { status: 'done' })
})

test('The read endpoints give Needs you, channels, open or resolved threads, and one thread', async (t) => {
  const host = await startHost(t)
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Asks.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
  await host.submit({ ...agent, rid: 'work-2', kind: 'work', channel: 'work', text: 'Answered.', repo: 'example/two' })
  await seedLegacyTodo({ board: host.owner, todo: { ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Global todo.' } })
  await host.writer.pass()
  await host.write({ kind: 'answer', root: 'work-2', text: 'Go ahead.' })
  const done = (await host.write({ kind: 'todo', text: 'Resolved todo.', repo: 'example/one' })).json().rid
  await host.write({ kind: 'done', root: done })

  const rids = (threads: Thread[]) => threads.map(({ message }) => message.labels.rid).sort()
  const needsYou = (await host.call('/api/ui/needs-you')).json<{ open: Thread[]; answered: Thread[] }>()
  assert.deepEqual(rids(needsYou.open), ['work-1'])
  assert.deepEqual(rids(needsYou.answered), ['work-2'])
  assert.deepEqual((await host.call('/api/ui/channels')).json<unknown>(), { repos: ['example/one', 'example/two'] })

  const list = async (query: string) => rids((await host.call(`/api/ui/threads?${query}`)).json<{ threads: Thread[] }>().threads)
  assert.deepEqual(await list('channel=todos'), ['todo-1'])
  assert.deepEqual(await list('channel=todos&resolved=1'), [done])
  assert.deepEqual(await list('channel=work&repo=example/one'), ['work-1'])
  assert.equal((await host.call('/api/ui/threads?channel=inbox')).status, 400)

  const thread = (await host.call('/api/ui/thread?rid=work-1')).json<{ root: MessageView; replies: MessageView[] }>()
  assert.equal(thread.root.labels.rid, 'work-1')
  assert.deepEqual(thread.replies.map(({ labels }) => labels.rid), ['ask-1'])
  assert.equal((await host.call('/api/ui/thread?rid=ask-1')).status, 404)
  assert.equal((await host.call('/api/ui/thread?rid=app')).status, 404, 'the inbox marker is not a thread')
  assert.equal((await host.call('/api/ui/needs-you', { method: 'POST', body: {} })).status, 405)
  assert.equal((await host.call('/api/ui/other')).status, 404)
})

test('Writes serialize with pass(): a UI write never runs while an ingest pass is on the board', async (t) => {
  const log: string[] = []
  let handles = 0
  let hold: ReturnType<typeof deferred> | null = null
  const passHeld = deferred()
  const uiCalled = deferred()
  /** A board whose calls are logged by handle; the first `schedules` call of a pass waits on `hold`. */
  const openBoard = (): Board => {
    const handle = board()
    const tag = `board-${++handles}`
    const watch = <A extends unknown[], R>(name: string, call: (...args: A) => Promise<R>) => async (...args: A) => {
      log.push(tag)
      if (tag !== 'board-1') uiCalled.resolve()
      if (name === 'schedules' && hold) {
        passHeld.resolve()
        await hold.promise
      }
      return call(...args)
    }
    return {
      ...handle,
      post: watch('post', handle.post) as Board['post'],
      reply: watch('reply', handle.reply) as Board['reply'],
      posted: watch('posted', handle.posted),
      thread: watch('thread', handle.thread) as Board['thread'],
      label: watch('label', handle.label),
      schedules: watch('schedules', handle.schedules),
    }
  }
  const host = await startHost(t, { openBoard })
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Goal.' })

  hold = deferred()
  const pass = host.writer.pass()
  await passHeld.promise
  const write = host.write({ kind: 'todo', text: 'Written during a pass.' })
  // The UI write has had time to reach the board, had nothing kept it waiting.
  const raced = await Promise.race([uiCalled.promise.then(() => 'interleaved'), delay(500).then(() => 'waited')])
  assert.equal(raced, 'waited')
  hold.resolve()
  await pass
  assert.equal((await write).status, 201)

  const runs = log.filter((tag, index) => tag !== log[index - 1])
  assert.deepEqual(runs, ['board-1', 'board-2'], 'each handle\'s calls are one run: the pass, then the UI write')
  assert.ok((await host.messages('work')).length === 1 && (await host.messages('todos')).length === 1)
})

test('A root without status is open: the open list shows it and pages to the end', async (t) => {
  const host = await startHost(t)
  // Roots as a crash between the post and its fold leaves them: no `status` yet.
  const open = Array.from({ length: 105 }, (_, index) => `raw-${index}`)
  for (const rid of open) await host.owner.post('todos', { id: `app:${rid}`, text: `Todo ${rid}.`, labels: { rid, by: 'user' } })
  const done = (await host.write({ kind: 'todo', text: 'Resolved todo.' })).json().rid
  await host.write({ kind: 'done', root: done })

  const listed: string[] = []
  const pages: number[] = []
  for (let before: string | null = null; ;) {
    const page: { threads: Thread[]; older: string | null } = (await host.call(`/api/ui/threads?channel=todos${before ? `&before=${encodeURIComponent(before)}` : ''}`))
      .json()
    pages.push(page.threads.length)
    listed.push(...page.threads.map(({ message }) => message.labels.rid ?? ''))
    if (page.older === null) break
    before = page.older
  }
  assert.deepEqual(listed.sort(), [...open].sort())
  // Every page but the last holds a full page of open threads, though a resolved one sits among them.
  assert.ok(pages.length >= 2 && pages.slice(0, -1).every((count) => count >= 50), `pages: ${pages.join(', ')}`)
})

test('A retried UI write replays: the same rid and body answer 200 with one post; another body answers 409', async (t) => {
  const host = await startHost(t)
  const body = { rid: uiRid(), kind: 'todo', text: 'Review the handoff.', repo: 'example/project' }
  const first = await host.write(body)
  assert.equal(first.status, 201)
  const retry = await host.write(body)
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.json(), first.json())
  assert.deepEqual((await host.messages('todos')).map(({ labels }) => labels.rid), [body.rid])

  for (const other of [{ text: 'Another text.' }, { repo: 'example/other' }, { kind: 'work' }]) {
    const response = await host.write({ ...body, ...other })
    assert.deepEqual([response.status, response.json().refused], [409, 'conflict'], JSON.stringify(other))
  }
  const done = { rid: uiRid(), kind: 'done', root: body.rid }
  assert.equal((await host.write(done)).status, 201)
  assert.equal((await host.write({ ...done, kind: 'answer', text: 'Hi.' })).status, 404, 'an answer never goes under a todo')
  assert.equal((await host.write({ rid: done.rid, kind: 'todo', text: 'Resolved.' })).status, 409)
  assert.equal((await host.messages('todos')).length, 2)
  assert.equal((await host.messages('work')).length, 0)

  // A retry repairs a write that stopped after its post: the replay folds the thread.
  const crashed = uiRid()
  await host.owner.post('work', { id: `app:${crashed}`, text: 'A goal.', labels: { rid: crashed, by: 'user', digest: sha256('A goal.') } })
  const repaired = await host.write({ rid: crashed, kind: 'work', text: 'A goal.' })
  assert.deepEqual([repaired.status, repaired.json().state], [200, { status: 'open', stage: 'planned' }])
  assert.equal((await host.posted(crashed)).labels.status, 'open')

  // A post without `digest` was not written as this body, so it never matches (devchat#6).
  const undigested = uiRid()
  await host.owner.post('work', { id: `app:${undigested}`, text: 'A goal.', labels: { rid: undigested, by: 'user' } })
  assert.equal((await host.write({ rid: undigested, kind: 'work', text: 'A goal.' })).status, 409)
})

test('Ingest refuses an intent whose rid is in the UI namespace, so no agent claims a UI rid', async (t) => {
  const host = await startHost(t)
  for (const rid of [uiRid(), 'UI-claimed', 'ui-x']) {
    await host.submit({ ...agent, rid, kind: 'todo', channel: 'todos', text: 'Claimed.' })
  }
  await host.writer.pass()
  assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.rid === undefined && !labels.applied).map(({ labels }) => labels.refused),
    ['rid', 'rid', 'rid'])
  assert.deepEqual(await host.messages('todos'), [])
})

test('Ingest replays an agent intent with a ui- rid whose canonical post it already wrote, and refuses one that names a UI post', async (t) => {
  const host = await startHost(t)
  // An intent applied before the reservation, or before a crash moved `applied`: its canonical post exists.
  const legacy = { ...agent, rid: 'ui-legacy', kind: 'todo', channel: 'todos', text: 'Written before a crash.' } as const
  await host.owner.post('todos', { id: 'app:ui-legacy', text: legacy.text, labels: { rid: legacy.rid, by: legacy.by, digest: sha256(legacy.text) } })
  await host.submit(legacy)
  // A UI post, then an agent intent that reuses its rid.
  const ui = (await host.write({ kind: 'todo', text: 'From the UI.' })).json().rid
  await host.submit({ ...agent, rid: ui, kind: 'todo', channel: 'todos', text: 'From the UI.' })
  await host.writer.pass()

  const refused = (await host.messages('inbox')).filter(({ labels }) => labels.rid === undefined && !labels.applied)
    .map(({ text, labels }) => [JSON.parse(text).rid, labels.refused ?? null])
  assert.deepEqual(refused, [['ui-legacy', null], [ui, 'rid']])
  assert.deepEqual((await host.posted('ui-legacy')).labels, { rid: 'ui-legacy', by: 'laptop-claude', status: 'open' })
  assert.deepEqual((await host.posted(ui)).labels, { rid: ui, by: 'user', status: 'open' })
  assert.equal((await host.messages('todos')).length, 2)
})

test('A deleted root leaves every list and its thread read', async (t) => {
  const host = await startHost(t)
  const kept = (await host.write({ kind: 'todo', text: 'Kept.', repo: 'example/kept' })).json().rid
  const gone = (await host.write({ kind: 'todo', text: 'Deleted.', repo: 'example/gone' })).json().rid
  const resolved = (await host.write({ kind: 'todo', text: 'Resolved, then deleted.' })).json().rid
  await host.write({ kind: 'done', root: resolved })
  for (const rid of [gone, resolved]) await host.owner.delete((await host.posted(rid)).id)

  const list = async (query: string) => (await host.call(`/api/ui/threads?${query}`)).json<{ threads: Thread[] }>().threads.map(({ message }) => message.id)
  assert.deepEqual(await list('channel=todos'), [(await host.posted(kept)).id])
  assert.deepEqual(await list('channel=todos&resolved=1'), [])
  assert.deepEqual((await host.call('/api/ui/channels')).json<unknown>(), { repos: ['example/kept'] })
  assert.equal((await host.call(`/api/ui/thread?rid=${gone}`)).status, 404)
})

/**
 * A read board that runs a write once, just before its first `ask=answered` threads read or its
 * first thread read: a change that lands between two reads of one request.
 */
function racingBoard() {
  let pending: { method: 'threads' | 'thread'; run: () => Promise<unknown> } | null = null
  const before = async (method: 'threads' | 'thread', matches: boolean) => {
    if (pending?.method !== method || !matches) return
    const { run } = pending
    pending = null
    await run()
  }
  const openBoard = (): Board => {
    const handle = board()
    return {
      ...handle,
      threads: (async (query: Parameters<Board['threads']>[0]) => {
        await before('threads', Array.isArray(query?.label) && query.label.includes('ask=answered'))
        return handle.threads(query)
      }) as Board['threads'],
      thread: (async (...args: Parameters<Board['thread']>) => {
        await before('thread', true)
        return handle.thread(...args)
      }) as Board['thread'],
    }
  }
  return {
    openBoard,
    beforeAnsweredRead: (run: () => Promise<unknown>) => { pending = { method: 'threads', run } },
    beforeThreadRead: (run: () => Promise<unknown>) => { pending = { method: 'thread', run } },
    ran: () => pending === null,
  }
}

/** A work item with a blocking question, through ingest. */
async function blockedItem(host: Awaited<ReturnType<typeof startHost>>) {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Goal.' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?', block: 1 })
  await host.writer.pass()
}

const needsYouRids = async (host: Awaited<ReturnType<typeof startHost>>) => {
  const { open, answered } = (await host.call('/api/ui/needs-you')).json<{ open: Thread[]; answered: Thread[] }>()
  return [open.map(({ message }) => message.labels.rid), answered.map(({ message }) => message.labels.rid)]
}

test('A thread answered between the two Needs you reads shows only under answered', async (t) => {
  const race = racingBoard()
  const host = await startHost(t, { readBoard: race.openBoard })
  await blockedItem(host)
  race.beforeAnsweredRead(() => host.write({ kind: 'answer', root: 'work-1', re: 'ask-1', text: '8443.' }))
  assert.deepEqual(await needsYouRids(host), [[], ['work-1']])
  assert.ok(race.ran(), 'the answer landed between the reads')
})

test('An answered blocked item resolved between the two Needs you reads shows in neither list', async (t) => {
  const race = racingBoard()
  const host = await startHost(t, { readBoard: race.openBoard })
  await blockedItem(host)
  await host.write({ kind: 'answer', root: 'work-1', re: 'ask-1', text: '8443.' })
  race.beforeAnsweredRead(() => host.write({ kind: 'done', root: 'work-1' }))
  assert.deepEqual(await needsYouRids(host), [[], []])
  assert.ok(race.ran(), 'the resolve landed between the reads')
})

test('A root deleted between its lookup and its thread read answers 404', async (t) => {
  const race = racingBoard()
  const host = await startHost(t, { readBoard: race.openBoard })
  const rid = (await host.write({ kind: 'todo', text: 'Deleted while read.' })).json().rid
  race.beforeThreadRead(async () => host.owner.delete((await host.posted(rid)).id))
  assert.equal((await host.call(`/api/ui/thread?rid=${rid}`)).status, 404)
  assert.ok(race.ran(), 'the delete landed between the reads')
})

test('A Board error on the UI post: duplicate_id answers 409 conflict with a JSON body; a 5xx answers 500 and writes nothing', async (t) => {
  const failure: { id: string; error: BoardError } = { id: '', error: new BoardError('duplicate_id', 'stubbed collision', 409) }
  /** The writer's board: the post with client ID `failure.id` fails with `failure.error`. */
  const openBoard = (): Board => {
    const handle = board()
    const fail = (input: string | { id?: string }) => typeof input !== 'string' && input.id === failure.id
    return { ...handle, post: (channel, input) => (fail(input) ? Promise.reject(failure.error) : handle.post(channel, input)) }
  }
  const host = await startHost(t, { openBoard })
  const rid = uiRid()
  failure.id = `app:${rid}`
  const taken = await host.write({ rid, kind: 'todo', text: 'Another author holds this ID.' })
  assert.deepEqual([taken.status, taken.json().refused], [409, 'conflict'])

  failure.error = new BoardError('unavailable', 'stubbed outage', 503)
  assert.equal((await host.write({ rid, kind: 'todo', text: 'Board is down.' })).status, 500)
  assert.deepEqual(await host.messages('todos'), [])
})

test('A UI retry of a post with an @handle replays with 200, though Board stored the mention resolved', async (t) => {
  const host = await startHost(t)
  // The tailnet login's first post makes it a Board actor with the handle `user`.
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Goal.' })
  await host.writer.pass()
  const body = { rid: uiRid(), kind: 'todo', text: 'Review with @user.' }
  assert.equal((await host.write(body)).status, 201)
  const stored = await host.owner.posted(`app:${body.rid}`)
  assert.notEqual(stored.text, body.text, 'Board resolved the mention')
  assert.equal(stored.labels.digest, sha256(body.text))

  const retry = await host.write(body)
  assert.deepEqual([retry.status, retry.json().rid], [200, body.rid])
  assert.equal((await host.write({ ...body, text: 'Review with @user later.' })).status, 409)
  // The answer under that thread too.
  const answer = { rid: uiRid(), kind: 'answer', root: 'work-1', text: 'Ask @user first.' }
  assert.equal((await host.write(answer)).status, 201)
  assert.equal((await host.write(answer)).status, 200)
  assert.equal((await host.messages('todos')).length, 1)
  assert.equal((await host.messages('work')).length, 2)
})

test('No UI write sets the digest label', async (t) => {
  const host = await startHost(t)
  const forged = await host.write({ kind: 'todo', text: 'Review.', digest: sha256('Another text.') })
  assert.equal(forged.status, 400)
  assert.deepEqual(await host.messages('todos'), [])
})

test('Search finds open and resolved threads in todos, work, and msg by their root or a reply, and nothing in other channels', async (t) => {
  const host = await startHost(t)
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the parrot exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'The walrus step is slow.' })
  await seedLegacyTodo({ board: host.owner, todo: { ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Feed the parrot.' } })
  await host.writer.pass()
  await host.write({ kind: 'done', root: 'todo-1' })
  // Words that sit only in an intent's JSON in inbox, or in another channel, never come back.
  await host.submit({ ...agent, rid: 'todo-bad', kind: 'todo', channel: 'todos', text: 'Pelican.', repo: 'other/one' })
  await host.writer.pass()
  await host.owner.post('sched', { text: 'A pelican schedule.' })
  const message = (await host.write({ kind: 'msg', text: 'Teach the parrot to queue.' })).json().rid

  type Found = { threads: Thread[] }
  const search = async (query: string) => {
    const response = await host.call(`/api/ui/search?${query}`)
    assert.equal(response.status, 200, query)
    return response.json<Found>().threads.map(({ message }) => message.labels.rid).sort()
  }
  assert.deepEqual(await search('q=parrot'), [message, 'todo-1', 'work-1'].sort(), 'a resolved todo, an open work item, and a message')
  assert.deepEqual(await search('q=parrot&channel=msg'), [message])
  assert.deepEqual(await search('q=walrus'), ['work-1'], 'a match in a reply')
  assert.deepEqual(await search('q=parrot&channel=todos'), ['todo-1'])
  assert.deepEqual(await search('q=pelican'), [])
  assert.deepEqual(await search('q=todo-bad'), [])
  assert.deepEqual(await search(`q=${encodeURIComponent('"parrot*) OR (')}`), [], 'search syntax is plain text')

  for (const [query, status] of [['q=', 400], [`q=${'x'.repeat(201)}`, 400], ['q=parrot&channel=inbox', 400], ['q=parrot&channel=sched', 400]] as const) {
    assert.equal((await host.call(`/api/ui/search?${query}`)).status, status, query)
  }
  assert.equal((await host.call('/api/ui/search?q=parrot', { headers: { 'Tailscale-User-Login': 'other@example.com' } })).status, 403)
  assert.equal((await host.call('/api/ui/search?q=parrot', { headers: { Host: 'localhost' } })).status, 403)
})

test('The user writes a message, answers and resolves under it, and reacts; reads give msg threads; a cross-site read answers 403 and every answer sends nosniff', async (t) => {
  const host = await startHost(t)
  const created = await host.write({ kind: 'msg', text: 'Rerun the nightly import.', repo: 'example/one' })
  assert.equal(created.status, 201)
  const root = created.json().rid
  assert.deepEqual((await host.posted(root)).labels, { rid: root, by: 'user', repo: 'example/one', status: 'open' })
  await host.submit({ v: 1, rid: 'queue-1', root, kind: 'queue', text: '', by: 'coordinator' })
  await host.submit({ ...agent, rid: 'ask-1', root, re: root, kind: 'ask', text: 'Today or tonight?' })
  await host.writer.pass()

  const rids = (threads: Thread[]) => threads.map(({ message }) => message.labels.rid)
  assert.deepEqual(rids((await host.call('/api/ui/threads?channel=msg')).json<{ threads: Thread[] }>().threads), [root])
  assert.deepEqual((await host.call('/api/ui/channels')).json<unknown>(), { repos: ['example/one'] })
  assert.deepEqual(rids((await host.call('/api/ui/needs-you')).json<{ open: Thread[] }>().open), [root])
  assert.equal((await host.call(`/api/ui/thread?rid=${root}`)).status, 200)

  const tap = await host.write({ kind: 'react', root, re: 'ask-1', react: 'up' })
  assert.equal(tap.status, 201)
  assert.deepEqual(tap.json().state, { status: 'open', ask: 'answered', turn: tap.json().rid })
  assert.equal((await host.posted('ask-1')).labels.react, 'up')
  // The user's own message takes a reaction too; a retry of that message still replays.
  const own = await host.write({ kind: 'react', root, re: root, react: 'up' })
  assert.equal(own.status, 201)
  assert.deepEqual((await host.posted(own.json().rid)).labels, { rid: own.json().rid, by: 'user', kind: 'react', react: 'up', re: root })
  assert.equal((await host.posted(root)).labels.react, 'up')
  assert.equal((await host.write({ kind: 'msg', rid: root, text: 'Rerun the nightly import.', repo: 'example/one' })).status, 200)
  const typed = await host.write({ kind: 'answer', root, text: 'Tonight.' })
  assert.equal(typed.status, 201)
  // The user's replies are answers and reactions: none takes a reaction.
  for (const re of [typed.json().rid, tap.json().rid]) {
    assert.equal((await host.write({ kind: 'react', root, re, react: 'up' })).json<{ refused: string }>().refused, 're', re)
  }
  assert.deepEqual((await host.write({ kind: 'done', root })).json().state, { status: 'done' })

  const crossSite = await host.call('/api/ui/needs-you', { headers: { 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(crossSite.status, 403)
  assert.equal((await host.call('/api/ui/needs-you', { headers: { 'Sec-Fetch-Site': undefined } })).status, 200, 'curl sends no Fetch Metadata')
  assert.equal((await host.call('/api/ui/needs-you', { headers: { 'Sec-Fetch-Site': 'none' } })).status, 200, 'the address bar')
  for (const site of ['same-site', 'other', ['same-origin', 'same-origin']]) {
    assert.equal((await host.call('/api/ui/needs-you', { headers: { 'Sec-Fetch-Site': site } })).status, 403, String(site))
  }
  for (const response of [crossSite, tap, await host.call('/api/ui/channels')]) assert.equal(response.headers['x-content-type-options'], 'nosniff')
})

test('A UI route answer sends nosniff when a read fails on the board', async (t) => {
  const host = await startHost(t, { readBoard: () => { throw new Error('the board is down') } })
  const failed = await host.call('/api/ui/needs-you')
  assert.equal(failed.status, 500)
  assert.equal(failed.headers['x-content-type-options'], 'nosniff')
})

test('Send again reaches the bridge only through the UI route and its guards; an intent cannot ask for it', async (t) => {
  const [held, sent, other] = [uiRid(), uiRid(), uiRid()]
  const asked: string[] = []
  const requests = new Set<string>()
  const host = await startHost(t, {
    bridge: {
      async resend(delivery, request) {
        asked.push(delivery)
        if (delivery !== held) return delivery === sent ? 'sent' : requests.has(request) ? 'conflict' : 'refused'
        if (requests.has(request)) return 'used'
        requests.add(request)
        return 'resend'
      },
      resends: async () => ({ [held]: 2 }),
      stop: async () => 'refused',
      deliveries: async (rids) => Object.fromEntries(rids.filter((rid) => rid === held).map((rid) => [rid, 'uncertain' as const])),
    },
  })
  const resend = (delivery: string) => ({ kind: 'resend', rid: uiRid(), delivery })
  // The request's rid reaches the bridge: the same body again is a replay, answered 200.
  const once = resend(held)
  assert.equal((await host.write(once)).status, 201)
  // A replay says what came of the request: here the bridge already sent it.
  const replay = await host.write(once)
  assert.deepEqual([replay.status, replay.json().state], [200, 'used'])
  assert.deepEqual([...requests], [once.rid])
  const conflict = await host.write({ ...once, delivery: other })
  assert.deepEqual([conflict.status, conflict.json().refused], [409, 'conflict'])
  assert.equal((await host.write(resend(sent))).status, 200)
  const refused = await host.write(resend(other))
  assert.deepEqual([refused.status, refused.json().refused], [409, 'delivery'])
  for (const [headers, status] of [
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
    [{ Origin: 'https://elsewhere.example.test' }, 403],
    [{ 'Tailscale-User-Login': 'someone@example.com' }, 403],
  ] as const) assert.equal((await host.write(resend(held), headers)).status, status, JSON.stringify(headers))
  assert.equal((await host.write({ ...resend(held), delivery: 'msg-1' })).status, 400, 'only a UI message is delivered')
  assert.equal((await host.write({ ...resend(held), by: 'user' })).status, 400)
  assert.deepEqual(asked, [held, held, other, sent, other])

  const read = await host.call(`/api/ui/deliveries?rid=${held}&rid=${other}`)
  assert.deepEqual([read.status, read.json<object>()], [200, { deliveries: { [held]: 'uncertain' }, resends: { [held]: 2 } }])
  // None asked: the bridge still answers the deliveries that show asked or not.
  const none = await host.call('/api/ui/deliveries')
  assert.deepEqual([none.status, none.json<object>()], [200, { deliveries: {}, resends: { [held]: 2 } }])
  assert.equal((await host.call(`/api/ui/deliveries?${Array.from({ length: 51 }, () => `rid=${uiRid()}`).join('&')}`)).status, 400)

  await host.submit({ v: 1, by: 'coordinator', rid: 'resend-1', kind: 'resend', delivery: held } as unknown as Intent)
  await host.writer.pass()
  assert.equal((await host.messages('inbox')).find(({ text }) => text.includes('resend-1'))?.labels.refused, 'invalid')
  assert.deepEqual(asked, [held, held, other, sent, other])
})

test('Stop trying reaches the bridge only through the UI route and its guards, with its rid bound to one delivery; an intent cannot ask for it', async (t) => {
  const [paused, other] = [uiRid(), uiRid()]
  const stops = new Map<string, string>()
  const host = await startHost(t, {
    bridge: {
      resend: async () => 'refused',
      async stop(delivery, request) {
        const bound = stops.get(request)
        if (bound) return bound === delivery ? 'replay' : 'conflict'
        if (delivery !== paused) return 'refused'
        stops.set(request, delivery)
        return 'stopped'
      },
      deliveries: async () => ({}),
      resends: async () => ({}),
    },
  })
  const stop = { kind: 'stop', rid: uiRid(), delivery: paused }
  for (const [headers, status] of [
    [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
    [{ Origin: 'https://elsewhere.example.test' }, 403],
    [{ 'Tailscale-User-Login': 'someone@example.com' }, 403],
  ] as const) assert.equal((await host.write(stop, headers)).status, status, JSON.stringify(headers))
  assert.equal(stops.size, 0)
  assert.equal((await host.write(stop)).status, 201)
  const replay = await host.write(stop)
  assert.deepEqual([replay.status, replay.json().state], [200, 'replay'])
  const conflict = await host.write({ ...stop, delivery: other })
  assert.deepEqual([conflict.status, conflict.json().refused], [409, 'conflict'])
  const refused = await host.write({ kind: 'stop', rid: uiRid(), delivery: other })
  assert.deepEqual([refused.status, refused.json().refused], [409, 'delivery'])
  assert.equal((await host.write({ ...stop, by: 'user' })).status, 400)

  await host.submit({ v: 1, by: 'coordinator', rid: 'stop-1', kind: 'stop', delivery: paused } as unknown as Intent)
  await host.writer.pass()
  assert.equal((await host.messages('inbox')).find(({ text }) => text.includes('stop-1'))?.labels.refused, 'invalid')
  assert.deepEqual([...stops], [[stop.rid, paused]])
})

test('Without a bridge, Send again is refused and no delivery has a state', async (t) => {
  const host = await startHost(t)
  const refused = await host.write({ kind: 'resend', rid: uiRid(), delivery: uiRid() })
  assert.deepEqual([refused.status, refused.json().refused], [409, 'delivery'])
  const stopped = await host.write({ kind: 'stop', rid: uiRid(), delivery: uiRid() })
  assert.deepEqual([stopped.status, stopped.json().refused], [409, 'delivery'])
  const read = await host.call(`/api/ui/deliveries?rid=${uiRid()}`)
  assert.deepEqual([read.status, read.json<object>()], [200, { deliveries: {}, resends: {} }])
})

/** A browser's `p256dh`: the P-256 public key of the private key with every byte `n`. */
const p256dh = (n: number) => {
  const key = createECDH('prime256v1')
  key.setPrivateKey(Buffer.alloc(32, n))
  return key.getPublicKey('base64url')
}

/** A subscription as a browser's `toJSON()` gives it, at a push service on the list. */
const subscription = (n: number, endpoint = `https://fcm.googleapis.com/fcm/send/device-${n}`) => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: p256dh(n), auth: Buffer.alloc(16, n).toString('base64url') },
})

test('Push subscriptions go through the write checks: each refusal stores nothing, and a 21st endpoint is refused', async (t) => {
  const host = await startHost(t, { push: 'on' })
  const path = '/api/ui/push/subscriptions'
  const subscribe = (body: unknown, headers: Headers = {}) => host.call(path, { method: 'POST', headers, body })
  const one = subscription(1)
  const cases: [string, Promise<{ status: number | undefined }>, number][] = [
    ['wrong Host', subscribe(one, { Host: 'other.example.test:8443' }), 403],
    ['wrong login', subscribe(one, { 'Tailscale-User-Login': 'other@example.com' }), 403],
    ['cross-site', subscribe(one, { 'Sec-Fetch-Site': 'cross-site' }), 403],
    ['other Origin', subscribe(one, { Origin: 'https://evil.example.test' }), 403],
    ['no Origin', subscribe(one, { Origin: undefined }), 403],
    ['not JSON', subscribe(JSON.stringify(one), { 'Content-Type': 'text/plain' }), 415],
    ['malformed JSON', subscribe('{"endpoint":'), 400],
    ['over 64 KiB', subscribe({ ...one, padding: 'x'.repeat(65 * 1024) }), 413],
    ['an endpoint off the list', subscribe(subscription(1, 'https://push.example.com/send/device-1')), 400],
    ['a look-alike host', subscribe(subscription(1, 'https://fcm.googleapis.com.example.com/send/device-1')), 400],
    ['a bare push.apple.com', subscribe(subscription(1, 'https://push.apple.com/device-1')), 400],
    ['http', subscribe(subscription(1, 'http://fcm.googleapis.com/fcm/send/device-1')), 400],
    ['a port', subscribe(subscription(1, 'https://fcm.googleapis.com:8443/fcm/send/device-1')), 400],
    ['user information', subscribe(subscription(1, 'https://user:secret@fcm.googleapis.com/fcm/send/device-1')), 400],
    ['a user name only', subscribe(subscription(1, 'https://user@web.push.apple.com/device-1')), 400],
    ['over 2,048 characters', subscribe(subscription(1, `https://fcm.googleapis.com/fcm/send/${'d'.repeat(2048)}`)), 400],
    ['a label over 63 characters', subscribe(subscription(1, `https://${'a'.repeat(242)}.push.apple.com/device-1`)), 400],
    ['a host over 253 characters', subscribe(subscription(1, `https://${`${'a'.repeat(63)}.`.repeat(4)}push.apple.com/device-1`)), 400],
    ['a label of a hyphen', subscribe(subscription(1, 'https://-.push.apple.com/device-1')), 400],
    ['a fragment', subscribe(subscription(1, 'https://fcm.googleapis.com/fcm/send/device-1#x')), 400],
    ['an empty fragment', subscribe(subscription(1, 'https://fcm.googleapis.com/fcm/send/device-1#')), 400],
    ['a short key', subscribe({ ...one, keys: { ...one.keys, p256dh: 'Bkk' } }), 400],
    ['a key that is not base64url', subscribe({ ...one, keys: { ...one.keys, auth: `${'a'.repeat(21)}+` } }), 400],
    ['a key off the curve', subscribe({ ...one, keys: { ...one.keys, p256dh: `B${'k'.repeat(86)}` } }), 400],
    ['a compressed-point prefix', subscribe({ ...one, keys: { ...one.keys, p256dh: `A${one.keys.p256dh.slice(1)}` } }), 400],
    ['a padded secret', subscribe({ ...one, keys: { ...one.keys, auth: `${one.keys.auth}==` } }), 400],
    // The last character carries 4 unused bits; any but zero spells the same 16 bytes another way.
    ['a secret spelled another way', subscribe({ ...one, keys: { ...one.keys, auth: `${one.keys.auth.slice(0, 21)}${String.fromCharCode(one.keys.auth.charCodeAt(21) + 1)}` } }), 400],
    ['another field', subscribe({ ...one, extra: 1 }), 400],
    ['GET', host.call(path), 405],
    ['a DELETE from another origin', host.call(path, { method: 'DELETE', headers: { Origin: 'https://evil.example.test' }, body: { endpoint: one.endpoint } }), 403],
  ]
  for (const [name, response, status] of cases) assert.equal((await response).status, status, name)
  assert.deepEqual(await host.subscriptions(), [])

  // The explicit default port is the same endpoint, stored as the parser normalizes it.
  assert.equal((await subscribe(subscription(1, 'https://FCM.googleapis.com:443/fcm/send/device-1'))).status, 201)
  assert.equal((await subscribe(one)).status, 200, 'the same endpoint again replaces it')
  for (const [n, endpoint] of [[2, 'https://web.push.apple.com/device-2'], [3, 'https://updates.push.services.mozilla.com/wpush/v2/device-3'], [4, 'https://wns2-by3p.notify.windows.com/w/?token=device-4']] as const) {
    assert.equal((await subscribe(subscription(n, endpoint))).status, 201, endpoint)
  }
  for (let n = 5; n <= 20; n++) assert.equal((await subscribe(subscription(n))).status, 201)
  const full = await subscribe(subscription(21))
  assert.equal(full.status, 409)
  assert.equal(full.json().refused, 'full')
  assert.equal((await host.subscriptions()).length, 20)
  assert.ok(!(await host.subscriptions()).includes(subscription(21).endpoint))

  assert.equal((await host.call(path, { method: 'DELETE', body: { endpoint: subscription(20).endpoint } })).status, 200)
  assert.equal((await subscribe(subscription(21))).status, 201)
  assert.equal((await host.subscriptions()).length, 20)
})

test('POST /api/ui/push/subscribed answers whether the app keeps this exact subscription, through the write checks, and stores nothing', async (t) => {
  const host = await startHost(t, { push: 'on' })
  const path = '/api/ui/push/subscribed'
  const check = (body: unknown, headers: Headers = {}) => host.call(path, { method: 'POST', headers, body })
  const one = subscription(1)
  assert.equal((await host.call('/api/ui/push/subscriptions', { method: 'POST', body: one })).status, 201)
  const cases: [string, Promise<{ status: number | undefined }>, number][] = [
    ['wrong login', check(one, { 'Tailscale-User-Login': 'other@example.com' }), 403],
    ['other Origin', check(one, { Origin: 'https://evil.example.test' }), 403],
    ['not JSON', check(JSON.stringify(one), { 'Content-Type': 'text/plain' }), 415],
    ['an endpoint off the list', check(subscription(1, 'https://push.example.com/send/device-1')), 400],
    ['another field', check({ ...one, extra: 1 }), 400],
    ['GET', host.call(path), 405],
  ]
  for (const [name, response, status] of cases) assert.equal((await response).status, status, name)

  const answer = async (body: unknown) => {
    const response = await check(body)
    assert.equal(response.status, 200)
    return response.json<{ subscribed: boolean }>()
  }
  assert.deepEqual(await answer(one), { subscribed: true })
  assert.deepEqual(await answer(subscription(2)), { subscribed: false }, 'an endpoint the app does not keep')
  assert.deepEqual(await answer({ ...one, keys: { ...one.keys, auth: subscription(2).keys.auth } }), { subscribed: false }, 'the endpoint with another key')
  assert.deepEqual(await host.subscriptions(), [one.endpoint])

  const off = await startHost(t, { push: 'off' })
  assert.equal((await off.call(path, { method: 'POST', body: one })).status, 404)
})

test('With push off, GET /api/ui/push says so and no subscription is accepted', async (t) => {
  for (const push of ['off', undefined] as const) {
    const host = await startHost(t, push ? { push } : {})
    const info = await host.call('/api/ui/push')
    assert.equal(info.status, 200)
    assert.deepEqual(info.json(), { enabled: false, publicKey: null })
    assert.equal((await host.call('/api/ui/push/subscriptions', { method: 'POST', body: subscription(1) })).status, 404)
    assert.equal((await host.call('/api/ui/push/subscriptions', { method: 'DELETE', body: { endpoint: subscription(1).endpoint } })).status, 404)
    assert.deepEqual(await host.subscriptions(), [])
  }
  const on = await startHost(t, { push: 'on' })
  const info = (await on.call('/api/ui/push')).json<{ enabled: boolean; publicKey: string }>()
  assert.equal(info.enabled, true)
  assert.match(info.publicKey, /^[A-Za-z0-9_-]{87}$/)
  assert.equal((await on.call('/api/ui/push', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
})

test('The T3 connect write passes the same guard as every write: wrong Host, login, cross-origin, or not JSON never reaches T3', async (t) => {
  const codes: string[] = []
  const host = await startHost(t, {
    t3: { status: () => ({ state: 'not-connected' }), access: 'auto', connect: async (code) => (codes.push(code), { expiresAt: '2027-01-01T12:00:00.000Z' }) },
  })
  const connect = (headers: Headers = {}, body: unknown = { code: 'AUTO-FIRST0000001' }) => host.call('/api/ui/t3/connect', { method: 'POST', headers, body })
  const cases: [string, Promise<{ status: number | undefined }>, number][] = [
    ['wrong Host', connect({ Host: 'other.example.test:8443' }), 403],
    ['wrong login', connect({ 'Tailscale-User-Login': 'other@example.com' }), 403],
    ['cross-site', connect({ 'Sec-Fetch-Site': 'cross-site' }), 403],
    ['other Origin', connect({ Origin: 'https://evil.example.test' }), 403],
    ['form post', connect({ 'Content-Type': 'application/x-www-form-urlencoded' }, 'code=AUTO-FIRST0000001'), 415],
    ['not JSON', connect({}, '{"code":'), 400],
    ['GET', host.call('/api/ui/t3/connect'), 405],
  ]
  for (const [name, response, status] of cases) assert.equal((await response).status, status, name)
  assert.deepEqual(codes, [])
  const connected = await connect()
  assert.deepEqual([connected.status, connected.json()], [200, { state: 'connected', expiresAt: '2027-01-01T12:00:00.000Z' }])
  assert.deepEqual(codes, ['AUTO-FIRST0000001'])
  assert.deepEqual((await host.call('/api/ui/t3')).json(), { state: 'not-connected', access: 'auto' })
})

test('Without a T3 connection the route reads T3 as off and refuses a connect', async (t) => {
  const host = await startHost(t)
  assert.deepEqual((await host.call('/api/ui/t3')).json(), { state: 'off' })
  const refused = await host.call('/api/ui/t3/connect', { method: 'POST', body: { code: 'AUTO-FIRST0000001' } })
  assert.deepEqual([refused.status, refused.json()], [404, { error: 'T3 is off' }])
})

// The Guidance tab (D3.2): its read and its four writes, run on a real board against `fixtures/guide.json`.

type GuideStep = { name: string; transition: string; change: { set?: Labels; unset?: string[]; if?: Record<string, string | null> }; after: Labels }
type GuideEdit = {
  name: string
  request: { id: string; act: string | null }
  edited: { channel: string; labels: Labels }
  text: string
  existing: { text: string; labels: Labels } | null
  result: { outcome: string; rid?: string }
  after?: { edited: Labels; target: Labels }
}
const guideFixture = JSON.parse(await readFile(new URL('../fixtures/guide.json', import.meta.url), 'utf8')) as {
  lifecycle: { sequences: { name: string; record: { channel: string; text: string; labels: Labels }; steps: GuideStep[] }[] }
  capture: { edits: GuideEdit[] }
}
type GuideRecordBody = { id: string; channel: string; text: string; labels: Labels; createdAt: string }
type GuideWriteBody = { rid?: string; record?: GuideRecordBody; refused?: string; error?: string }
type GuideReadBody = { channels: string[]; channel: string; records: GuideRecordBody[] }

/** A host for the guidance tests: records posted as the tailnet login, as a client posts them, and reads by `rid`. */
async function startGuideHost(t: TestContext, options: Parameters<typeof startHost>[1] = {}) {
  const host = await startHost(t, options)
  /**
   * Posts a record root as the tailnet login, under its `rid` as client ID, or `id` when the test
   * posts the rid again after deleting a root: Board never frees a deleted post's ID.
   */
  const postRecord = async (channel: string, text: string, labels: Labels, id = labels.rid) => {
    const posted = await host.asClient('/messages', { method: 'POST', body: { channel, id, text, labels } })
    assert.equal(posted.status, 201, posted.body)
    return (JSON.parse(posted.body) as { message: MessageView }).message
  }
  /** Every live root carrying this `rid`, oldest first. */
  const roots = async (channel: string, rid: string) => (await host.owner.threads({ channel, label: [`rid=${rid}`], limit: 500 })).threads
    .map(({ message }) => message).filter((message) => message.re === null && !message.deleted && message.labels.rid === rid)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  const labelsOf = async (channel: string, rid: string) => (await roots(channel, rid))[0]?.labels
  /** What a channel holds, to show a refused write wrote nothing. */
  const snapshot = async (channel: string) => (await host.messages(channel)).map(({ id, text, labels }) => ({ id, text, labels }))
  const guide = async (channel?: string) => host.call(`/api/ui/guide${channel === undefined ? '' : `?channel=${encodeURIComponent(channel)}`}`)
  return { ...host, postRecord, roots, labelsOf, snapshot, guide }
}

const withoutCreated = ({ created: _, ...labels }: Labels) => labels

test('The Guidance read lists guide/global and allowlisted project channels, refuses any other, and shows one record per rid, the oldest root', async (t) => {
  const host = await startGuideHost(t)
  const { record } = guideFixture.lifecycle.sequences[0]!
  const root = await host.postRecord('guide/global', record.text, record.labels)
  await host.postRecord('guide/gh/example/project', 'Pin the Node version in CI.', { ...record.labels, rid: 'g-11111111111111111111111111111111' })
  await host.postRecord('guide/gh/other/project', 'Keep the changelog short.', { ...record.labels, rid: 'g-22222222222222222222222222222222' })
  // A second root with the same rid, as the app's own post: the read shows the oldest only.
  await host.owner.post('guide/global', { id: record.labels.rid!, text: 'A later root under the same rid.', labels: { ...record.labels, state: 'withdrawn', act: '1' } })
  // A reply carrying a rid label does not make its thread a second record.
  const reply = await host.asClient('/messages', { method: 'POST', body: { re: root.id, id: 'reply-1', text: 'support', labels: { rid: 'g-55555555555555555555555555555555' } } })
  assert.equal(reply.status, 201, reply.body)
  const read = await host.guide()
  assert.equal(read.status, 200)
  const body = read.json<GuideReadBody>()
  assert.deepEqual(body.channels, ['guide/global', 'guide/gh/example/project'])
  assert.equal(body.channel, 'guide/global')
  assert.deepEqual(body.records.map(({ text, labels }) => [text, labels]), [[record.text, record.labels]])
  assert.deepEqual((await host.guide('guide/gh/example/project')).json<GuideReadBody>().records.map(({ labels }) => labels.rid), ['g-11111111111111111111111111111111'])
  for (const channel of ['guide/gh/other/project', 'guide/gh/example/missing.dot', 'todos', 'guide/other']) {
    assert.equal((await host.guide(channel)).status, 400, channel)
  }
  // A write to a channel the read does not list is refused too, and writes nothing.
  const before = await host.snapshot('guide/gh/other/project')
  const refused = await host.write({ kind: 'guide-retire', channel: 'guide/gh/other/project', target: 'g-22222222222222222222222222222222', act: null })
  assert.equal(refused.status, 400)
  assert.equal(refused.json<GuideWriteBody>().refused, 'channel')
  assert.deepEqual(await host.snapshot('guide/gh/other/project'), before)
})

test('Retire, undo, and pin through the route write the labels guide.json gives; pin keeps act; a stale act answers 409 with the record; a retry replays', async (t) => {
  const host = await startGuideHost(t)
  const [sequence] = guideFixture.lifecycle.sequences
  const { record, steps } = sequence!
  const { channel } = record
  const rid = record.labels.rid!
  const root = await host.postRecord(channel, record.text, record.labels)
  const kinds: Record<string, (labels: Labels) => object> = {
    retire: (labels) => ({ kind: 'guide-retire', act: labels.act ?? null }),
    undo: (labels) => ({ kind: 'guide-undo', act: labels.act ?? null }),
    pin: () => ({ kind: 'guide-pin', pin: 1 }),
    unpin: () => ({ kind: 'guide-pin', pin: 0 }),
  }
  const sent: { body: object; after: Labels }[] = []
  for (const step of steps) {
    const before = (await host.labelsOf(channel, rid))!
    const kind = kinds[step.transition]
    const body = kind && { rid: uiRid(), channel, target: rid, ...kind(before) }
    const after = step.after
    if (!body) {
      // Promote and supersede are an agent's and an edit's writes: the test makes them as the fixture gives.
      await host.owner.label(root.id, step.change)
    } else {
      const written = await host.write(body)
      assert.equal(written.status, 201, step.name)
      assert.deepEqual(written.json<GuideWriteBody>().record?.labels, after, step.name)
      sent.push({ body, after })
    }
    assert.deepEqual(await host.labelsOf(channel, rid), after, step.name)
  }
  // A retry of the last retire replays: 200 and nothing changes.
  const final = await host.labelsOf(channel, rid)
  const retire = sent.at(-1)!
  const replay = await host.write(retire.body)
  assert.equal(replay.status, 200)
  assert.deepEqual(await host.labelsOf(channel, rid), final)
  // An undo from the act the page showed before that retire is stale: 409 with the record as it is now.
  const stale = await host.write({ kind: 'guide-undo', channel, target: rid, act: '3' })
  assert.equal(stale.status, 409)
  assert.equal(stale.json<GuideWriteBody>().refused, 'stale')
  assert.deepEqual(stale.json<GuideWriteBody>().record?.labels, final)
  // Retiring a withdrawn record at its current act is refused by state, with the record.
  const state = await host.write({ kind: 'guide-retire', channel, target: rid, act: final!.act })
  assert.equal(state.status, 409)
  assert.equal(state.json<GuideWriteBody>().refused, 'state')
  assert.deepEqual(await host.labelsOf(channel, rid), final)
  // Pin on a withdrawn record: no act change, no condition (§6: a pin grants nothing).
  assert.equal((await host.write({ kind: 'guide-pin', channel, target: rid, pin: 1 })).status, 201)
  assert.deepEqual(await host.labelsOf(channel, rid), { ...final, pin: '1' })
  // An unknown rid answers 404 and writes nothing.
  const missing = await host.write({ kind: 'guide-retire', channel, target: 'g-33333333333333333333333333333333', act: null })
  assert.equal(missing.status, 404)
  assert.equal(missing.json<GuideWriteBody>().refused, 'record')
})

/**
 * A board for the route whose next label write first runs `before`: another writer's update that
 * lands after the route read the record and before its conditional write.
 */
function labelRace() {
  let before: ((id: string) => Promise<unknown>) | null = null
  const openBoard = () => {
    const handle = board()
    return new Proxy(handle, {
      get: (target, key, receiver) => (key !== 'label' ? Reflect.get(target, key, receiver) : async (id: string, change: Parameters<Board['label']>[1]) => {
        const run = before
        before = null
        if (run) await run(id)
        return target.label(id, change)
      }),
    })
  }
  return { openBoard, next: (run: (id: string) => Promise<unknown>) => { before = run } }
}

test('A retire that loses the race to a write between its read and its conditional write answers 409 and changes nothing', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const { record } = guideFixture.lifecycle.sequences[1]!
  await host.postRecord(record.channel, record.text, record.labels)
  // The route reads the candidate at act unset; an agent's promote lands before the route's write.
  race.next((id) => host.owner.label(id, { set: { state: 'active', act: '1' }, if: { state: 'candidate', act: null } }))
  const stale = await host.write({ kind: 'guide-retire', channel: record.channel, target: record.labels.rid, act: null })
  assert.equal(stale.status, 409)
  assert.equal(stale.json<GuideWriteBody>().refused, 'stale')
  assert.deepEqual(stale.json<GuideWriteBody>().record?.labels, { ...record.labels, state: 'active', act: '1' })
  assert.deepEqual(await host.labelsOf(record.channel, record.labels.rid!), { ...record.labels, state: 'active', act: '1' })
})

test('A retire or undo replays only by its receipt: a record that already shows the state and next act from another write is stale', async (t) => {
  const host = await startGuideHost(t)
  const { record } = guideFixture.lifecycle.sequences[1]!
  const root = await host.postRecord(record.channel, record.text, record.labels)
  // An agent promotes the candidate: active, act 1, the state and act an undo from act unset would give.
  await host.owner.label(root.id, { set: { state: 'active', act: '1' }, if: { state: 'candidate', act: null } })
  const undo = await host.write({ kind: 'guide-undo', channel: record.channel, target: record.labels.rid, act: null })
  assert.equal(undo.status, 409)
  assert.equal(undo.json<GuideWriteBody>().refused, 'stale')
  // A retire at act 1 lands with its receipt; its retry replays, and a new request with the same body is stale.
  const body = { rid: uiRid(), kind: 'guide-retire', channel: record.channel, target: record.labels.rid, act: '1' }
  assert.equal((await host.write(body)).status, 201)
  const after = await host.labelsOf(record.channel, record.labels.rid!)
  assert.deepEqual(after, { ...record.labels, state: 'withdrawn', act: '2' })
  // The receipt: the app's reply under the record, with only `kind`, which no observation read takes.
  const receipt = await host.owner.posted(`app:${body.rid}`)
  assert.deepEqual([receipt.re, receipt.text, receipt.labels], [root.id, 'Retired.', { kind: 'guide-retire' }])
  assert.equal((await host.write(body)).status, 200)
  assert.equal((await host.write({ ...body, rid: uiRid() })).status, 409)
  assert.deepEqual(await host.labelsOf(record.channel, record.labels.rid!), after)
})

test('The record is the one the client takes: a root whose text a capture refuses is not one, and board IDs order as numbers', async (t) => {
  const host = await startGuideHost(t)
  const { record } = guideFixture.lifecycle.sequences[1]!
  const { channel } = record
  const rid = record.labels.rid!
  // The older root under the rid holds 401 code units, which filip-stack's client rejects (isGuideRoot).
  const invalid = await host.postRecord(channel, 'a'.repeat(401), record.labels)
  const valid = (await host.owner.post(channel, { id: rid, text: record.text, labels: record.labels }))
  assert.ok(BigInt(invalid.id) < BigInt(valid.id))
  const read = (await host.guide()).json<GuideReadBody>()
  assert.deepEqual(read.records.map(({ id }) => id), [valid.id])
  assert.equal((await host.write({ kind: 'guide-retire', channel, target: rid, act: null })).status, 201)
  assert.equal((await host.roots(channel, rid)).find(({ id }) => id === valid.id)?.labels.state, 'withdrawn')
  assert.equal((await host.roots(channel, rid)).find(({ id }) => id === invalid.id)?.labels.state, 'candidate')
})

test('Of two records under one rid with one creation time, the lower board ID stands, compared as numbers', async () => {
  const labels = { ...guideFixture.lifecycle.sequences[1]!.record.labels }
  const at = '2026-12-01T00:00:00.000Z'
  const root = (id: string, state: string) => ({ id, channel: 'guide/global', re: null, deleted: false, createdAt: at, text: 'Run the full test suite before you open a pull request.', labels: { ...labels, state } })
  const port = { threads: async () => ({ threads: [{ message: root('10', 'withdrawn') }, { message: root('9', 'candidate') }], older: null }) }
  const found = await guideRecord(port as never, 'guide/global', labels.rid!)
  assert.equal(found?.message.id, '9')
})

test('A UI edit holding an @mention is refused and writes nothing; the board would have rewritten it', async (t) => {
  const host = await startGuideHost(t)
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  // The tailnet login posts the record, so the board knows its handle, `user`.
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  // Board rewrites a known handle on the client's own path too, a raw post as the tailnet login.
  const proof = await host.asClient('/messages', { method: 'POST', body: { channel: 'guide/gh/example/scratch', id: 'mention-proof', text: 'Ask @user first.' } })
  assert.equal((JSON.parse(proof.body) as { message: MessageView }).message.text, 'Ask @[tailscale:user:user@example.com] first.')
  const before = await host.snapshot(channel)
  const padded = `Ask @user before you open a pull request. ${'x'.repeat(400)}`.slice(0, 400)
  // Board's word boundary is ASCII: after the Kelvin sign (U+212A) or long s (U+017F), or a zero-width space, `@user` is a mention.
  const mentions = ['Ask @user before you open a pull request.', padded, 'Ask @[tailscale:user:user@example.com] before you open a pull request.',
    'Ask \u212A@user before review.', 'Ask \u017F@user before review.', 'Ask \u200B@user before review.']
  for (const text of mentions) {
    const answer = await host.write({ kind: 'guide-edit', channel, target: edit!.edited.labels.rid, act: edit!.request.act, text })
    assert.equal(answer.status, 400, text.slice(0, 40))
    assert.equal(answer.json<GuideWriteBody>().refused, 'text')
    assert.deepEqual(await host.snapshot(channel), before)
  }
  // An address, a handle in code, or a fullwidth at sign is no mention: stored as written.
  const text = 'Mail user@example.com, ask \uFF20user, and run `npm i @types/node`, before you open a pull request.'
  const written = await host.write({ kind: 'guide-edit', channel, target: edit!.edited.labels.rid, act: edit!.request.act, text })
  assert.equal(written.status, 201)
  assert.equal(written.json<GuideWriteBody>().record?.text, text)
})

test('A retry of an edit whose replacement another writer retired since is incomplete, and the edited record stays in force', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const source = edit!.edited.labels.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: edit!.request.id, channel, target: source, act: edit!.request.act, text: edit!.text }
  // The edit posts its replacement, then stops before its supersede.
  race.next(async () => { throw new Error('the app stopped before the supersede') })
  assert.equal((await host.write(body)).status, 500)
  const replacement = edit!.result.rid!
  const [posted] = await host.roots(channel, replacement)
  assert.equal(posted?.labels.state, 'active')
  // A client retires the replacement, then the browser retries the same request.
  const retired = await host.asClient(`/messages/${posted!.id}/labels`, { method: 'POST', body: { set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } } })
  assert.equal(retired.status, 200, retired.body)
  const retry = await host.write(body)
  assert.equal(retry.status, 409)
  assert.equal(retry.json<GuideWriteBody>().refused, 'incomplete')
  assert.deepEqual(await host.labelsOf(channel, source), edit!.edited.labels)
  assert.equal((await host.labelsOf(channel, replacement))?.state, 'withdrawn')
})

test('A retry of an edit whose replacement the UI retired since is incomplete too, and leaves that retire in place', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const source = edit!.edited.labels.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: edit!.request.id, channel, target: source, act: edit!.request.act, text: edit!.text }
  race.next(async () => { throw new Error('the app stopped before the supersede') })
  assert.equal((await host.write(body)).status, 500)
  const replacement = edit!.result.rid!
  // Another browser retires the replacement through the route, then the first browser retries.
  assert.equal((await host.write({ kind: 'guide-retire', channel, target: replacement, act: '1' })).status, 201)
  const retired = await host.labelsOf(channel, replacement)
  assert.equal(retired?.state, 'withdrawn')
  const retry = await host.write(body)
  assert.equal(retry.status, 409)
  assert.equal(retry.json<GuideWriteBody>().refused, 'incomplete')
  assert.deepEqual(await host.labelsOf(channel, source), edit!.edited.labels)
  assert.deepEqual(await host.labelsOf(channel, replacement), retired)
})

test('An edit that changes only case or punctuation of the stored text is refused, also for a migrated record whose rid is its planned text', async (t) => {
  const host = await startGuideHost(t)
  const channel = 'guide/global'
  const planned = 'Run the full test suite before you open a pull request.'
  const stored = 'Run every test before you open a pull request.'
  const rid = guideRid(guideFingerprint({ channel, subject: 'pr-review', text: planned }))
  await host.postRecord(channel, stored, { rid, state: 'active', act: '1', subject: 'pr-review', origin: 'explicit', created: '2026-12-01' })
  const before = await host.snapshot(channel)
  const answer = await host.write({ kind: 'guide-edit', channel, target: rid, act: '1', text: 'RUN every test before you open a pull request!' })
  assert.equal(answer.status, 400)
  assert.equal(answer.json<GuideWriteBody>().refused, 'text')
  assert.deepEqual(await host.snapshot(channel), before)
})

test('A retry of an interrupted edit is stale once a later edit moved its replacement, and brings back no replaced wording', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const a = edit!.edited.labels.rid!
  const b = edit!.result.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  // Edit A to B stops after B is posted, before A is superseded.
  const first = { kind: 'guide-edit', rid: uiRid(), channel, target: a, act: edit!.request.act, text: edit!.text }
  race.next(async () => { throw new Error('the app stopped before the supersede') })
  assert.equal((await host.write(first)).status, 500)
  assert.equal((await host.labelsOf(channel, b))?.act, '1')
  // The user edits B to C, then the first browser retries A to B.
  const third = 'Run the full test suite, the linter, and the type check before you open a pull request.'
  const second = await host.write({ kind: 'guide-edit', channel, target: b, act: '1', text: third })
  assert.equal(second.status, 201, JSON.stringify(second.json()))
  const c = second.json<GuideWriteBody>().record!.labels.rid!
  const before = { a: await host.labelsOf(channel, a), b: await host.labelsOf(channel, b), c: await host.labelsOf(channel, c) }
  assert.deepEqual([before.a?.state, before.b?.state, before.c?.state], ['active', 'superseded', 'active'])
  const retry = await host.write(first)
  assert.equal(retry.status, 409, JSON.stringify(retry.json()))
  assert.equal(retry.json<GuideWriteBody>().refused, 'stale')
  assert.deepEqual({ a: await host.labelsOf(channel, a), b: await host.labelsOf(channel, b), c: await host.labelsOf(channel, c) }, before)
})

test('A retry of an edit that landed is incomplete once its replacement moved; while it has not, it replays', async (t) => {
  const host = await startGuideHost(t)
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const b = edit!.result.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: edit!.edited.labels.rid, act: edit!.request.act, text: edit!.text }
  assert.equal((await host.write(body)).status, 201)
  assert.equal((await host.write(body)).status, 200)
  // A retire, then an undo, leave B active at act 3: this edit's B at act 1 is no longer what the board shows.
  assert.equal((await host.write({ kind: 'guide-retire', channel, target: b, act: '1' })).status, 201)
  assert.equal((await host.write({ kind: 'guide-undo', channel, target: b, act: '2' })).status, 201)
  const retry = await host.write(body)
  assert.equal(retry.status, 409, JSON.stringify(retry.json()))
  assert.equal(retry.json<GuideWriteBody>().refused, 'incomplete')
  // The receipt names the replacement and the act this edit gave it.
  const receipt = await host.owner.posted(`app:${body.rid}`)
  assert.deepEqual([receipt.text, receipt.labels], [`Edited to ${b} by post at act 1.`, { kind: 'guide-edit' }])
})

test('A retry of an interrupted edit whose replacement is no longer a record is stale, and posts no new one', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const c = guideFixture.capture.edits.find(({ name }) => name.includes('active inferred record'))!
  const channel = c.edited.channel
  const a = c.edited.labels.rid!
  const b = c.result.rid!
  await host.postRecord(channel, 'Edited record.', c.edited.labels)
  const replacement = await host.postRecord(channel, c.existing!.text, c.existing!.labels)
  // The edit posts its receipt (B at act 2), then stops on its activation of B.
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: a, act: c.request.act, text: c.text }
  race.next(async () => { throw new Error('the app stopped before the activation') })
  assert.equal((await host.write(body)).status, 500)
  // The client deletes its own B; the browser retries.
  const deleted = await host.asClient(`/messages/${replacement.id}/delete`, { method: 'POST', body: {} })
  assert.equal(deleted.status, 200, deleted.body)
  const retry = await host.write(body)
  assert.equal(retry.status, 409, JSON.stringify(retry.json()))
  assert.equal(retry.json<GuideWriteBody>().refused, 'stale')
  assert.deepEqual(await host.labelsOf(channel, a), c.edited.labels)
  assert.deepEqual(await host.roots(channel, b), [])
})

test('A retry whose receipt names an activated root that is gone is stale: it posts no new root and supersedes nothing', async (t) => {
  let writesUntilStop = 2
  const host = await startGuideHost(t, { readBoard: () => new Proxy(board(), {
    get: (target, key, receiver) => (key !== 'label' ? Reflect.get(target, key, receiver) : async (id: string, change: Parameters<Board['label']>[1]) => {
      if (--writesUntilStop === 0) throw new Error('the app stopped after activating the replacement')
      return target.label(id, change)
    }),
  }) })
  const c = guideFixture.capture.edits.find(({ name }) => name.includes('reaching a candidate'))!
  const channel = c.edited.channel
  const a = c.edited.labels.rid!
  const b = c.result.rid!
  await host.postRecord(channel, 'The guidance before the edit.', c.edited.labels)
  const candidate = await host.postRecord(channel, c.existing!.text, c.existing!.labels)
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: a, act: c.request.act, text: c.text }
  assert.equal((await host.write(body)).status, 500)
  // The client deletes the candidate it posted, which the edit had activated; the browser retries.
  assert.equal((await host.asClient(`/messages/${candidate.id}/delete`, { method: 'POST', body: {} })).status, 200)
  const retry = await host.write(body)
  assert.equal(retry.status, 409, JSON.stringify(retry.json()))
  assert.equal(retry.json<GuideWriteBody>().refused, 'stale')
  assert.equal(retry.json<GuideWriteBody>().record?.labels.rid, a)
  assert.deepEqual(await host.roots(channel, b), [])
  assert.deepEqual(await host.labelsOf(channel, a), c.edited.labels)
  // The receipt named the root the edit activated.
  assert.equal((await host.owner.posted(`app:${body.rid}`)).text, `Edited to ${b} by activating ${candidate.id} at act 1.`)
})

test('An edit that a client capture races during its receipt answers incomplete with both records, never 201', async (t) => {
  let during: (() => Promise<unknown>) | undefined
  const host = await startGuideHost(t, { readBoard: () => new Proxy(board(), {
    get: (target, key, receiver) => (key !== 'reply' ? Reflect.get(target, key, receiver) : async (id: string, input: Parameters<Board['reply']>[1]) => {
      const receipt = await target.reply(id, input)
      await during?.()
      return receipt
    }),
  }) })
  const c = guideFixture.capture.edits.find(({ name }) => name.includes('reaching a candidate'))!
  const channel = c.edited.channel
  const b = c.result.rid!
  await host.postRecord(channel, 'The guidance before the edit.', c.edited.labels)
  // A client captures the edit's learning as a candidate after the app read the rid as free.
  during = () => host.postRecord(channel, c.existing!.text, c.existing!.labels)
  const write = await host.write({ kind: 'guide-edit', rid: uiRid(), channel, target: c.edited.labels.rid, act: c.request.act, text: c.text })
  assert.equal(write.status, 409, JSON.stringify(write.json()))
  const answer = write.json<GuideWriteBody & { replacement?: { labels: Record<string, string> } }>()
  assert.equal(answer.refused, 'incomplete')
  // The rid's record is the client's older candidate, which every reader takes: the edit is not complete.
  assert.deepEqual([answer.record?.labels.state, answer.replacement?.labels.state], ['superseded', 'candidate'])
  assert.deepEqual((await host.roots(channel, b)).map(({ labels }) => labels.state), ['candidate', 'active'])
})

test('A retry that a retire from another device races before its supersede answers incomplete, never 201', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const b = edit!.result.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: edit!.edited.labels.rid, act: edit!.request.act, text: edit!.text }
  race.next(async () => { throw new Error('the app stopped before the supersede') })
  assert.equal((await host.write(body)).status, 500)
  const [replacement] = await host.roots(channel, b)
  // The retry reads B intact; another device retires B before the retry's supersede lands.
  race.next(() => host.asClient(`/messages/${replacement!.id}/labels`, { method: 'POST', body: { set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } } }))
  const retry = await host.write(body)
  assert.equal(retry.status, 409, JSON.stringify(retry.json()))
  const answer = retry.json<GuideWriteBody & { replacement?: { labels: Record<string, string> } }>()
  assert.equal(answer.refused, 'incomplete')
  // Neither record is in force: the answer shows both, and the user restores one.
  assert.deepEqual([answer.record?.labels.state, answer.replacement?.labels.state], ['superseded', 'withdrawn'])
})

test('An edit whose supersede meets a newer write after its post answers incomplete, with both records', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const source = await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  // The edit posts B; a client retires A before the edit's supersede, which then holds on a stale act.
  race.next(() => host.asClient(`/messages/${source.id}/labels`, { method: 'POST', body: { set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } } }))
  const write = await host.write({ kind: 'guide-edit', channel, target: edit!.edited.labels.rid, act: edit!.request.act, text: edit!.text })
  assert.equal(write.status, 409, JSON.stringify(write.json()))
  const answer = write.json<GuideWriteBody & { replacement?: { labels: Record<string, string> } }>()
  assert.equal(answer.refused, 'incomplete')
  assert.deepEqual([answer.record?.labels.state, answer.replacement?.labels.state], ['withdrawn', 'active'])
})

test('A retry whose own replacement landed is incomplete, not stale, when the edited record moved since', async (t) => {
  const race = labelRace()
  const host = await startGuideHost(t, { readBoard: race.openBoard })
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const a = edit!.edited.labels.rid!
  const b = edit!.result.rid!
  const source = await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: a, act: edit!.request.act, text: edit!.text }
  race.next(async () => { throw new Error('the app stopped before the supersede') })
  assert.equal((await host.write(body)).status, 500)
  // Another writer retires A and restores it: A is active again, at a later act.
  for (const change of [{ set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } }, { set: { state: 'active', act: '3' }, if: { state: 'withdrawn', act: '2' } }]) {
    assert.equal((await host.asClient(`/messages/${source.id}/labels`, { method: 'POST', body: change })).status, 200)
  }
  const retry = await host.write(body)
  assert.equal(retry.status, 409, JSON.stringify(retry.json()))
  const answer = retry.json<GuideWriteBody & { replacement?: { labels: Record<string, string> } }>()
  // Both records are live, the new wording among them: the edit saved in part.
  assert.equal(answer.refused, 'incomplete')
  assert.deepEqual([answer.record?.labels.state, answer.replacement?.labels.state, answer.replacement?.labels.edit], ['active', 'active', body.rid])
  assert.equal((await host.labelsOf(channel, b))?.edit, body.rid)
})

test('A retry of an edit that stopped after its receipt writes the edit, once', async (t) => {
  const host = await startGuideHost(t)
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const b = edit!.result.rid!
  const root = await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: edit!.edited.labels.rid, act: edit!.request.act, text: edit!.text }
  // The app posted its receipt, then stopped before it posted B.
  await host.owner.reply(root.id, { id: `app:${body.rid}`, text: `Edited to ${b} by post at act 1.`, labels: { kind: 'guide-edit' } })
  assert.equal((await host.write(body)).status, 201)
  assert.deepEqual((await host.roots(channel, b)).map(({ labels }) => [labels.state, labels.act, labels.edit]), [['active', '1', body.rid]])
  assert.equal((await host.labelsOf(channel, edit!.edited.labels.rid!))?.['superseded-by'], b)
})

test('A receipt matches by its text and parent, never its relabeled kind: a replay of another write under its request ID is refused', async (t) => {
  const host = await startGuideHost(t)
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const a = edit!.edited.labels.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  // A retire lands; the tailnet login relabels its receipt as an undo's, then the undo replays under the retire's request ID.
  const retire = { kind: 'guide-retire', rid: uiRid(), channel, target: a, act: edit!.request.act }
  assert.equal((await host.write(retire)).status, 201)
  const retired = await host.labelsOf(channel, a)
  const receipt = await host.owner.posted(`app:${retire.rid}`)
  const relabeled = await host.asClient(`/messages/${receipt.id}/labels`, { method: 'POST', body: { set: { kind: 'guide-undo' } } })
  assert.equal(relabeled.status, 200, relabeled.body)
  const undo = await host.write({ ...retire, kind: 'guide-undo', act: retired?.act })
  assert.equal(undo.status, 409, JSON.stringify(undo.json()))
  assert.equal(undo.json<GuideWriteBody>().refused, 'taken')
  assert.deepEqual(await host.labelsOf(channel, a), retired)
  // The same for an edit's receipt, relabeled as a retire's.
  const undone = await host.write({ kind: 'guide-undo', channel, target: a, act: retired?.act })
  assert.equal(undone.status, 201, JSON.stringify(undone.json()))
  const body = { kind: 'guide-edit', rid: uiRid(), channel, target: a, act: undone.json<GuideWriteBody>().record!.labels.act, text: edit!.text }
  assert.equal((await host.write(body)).status, 201)
  const edited = await host.labelsOf(channel, a)
  const editReceipt = await host.owner.posted(`app:${body.rid}`)
  assert.equal((await host.asClient(`/messages/${editReceipt.id}/labels`, { method: 'POST', body: { set: { kind: 'guide-retire' } } })).status, 200)
  const replay = await host.write({ kind: 'guide-retire', rid: body.rid, channel, target: a, act: edited?.act })
  assert.equal(replay.status, 409, JSON.stringify(replay.json()))
  assert.equal(replay.json<GuideWriteBody>().refused, 'taken')
  assert.deepEqual(await host.labelsOf(channel, a), edited)
})

test('Every guide.json UI edit with a record under the rid runs through the route: no root is posted, the record is reactivated, the edited one superseded', async (t) => {
  const host = await startGuideHost(t)
  const cases = guideFixture.capture.edits.filter(({ result, existing }) => result.outcome === 'edit' && existing !== null)
  assert.ok(cases.some(({ existing }) => existing?.labels.state === 'withdrawn'), 'a withdrawn record is reactivated')
  for (const [index, c] of cases.entries()) {
    const channel = c.edited.channel
    const target = c.result.rid!
    const edited = await host.postRecord(channel, `Edited record ${index}.`, c.edited.labels, `${c.edited.labels.rid}.${index}`)
    await host.postRecord(channel, c.existing!.text, c.existing!.labels, `${target}.${index}`)
    // A retry after the post: the app posted its receipt before it, as the route does.
    if (c.existing!.labels.edit === c.request.id) {
      await host.owner.reply(edited.id, { id: `app:${c.request.id}`, text: `Edited to ${target} by post at act ${c.existing!.labels.act}.`, labels: { kind: 'guide-edit' } })
    }
    const written = await host.write({ kind: 'guide-edit', rid: c.request.id, channel, target: c.edited.labels.rid, act: c.request.act, text: c.text })
    assert.equal(written.status, 201, c.name)
    assert.deepEqual({ edited: await host.labelsOf(channel, c.edited.labels.rid!), target: await host.labelsOf(channel, target) }, c.after, c.name)
    assert.equal((await host.roots(channel, target)).length, 1, `${c.name}: no second root`)
    // Remove both, so the next case starts from its own records.
    for (const rid of [c.edited.labels.rid!, target]) for (const message of await host.roots(channel, rid)) {
      const deleted = await host.asClient(`/messages/${message.id}/delete`, { method: 'POST', body: {} })
      assert.equal(deleted.status, 200, deleted.body)
    }
  }
})

test('A UI edit posts a new explicit record and supersedes the old; a retry replays; an edit back reactivates the old record; a stale replay is refused', async (t) => {
  const host = await startGuideHost(t)
  const [edit, back] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const old = edit!.edited.labels.rid!
  // The record the user edits holds the older wording, the text of the edit back.
  await host.postRecord(channel, back!.text, edit!.edited.labels)
  const body = { kind: 'guide-edit', rid: edit!.request.id, channel, target: old, act: edit!.request.act, text: edit!.text }
  const written = await host.write(body)
  assert.equal(written.status, 201)
  const next = edit!.result.rid!
  const record = written.json<GuideWriteBody>().record!
  assert.equal(record.text, edit!.text)
  assert.equal(record.labels.created, new Date().toISOString().slice(0, 10))
  assert.deepEqual(withoutCreated(record.labels), withoutCreated(edit!.after!.target), 'a new rid, origin=explicit, act=1')
  assert.deepEqual(await host.labelsOf(channel, old), edit!.after!.edited)
  // The record the app posted is the app's: a client's capture of the same text finds it by rid.
  assert.equal((await host.roots(channel, next)).length, 1)
  // A retry of the same request replays, and posts no second root.
  const replay = await host.write(body)
  assert.equal(replay.status, 200)
  assert.equal((await host.roots(channel, next)).length, 1)
  // The edit back posts nothing: it reactivates the superseded record and supersedes the new one.
  const backBody = { kind: 'guide-edit', rid: back!.request.id, channel, target: next, act: back!.request.act, text: back!.text }
  assert.equal((await host.write(backBody)).status, 201)
  assert.deepEqual(withoutCreated((await host.labelsOf(channel, next))!), withoutCreated(back!.after!.edited))
  assert.deepEqual(await host.labelsOf(channel, old), back!.after!.target)
  assert.equal((await host.roots(channel, old)).length, 1)
  // The first request, replayed after the edit back, is stale and cannot undo it.
  const snapshot = await host.snapshot(channel)
  const stale = await host.write(body)
  assert.equal(stale.status, 409)
  assert.equal(stale.json<GuideWriteBody>().refused, 'stale')
  assert.deepEqual(await host.snapshot(channel), snapshot)
  // The edit back, replayed, changes nothing.
  assert.equal((await host.write(backBody)).status, 200)
  assert.deepEqual(await host.snapshot(channel), snapshot)
})

test('Two roots under the edit rid: the edit acts on the oldest and never posts a third; two roots under the target: it edits the oldest', async (t) => {
  const host = await startGuideHost(t)
  const c = guideFixture.capture.edits.find(({ existing, result }) => result.outcome === 'edit' && existing?.labels.state === 'withdrawn')!
  const channel = c.edited.channel
  const target = c.result.rid!
  await host.postRecord(channel, 'The record the user edits.', c.edited.labels)
  // The oldest root under the rid is the client's; a later one is the app's own post.
  await host.postRecord(channel, c.existing!.text, c.existing!.labels)
  const later = await host.owner.post(channel, { id: target, text: c.existing!.text, labels: { ...c.existing!.labels, act: '7' } })
  // And a later root under the edited record's rid too, which the edit leaves as it is.
  const laterEdited = await host.owner.post(channel, { id: c.edited.labels.rid!, text: 'A later root under the edited rid.', labels: { ...c.edited.labels, act: '9' } })
  const written = await host.write({ kind: 'guide-edit', rid: c.request.id, channel, target: c.edited.labels.rid, act: c.request.act, text: c.text })
  assert.equal(written.status, 201)
  const roots = await host.roots(channel, target)
  assert.equal(roots.length, 2, 'no third root')
  assert.deepEqual(roots[0]!.labels, c.after!.target, 'the oldest root is reactivated')
  assert.deepEqual(roots[1]!.labels, later.labels, 'the later root is left as it is')
  const edited = await host.roots(channel, c.edited.labels.rid!)
  assert.deepEqual(edited[0]!.labels, c.after!.edited)
  assert.deepEqual(edited[1]!.labels, laterEdited.labels)
})

test('A refused edit writes nothing: over 400 characters, [confirmed], the guard, the same learning, other wording under the rid, a stale act, or no such record', async (t) => {
  const host = await startGuideHost(t)
  const [edit] = guideFixture.capture.edits
  const channel = edit!.edited.channel
  const target = edit!.edited.labels.rid!
  await host.postRecord(channel, 'Run the full test suite before you open a pull request.', edit!.edited.labels)
  const wording = guideFixture.capture.edits.find(({ name }) => name.includes('other wording'))!
  await host.postRecord(wording.edited.channel, 'The record reworded in preview.', wording.edited.labels)
  await host.postRecord(wording.edited.channel, wording.existing!.text, wording.existing!.labels)
  const before = await host.snapshot(channel)
  const edits: [string, object, number, string | undefined][] = [
    ['401 characters', { text: 'a'.repeat(401) }, 400, 'text'],
    ['[confirmed]', { text: 'Run the full test suite [confirmed] before you open a pull request.' }, 400, 'text'],
    ['the guard', { text: 'Set api_key=<secret> before you open a pull request.' }, 422, 'guard'],
    ['the guard on a path', { text: 'Read /home/someone/notes.txt before you open a pull request.' }, 422, 'guard'],
    ['only case and punctuation', { text: 'RUN the full test suite before you open a pull request!' }, 400, 'text'],
    ['a stale act', { text: edit!.text, act: '2' }, 409, 'stale'],
    ['no such record', { text: edit!.text, target: 'g-44444444444444444444444444444444' }, 404, 'record'],
    ['other wording under the rid', { channel: wording.edited.channel, target: wording.edited.labels.rid, act: wording.request.act, text: wording.text }, 409, 'wording'],
    ['a channel not listed', { channel: 'guide/gh/other/project' }, 400, 'channel'],
  ]
  for (const [name, change, status, refused] of edits) {
    const answer = await host.write({ kind: 'guide-edit', channel, target, act: edit!.request.act, text: edit!.text, ...change })
    assert.equal(answer.status, status, name)
    assert.equal(answer.json<GuideWriteBody>().refused, refused, name)
    assert.deepEqual(await host.snapshot(channel), before, `${name}: nothing written`)
  }
  // No UI write carries authority: a body with a label, `by`, or a state is refused by the schema.
  for (const extra of [{ labels: { origin: 'explicit' } }, { by: 'user' }, { state: 'active' }, { confirmed: 1 }]) {
    assert.equal((await host.write({ kind: 'guide-edit', channel, target, act: '1', text: edit!.text, ...extra })).status, 400)
  }
  assert.deepEqual(await host.snapshot(channel), before)
})

test('On a board with no guidance yet, the Guidance read lists guide/global with no records', async (t) => {
  const host = await startGuideHost(t)
  const read = await host.guide()
  assert.equal(read.status, 200)
  assert.deepEqual(read.json<GuideReadBody>(), { channels: ['guide/global'], channel: 'guide/global', records: [] })
})

// Send work (hub plan §3.4): the sheet's reads, and the launch write with the server's checks.

/**
 * A host with Send work over the T3 fake: `laptop` is reachable with an allowlisted project, one off
 * the allowlist, one with no repo, and one on GitLab under an allowlisted owner; `desktop` is the host itself with no project (P10); `server`
 * is offline, and the link to `spare` expired.
 */
async function startSendWorkHost(t: TestContext) {
  const machines = { laptop: 'env-1', desktop: 'env-host', server: 'env-2', spare: 'env-3' }
  const fake = createT3Fake()
  const link = (environmentId: string, status: 'reachable' | 'unreachable' | 'expired') => ({ environmentId, label: environmentId, status, access: 'full-access', expiresAt: '2099-01-01T00:00:00.000Z' })
  fake.setLinks([link('env-1', 'reachable'), link('env-2', 'unreachable'), link('env-3', 'expired')])
  fake.setProjects([
    { projectId: 'p-2', title: 'Tools', repository: { canonicalKey: 'github.com/other/tools', owner: 'other', name: 'tools' } },
    { projectId: 'p-1', title: 'Project', repository: { canonicalKey: 'github.com/example/project', owner: 'Example', name: 'project' } },
    { projectId: 'p-3', title: 'Scratch' },
    // An allowlisted owner and name, on another host than GitHub.
    { projectId: 'p-4', title: 'Mirror', repository: { canonicalKey: 'gitlab.com/example/project', owner: 'example', name: 'project' } },
  ], 'env-1')
  const sendWork = createSendWork({ t3: fake.port, settings: { machines, allowlist: ['example'] } })
  const host = await startHost(t, { sendWork, machines })
  const launch = (fields: Record<string, unknown> = {}) => ({ kind: 'launch', rid: uiRid(), machine: 'laptop', project: 'p-1', model: 'codex/gpt-6.2-sol', text: 'Fix the flaky push test.', ...fields })
  return { ...host, fake, launch }
}

test('Send work reads the machine map with each machine\'s state and the launch models, and on demand only the allowlisted projects of a reachable machine', async (t) => {
  const host = await startSendWorkHost(t)
  const info = await host.call('/api/ui/send-work')
  assert.deepEqual([info.status, info.json<object>()], [200, {
    machines: [
      { name: 'desktop', state: 'reachable' }, { name: 'laptop', state: 'reachable' }, { name: 'server', state: 'offline' }, { name: 'spare', state: 'link-expired' },
    ],
    models: [{ model: 'claudeAgent/claude-opus-5-5', harness: 'claude' }, { model: 'codex/gpt-6.2-sol', harness: 'codex' }],
  }])
  const projects = async (machine: string) => {
    const read = await host.call(`/api/ui/send-work/projects?machine=${machine}`)
    return [read.status, read.json<object>()]
  }
  assert.deepEqual(await projects('laptop'), [200, { machine: 'laptop', projects: [{ projectId: 'p-1', title: 'Project', repo: 'Example/project' }] }])
  // The host's own machine, which T3 asks to be named by no environmentId, with no git project.
  const before = host.fake.calls.projects
  assert.deepEqual(await projects('desktop'), [200, { machine: 'desktop', projects: [] }])
  assert.equal(host.fake.calls.projects, before + 1)
  // An unreachable machine is not read; the answers are fixed words, never T3's.
  assert.deepEqual(await projects('server'), [409, { error: 'the machine is offline', refused: 'offline' }])
  assert.deepEqual(await projects('spare'), [409, { error: 'the host\'s link to the machine expired', refused: 'link-expired' }])
  assert.deepEqual(await projects('elsewhere'), [400, { error: 'not a machine of the host\'s map', refused: 'machine' }])
  assert.equal(host.fake.calls.projects, before + 1)
  host.fake.failNext({ kind: 'timeout' })
  assert.deepEqual(await projects('laptop'), [503, { error: 'T3 did not answer', refused: 't3' }])
  host.fake.failNext({ kind: 'ok' }, { kind: 'definite' })
  assert.deepEqual(await projects('laptop'), [503, { error: 'T3 did not answer', refused: 't3' }])
  host.fake.failNext({ kind: 'definite' })
  const failed = await host.call('/api/ui/send-work')
  assert.deepEqual([failed.status, failed.json<object>()], [503, { error: 'T3 did not answer', refused: 't3' }])
})

test('A launch write posts the user\'s work root with machine, env, repo, harness, mv, project, and model, once the server\'s check passes; a retry replays, even after the thread started or while T3 is down', async (t) => {
  const host = await startSendWorkHost(t)
  const body = host.launch()
  const written = await host.write(body)
  assert.equal(written.status, 201)
  assert.deepEqual((await host.posted(body.rid)).labels, {
    rid: body.rid, by: 'user', repo: 'Example/project', machine: 'laptop', env: 'env-1', harness: 'codex', mv: '1', project: 'p-1', model: 'codex/gpt-6.2-sol', status: 'open', stage: 'started',
  })
  assert.equal((await host.posted(body.rid)).channel, 'work')
  // The bridge started its thread: a retry of the same body still replays, with no T3 read.
  const root = await host.owner.posted(`app:${body.rid}`)
  await host.owner.label(root.id, { set: { thread: 'thread-1', title: 'Fix the flaky push test', fwd: 'thread-1' } })
  host.fake.failAll('not-connected')
  const reads = host.fake.calls.projects
  const replay = await host.write(body)
  assert.deepEqual([replay.status, replay.json().rid], [200, body.rid])
  assert.equal(host.fake.calls.projects, reads)
  const conflict = await host.write({ ...body, text: 'Another text.' })
  assert.deepEqual([conflict.status, conflict.json().refused], [409, 'conflict'])
  assert.equal((await host.messages('work')).length, 1)
})

test('A launch is refused, and nothing written, for an unknown machine, an unreachable one, a project not in the machine\'s list now, an off-allowlist or non-GitHub repo, another model, or unguarded text', async (t) => {
  const host = await startSendWorkHost(t)
  const refusals = [
    [{ machine: 'elsewhere' }, 400, 'machine'],
    [{ machine: 'server' }, 409, 'offline'],
    [{ machine: 'spare' }, 409, 'link-expired'],
    [{ project: 'p-9' }, 409, 'project'],
    [{ project: 'p-2' }, 400, 'repo'],
    [{ project: 'p-3' }, 400, 'repo'],
    [{ project: 'p-4' }, 400, 'repo'],
    [{ model: 'claudeAgent/claude-haiku-5-5' }, 400, 'model'],
  ] as const
  for (const [fields, status, refused] of refusals) {
    const answer = await host.write(host.launch(fields))
    assert.deepEqual([answer.status, answer.json().refused], [status, refused], JSON.stringify(fields))
  }
  // A project the sheet listed, gone from the machine's list since: the check reads it now.
  host.fake.setProjects([], 'env-1')
  const gone = await host.write(host.launch())
  assert.deepEqual([gone.status, gone.json().refused], [409, 'project'])
  const guarded = await host.write(host.launch({ text: 'Use api_key=<secret> to deploy.' }))
  assert.deepEqual([guarded.status, guarded.json().refused], [422, 'guard'])
  host.fake.failNext({ kind: 'definite' })
  const down = await host.write(host.launch())
  assert.deepEqual([down.status, down.json().refused], [503, 't3'])
  assert.deepEqual(await host.messages('work'), [])
})

test('Only the UI route makes a launch root: an intent cannot ask for one or set its labels, and without T3 the route refuses it', async (t) => {
  const host = await startSendWorkHost(t)
  await host.submit({ v: 1, by: 'laptop-claude', rid: 'launch-1', kind: 'launch', machine: 'laptop', project: 'p-1', model: 'codex/gpt-6.2-sol', text: 'x' } as unknown as Intent)
  await host.submit({ v: 1, by: 'laptop-claude', rid: 'work-1', kind: 'work', channel: 'work', text: 'x', mv: 1, project: 'p-1' } as unknown as Intent)
  await host.writer.pass()
  assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.refused !== undefined).map(({ labels }) => labels.refused), ['invalid', 'invalid'])
  assert.deepEqual(await host.messages('work'), [])
  assert.equal((await host.write({ ...host.launch(), by: 'user' })).status, 400)

  const off = await startHost(t)
  const refused = await off.write({ kind: 'launch', machine: 'laptop', project: 'p-1', model: 'codex/gpt-6.2-sol', text: 'x' })
  assert.deepEqual([refused.status, refused.json().refused], [404, 't3'])
  assert.equal((await off.call('/api/ui/send-work')).status, 404)
})

test('Tracker UI writes use committed state and never admit stale edits or unresolved reopens', async (t) => {
  const host = await startHost(t)
  const capture = { kind: 'item', rid: uiRid(), repo: 'Example/Project', text: 'Plan the restore' }
  const { rid: root } = capture
  assert.equal((await host.write(capture)).status, 201)
  assert.equal((await host.write({ ...capture, repo: 'example/project' })).status, 200)
  assert.equal((await host.write({ ...capture, text: 'Other text' })).status, 409)
  const edit = { kind: 'edit', rid: uiRid(), root, base: root, text: 'Plan the next restore' }
  assert.equal((await host.write(edit)).status, 201)
  for (const [write, reason] of [
    [{ ...edit, rid: uiRid() }, 'stale'],
    [{ kind: 'reopen', rid: uiRid(), root }, 'unresolved'],
  ] as const) {
    const response = await host.write(write)
    assert.equal(response.status, 409)
    assert.equal(response.json().refused, reason)
    await assert.rejects(host.posted(write.rid), { code: 'post_not_found' })
  }
  assert.equal((await host.write(edit)).status, 200)
  assert.equal((await host.write({ kind: 'done', root })).status, 201)
  assert.equal((await host.write({ kind: 'comment', root, text: 'Filed for reference.' })).status, 201)
  const reopen = { kind: 'reopen', rid: uiRid(), root }
  assert.equal((await host.write(reopen)).status, 201)
  assert.equal((await host.write(reopen)).status, 200)
  assert.equal((await host.posted(root)).labels.status, 'open')
  assert.equal((await host.posted(root)).labels.name, 'Plan the next restore')
  assert.deepEqual(await host.messages('out'), [])
})

test('Tracker answers refuse a newer question or Done state, and an already saved answer replays', async (t) => {
  const host = await startHost(t)
  const root = uiRid()
  await host.write({ kind: 'item', rid: root, text: 'Review the restore' })
  await host.submit({ ...agent, kind: 'ask', root, rid: 'first-question', text: 'Use the first backup?' })
  await host.submit({ ...agent, kind: 'ask', root, rid: 'second-question', text: 'Use the second backup?' })
  await host.writer.pass()
  const answer = { kind: 'answer', item: 1, rid: uiRid(), root, re: 'first-question', text: 'Yes.' }
  const stale = await host.write(answer)
  assert.deepEqual([stale.status, stale.json().refused], [400, 're'])
  const current = { ...answer, re: 'second-question' }
  assert.equal((await host.write(current)).status, 201)
  assert.equal((await host.write({ kind: 'done', root })).status, 201)
  assert.equal((await host.write(current)).status, 200, 'retry the answer that already landed')
  const newAnswer = { ...current, rid: uiRid(), re: undefined }
  const resolved = await host.write(newAnswer)
  assert.deepEqual([resolved.status, resolved.json().refused], [409, 'resolved'])
  assert.equal((await host.posted(root)).labels.status, 'done')
  await assert.rejects(host.posted(newAnswer.rid), { code: 'post_not_found' })
  assert.equal((await host.write({ ...newAnswer, rid: uiRid(), item: undefined })).status, 201)
  assert.equal((await host.posted(root)).labels.status, 'open')
})

test('Start work replays after an edit without calling T3, and rejects a changed model or project at the same rid', async (t) => {
  const host = await startSendWorkHost(t)
  const item = uiRid()
  await host.write({ kind: 'item', rid: item, repo: 'example/other', text: 'Original title' })
  const write = host.launch({ item })
  const accepted = await host.write(write)
  assert.equal(accepted.status, 201)
  await host.write({ kind: 'edit', root: item, base: item, text: 'Edited title' })
  host.fake.setLinks([])
  const links = host.fake.calls.links
  assert.equal((await host.write(write)).status, 200)
  for (const change of [{ model: 'claudeAgent/sonnet' }, { project: 'p-2' }]) {
    const refused = await host.write({ ...write, ...change })
    assert.equal(refused.status, 409)
    assert.equal(refused.json<{ refused: string }>().refused, 'conflict')
  }
  assert.equal(host.fake.calls.links, links)
  const posted = await host.posted(String(write.rid))
  assert.equal(posted.re, (await host.posted(item)).id)
  assert.match(posted.text, /^Original title\n/u)
})

test('Start work offline at the route writes nothing; a new rid works when the machine returns', async (t) => {
  const host = await startSendWorkHost(t)
  const item = uiRid()
  await host.write({ kind: 'item', rid: item, text: 'Item' })
  host.fake.setLinks([])
  const request = host.launch({ item })
  const offline = await host.write(request)
  assert.equal(offline.json<{ refused: string }>().refused, 'offline')
  assert.equal((await host.messages('work')).length, 1)
  assert.equal((await host.messages('out')).length, 0)
  host.fake.setLinks([{ environmentId: 'env-1', label: 'laptop', status: 'reachable', access: 'full-access', expiresAt: '2099-01-01T00:00:00.000Z' }])
  const retry = host.launch({ item })
  assert.notEqual(retry.rid, request.rid)
  assert.equal((await host.write(retry)).status, 201)
})

test('Start work checks its live item, repo, composed text guard and length before writing', async (t) => {
  const host = await startSendWorkHost(t)
  for (const [item, labels, text, refused] of [
    ['missing', null, '', 'root'],
    ['outside', { repo: 'other/project' }, 'Item', 'repo'],
    ['guarded', {}, 'Use api_key=<secret>', 'guard'],
    ['too-long', {}, 'a'.repeat(10_000), 'invalid'],
  ] as const) {
    if (labels) await host.owner.post('work', { id: 'app:' + item, text, labels: { rid: item, by: 'agent', item: '1', ...labels } })
    const result = await host.write(host.launch({ item, text: undefined }))
    assert.equal(result.json<{ refused: string }>().refused, refused)
  }
  assert.equal((await host.messages('work')).length, 3)
})

test('Start work refuses agent launch intents and reserves UI request ids even for acknowledgements', async (t) => {
  const host = await startSendWorkHost(t)
  const item = uiRid()
  await host.write({ kind: 'item', rid: item, text: 'Private to the board' })
  await host.submit({ ...host.launch({ item }), v: 1, by: 'laptop-claude' } as unknown as Intent)
  await host.submit({ v: 1, kind: 'start', rid: uiRid(), by: 'laptop-claude', root: item })
  await host.submit({ v: 1, kind: 'ack', rid: uiRid(), by: 'coordinator', delivery: 'delivery', thread: 'thread', nonce: '0123456789abcdef0123456789abcdef' })
  await host.writer.pass()
  assert.deepEqual((await host.messages('inbox')).flatMap(({ labels }) => labels.refused ?? []), ['invalid', 'rid', 'rid'])
  assert.equal((await host.messages('work')).length, 1)
})

test('Start work replays a request accepted while a parallel route check was pending', async (t) => {
  const host = await startSendWorkHost(t)
  const item = uiRid()
  await host.write({ kind: 'item', rid: item, text: 'Check the archive' })
  const body = { kind: 'launch' as const, rid: uiRid(), item, machine: 'laptop', project: 'p-1', model: 'codex/gpt-6.2-sol' }
  const checked = deferred()
  const resume = deferred()
  const slow = host.writer.launch(body, async () => {
    checked.resolve()
    await resume.promise
    return { refused: 'offline' }
  })
  await checked.promise
  try {
    assert.equal((await host.write(body)).status, 201)
  } finally {
    resume.resolve()
  }
  const result = await slow
  assert.equal('replayed' in result && result.replayed, true)
})
