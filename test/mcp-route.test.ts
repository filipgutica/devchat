import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { board, BoardError, type MessageView } from '@vercel/board'
import { z } from 'zod'
import { setupBoard } from '../src/host/grants.ts'
import { appInfo } from '../src/host/verify.ts'
import { createApp } from '../src/server/app.ts'
import { machineRefusals } from '../src/server/mcp-route.ts'
import { createLocalWhois, type Whois, type WhoisAnswer } from '../src/server/whois.ts'
import { createStateWriter } from '../src/server/writer.ts'
import { appMarker, boardMarker } from '../src/shared/layout.ts'
import { startBoardServer } from '../src/testing/index.ts'
import { sha256 } from './digest.ts'

const settings = { login: 'user@example.com', host: 'devchat.example.test', httpsPort: 8443, allowlist: ['example'] }
const machines = { laptop: 'env-laptop', desktop: 'env-desktop', 'build-host': 'env-host', Studio: 'env-studio' }
/** Each tailnet address of the fake tailnet, and the machine name tailscaled gives it. */
const tailnet: Record<string, WhoisAnswer> = {
  '100.64.0.1': { name: 'laptop', self: false },
  '100.64.0.2': { name: 'desktop', self: false },
  // The host's own node: tailscaled names it by its machine name, its plugin by the OS host name.
  '100.64.0.3': { name: 'build-host-tailnet', self: true },
  // MagicDNS names are lowercase; the map spells this one otherwise.
  '100.64.0.4': { name: 'studio', self: false },
  '100.64.0.9': { name: 'phone', self: false },
  // Another node whose MagicDNS name is the host's OS host name: Tailscale keeps it apart from the
  // host's tailnet name only.
  '100.64.0.10': { name: 'build-host', self: false },
}
const peers = { laptop: '100.64.0.1', desktop: '100.64.0.2', host: '100.64.0.3', studio: '100.64.0.4', phone: '100.64.0.9', hostAlike: '100.64.0.10' }
/** What `tailscale serve` sends with a client's request: its `Host`, the login, and the peer it took the connection from. */
const served = (peer: string) => ({ Host: 'devchat.example.test:8443', 'Tailscale-User-Login': 'user@example.com', 'X-Forwarded-For': peer, 'Content-Type': 'application/json' })

type Headers = Record<string, string | string[] | undefined>
type Rpc = { jsonrpc: '2.0'; id: number | string | null; result?: { structuredContent?: Record<string, unknown>; isError?: boolean; [key: string]: unknown }; error?: { code: number; message: string } }

/**
 * A real `vb serve` with devchat's grants, a state writer, and the app with `/mcp`, whose whois is
 * `whois` (the fake tailnet by default), with the host's `mcp` setting and machine `map`.
 */
async function startHost(t: TestContext, { whois = async (address: string) => tailnet[address] ?? 'unknown', hostname = 'BUILD-HOST', mcp, map = machines, allowlist = [...settings.allowlist] }: {
  whois?: Whois; hostname?: string; mcp?: { enabled: boolean }; map?: Record<string, string>; allowlist?: string[]
} = {}) {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), settings.login, () => {})
  const dir = await mkdtemp(join(tmpdir(), 'devchat-mcp-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'app-state.json')
  const writer = createStateWriter({ settings: { allowlist, machines: map }, stateFile })
  let wakes = 0
  const app = createApp({ version: '9.9.9', writerStats: writer.stats, mcp: { settings: { ...settings, machines: map, ...(mcp ? { mcp } : {}) }, whois, hostname, writer, onWrite: () => { wakes += 1 } } })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const port = (app.address() as AddressInfo).port
  const owner = board()

  /** An HTTP call to the app; `node:http`, because `fetch` cannot set `Host`. */
  const call = (path: string, { method = 'POST', headers = served(peers.laptop), body }: { method?: string; headers?: Headers; body?: unknown } = {}) => {
    const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    const length = text === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(text)) }
    // Raw header lines, so a test can send one header twice.
    const sent = Object.entries({ ...headers, ...length }).flatMap(([name, value]) => [value ?? []].flat().flatMap((one) => [name, one]))
    return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; text: string; json: <T = Rpc>() => T }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, method, headers: sent }, (res) => {
        let answer = ''
        res.setEncoding('utf8').on('data', (chunk: string) => { answer += chunk })
          .on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: answer, json: <T>() => JSON.parse(answer) as T }))
      })
      req.on('error', reject)
      req.end(text)
    })
  }
  const rpc = (method: string, params?: object, headers?: Headers) => call('/mcp', { body: { jsonrpc: '2.0', id: 7, method, ...(params ? { params } : {}) }, ...(headers ? { headers } : {}) })
  const tool = async (name: string, args: object, headers?: Headers) => {
    const answer = await rpc('tools/call', { name, arguments: args }, headers)
    assert.equal(answer.status, 200, answer.text)
    const { result } = answer.json()
    assert.ok(result, answer.text)
    return result
  }
  const post = async (intent: object, peer = peers.laptop) => (await tool('post', intent, served(peer))).structuredContent
  /** An intent a client posts to Board's `inbox` itself, as the tailnet login. */
  const submit = async (intent: { rid: string }, id = intent.rid) => {
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: 'inbox', text: JSON.stringify(intent), id } })
    assert.equal(response.status, 201, response.body)
    return (JSON.parse(response.body) as { message: MessageView }).message
  }
  const own = async (id: string) => owner.posted(id).catch((error: unknown) => {
    if (error instanceof BoardError && error.code === 'post_not_found') return null
    throw error
  })
  /** The app's canonical root for `rid`, its labels without `digest`. */
  const rootLabels = async (rid: string) => {
    const { digest: _digest, ...labels } = (await owner.posted(`app:${rid}`)).labels
    return labels
  }
  const inbox = async () => {
    const all: MessageView[] = []
    for (let page = await owner.channel('inbox').messages({ after: '0' }); page.messages.length > 0;
      page = await owner.channel('inbox').messages({ after: page.cursor })) all.push(...page.messages)
    return all.filter(({ id }) => id !== undefined)
  }
  return { call, rpc, tool, post, submit, own, rootLabels, inbox, writer, stateFile, owner, wakes: () => wakes }
}

const work = (rid: string, fields: object = {}) => ({ v: 1, rid, kind: 'work', channel: 'work', text: 'Fix the import.', by: 'laptop-claude', repo: 'example/project', machine: 'laptop', ...fields })

/** `fixtures/mcp.json`, the MCP contract the plugin's tests read too (docs/layout.md, MCP). */
const fixture = z.object({
  app: z.record(z.string(), z.unknown()),
  path: z.literal('/mcp'),
  settings: z.object({ login: z.string(), allowlist: z.array(z.string()), machines: z.record(z.string(), z.string()) }),
  whoami: z.object({ request: z.object({ params: z.object({ name: z.literal('whoami'), arguments: z.object({}).strict() }) }).loose(), peer: z.string(), answer: z.record(z.string(), z.unknown()) }),
  post: z.object({
    cases: z.array(z.object({
      name: z.string(), peer: z.string(), intent: z.record(z.string(), z.unknown()),
      answer: z.record(z.string(), z.unknown()), rootLabels: z.record(z.string(), z.string()).optional(),
    })),
    canonicalReplay: z.object({ intent: z.record(z.string(), z.unknown()), answer: z.record(z.string(), z.unknown()) }),
  }),
  reads: z.object({
    tools: z.array(z.string()),
    list: z.object({ args: z.record(z.string(), z.unknown()), answer: z.record(z.string(), z.unknown()) }),
    show: z.object({ args: z.record(z.string(), z.unknown()), answer: z.record(z.string(), z.unknown()) }),
  }),
  refusals: z.array(z.object({ refused: z.enum(['no-peer', 'whois', 'machine']), status: z.number() }).loose()),
}).parse(JSON.parse(readFileSync(new URL('../fixtures/mcp.json', import.meta.url), 'utf8')))

test('mcp.json: /devchat.json says mcp 1 with the route mounted, in the shape devchat-host verify takes', async (t) => {
  const host = await startHost(t)
  const response = await host.call('/devchat.json', { method: 'GET', headers: { Host: '127.0.0.1' } })
  assert.equal(response.status, 200, response.text)
  const info = response.json<Record<string, unknown>>()
  assert.equal(info.mcp, 1)
  assert.ok(appInfo.safeParse(info).success)
  assert.ok(appInfo.safeParse(fixture.app).success)
  assert.deepEqual(Object.keys(info).sort(), Object.keys(fixture.app).sort())
})

test('The app serves /mcp, and /devchat.json says mcp 1, only while the host\'s mcp setting is on and its machine map names a machine', async (t) => {
  const mounted = async (options: Parameters<typeof startHost>[1]) => {
    const host = await startHost(t, options)
    const info = (await host.call('/devchat.json', { method: 'GET', headers: { Host: '127.0.0.1' } })).json<Record<string, unknown>>()
    const whoami = await host.rpc('tools/call', { name: 'whoami', arguments: {} })
    return [info.mcp, whoami.status === 200 && whoami.json().result !== undefined]
  }
  assert.deepEqual(await mounted({ mcp: { enabled: true } }), [1, true])
  assert.deepEqual(await mounted({ mcp: { enabled: false } }), [undefined, false])
  assert.deepEqual(await mounted({ map: {} }), [undefined, false])
})

test('mcp.json: whoami names the verified machine, and each refusal step has the status the fixture names', async (t) => {
  assert.deepEqual(fixture.settings.machines, { laptop: 'env-laptop', desktop: 'env-desktop' })
  const host = await startHost(t)
  const { request } = fixture.whoami
  const answer = await host.call('/mcp', { body: request, headers: served(peers[fixture.whoami.peer as 'laptop']) })
  assert.deepEqual(answer.json().result?.structuredContent, fixture.whoami.answer)
  for (const { refused, status } of fixture.refusals) assert.equal(machineRefusals[refused][0], status, refused)
})

for (const { name, peer, intent, answer, rootLabels } of fixture.post.cases) {
  test(`mcp.json: ${name}`, async (t) => {
    const host = await startHost(t)
    const decision = await host.post(intent, peers[peer as 'laptop' | 'desktop'])
    const { inbox, ...rest } = decision ?? {}
    const { inbox: expectedInbox, ...expected } = answer
    assert.deepEqual(rest, expected)
    assert.equal(inbox === undefined, expectedInbox === undefined, 'an inbox ID exactly when an inbox post holds the intent')
    if (inbox !== undefined) {
      const [own] = (await host.inbox()).filter((message) => message.id === inbox)
      assert.ok(own, 'the inbox ID names the app\'s own inbox post')
      assert.equal(own.labels.refused, 'refused' in answer ? answer.refused : undefined)
    } else assert.deepEqual((await host.inbox()).filter((message) => message.id !== undefined && message.labels.applied === undefined), [])
    if (rootLabels) assert.deepEqual(await host.rootLabels(String(intent.rid)), rootLabels)
    else assert.equal(await host.own(`app:${String(intent.rid)}`), null)
  })
}

test('whoami names the machine whois verifies: a mapped peer, a machine name the map spells in another case, and the host\'s own node by its OS host name', async (t) => {
  const host = await startHost(t)
  const whoami = async (peer: string) => (await host.tool('whoami', {}, served(peer))).structuredContent
  assert.deepEqual(await whoami(peers.laptop), { machine: 'laptop', env: 'env-laptop', login: 'user@example.com', contract: 5, t3: 'off' })
  // tailscaled says studio; the map's own spelling is what the app names.
  assert.equal((await whoami(peers.studio))?.machine, 'Studio')
  // The host's own node: its tailnet name is in no map key, its OS host name is, in another case.
  assert.equal((await whoami(peers.host))?.machine, 'build-host')
})

test('The machine check refuses with its step: no peer, whois that fails or times out, a peer off the map or off the tailnet', async (t) => {
  let fail: 'throw' | 'hang' | null = null
  const host = await startHost(t, {
    whois: async (address) => {
      if (fail === 'throw') throw new Error(`refused ${address}`)
      if (fail === 'hang') return createLocalWhois({ socketPath: join(tmpdir(), 'devchat-no-such.sock'), timeoutMs: 50 })(address)
      return tailnet[address] ?? 'unknown'
    },
  })
  const refusal = async (headers: Headers) => {
    const answer = await host.rpc('tools/call', { name: 'whoami', arguments: {} }, headers)
    return [answer.status, answer.json<{ refused?: string; error?: string; result?: unknown }>()] as const
  }
  const { 'X-Forwarded-For': _, ...noPeer } = served(peers.laptop)
  assert.deepEqual(await refusal(noPeer), [403, { error: machineRefusals['no-peer'][1], refused: 'no-peer' }])
  assert.deepEqual(await refusal({ ...noPeer, 'X-Forwarded-For': 'laptop' }), [403, { error: machineRefusals['no-peer'][1], refused: 'no-peer' }])
  assert.deepEqual(await refusal(served(peers.phone)), [403, { error: machineRefusals.machine[1], refused: 'machine' }])
  assert.deepEqual(await refusal(served('100.64.0.200')), [403, { error: machineRefusals.machine[1], refused: 'machine' }])
  // The host's own entry is the host node's alone, whatever another node is named.
  assert.deepEqual(await refusal(served(peers.hostAlike)), [403, { error: machineRefusals.machine[1], refused: 'machine' }])
  fail = 'throw'
  assert.deepEqual(await refusal(served(peers.laptop)), [503, { error: machineRefusals.whois[1], refused: 'whois' }])
  fail = 'hang'
  assert.deepEqual(await refusal(served(peers.laptop)), [503, { error: machineRefusals.whois[1], refused: 'whois' }])
  fail = null
  // A client's own X-Forwarded-For naming another mapped machine: only the last entry, the one serve adds, counts.
  const [status, body] = await refusal({ ...served(peers.laptop), 'X-Forwarded-For': `${peers.desktop}, ${peers.laptop}` })
  assert.equal(status, 200)
  assert.equal((body as { result?: Rpc['result'] }).result?.structuredContent?.machine, 'laptop')
  // The same when serve adds a header line of its own after the client's.
  const twice = await host.rpc('tools/call', { name: 'whoami', arguments: {} }, { ...served(peers.laptop), 'X-Forwarded-For': [peers.desktop, peers.laptop] })
  assert.equal(twice.json().result?.structuredContent?.machine, 'laptop')
  // A refused request writes nothing.
  assert.equal((await host.rpc('tools/call', { name: 'post', arguments: work('work-refused') }, served(peers.phone))).status, 403)
  assert.equal(await host.own('app:work-refused'), null)
})

test('/mcp takes only the UI route\'s Host and login, and no browser', async (t) => {
  const host = await startHost(t)
  const whoami = (headers: Headers) => host.rpc('tools/call', { name: 'whoami', arguments: {} }, headers)
  const wrongHost = await whoami({ ...served(peers.laptop), Host: 'other.example.test:8443' })
  assert.deepEqual([wrongHost.status, wrongHost.json<object>()], [403, { error: 'wrong host' }])
  const wrongLogin = await whoami({ ...served(peers.laptop), 'Tailscale-User-Login': 'other@example.com' })
  assert.deepEqual([wrongLogin.status, wrongLogin.json<object>()], [403, { error: 'wrong login' }])
  const { 'Tailscale-User-Login': _, ...noLogin } = served(peers.laptop)
  assert.equal((await whoami(noLogin)).status, 403)
  assert.equal((await whoami({ ...served(peers.laptop), 'Sec-Fetch-Site': 'same-origin' })).status, 403)
  assert.equal((await whoami({ ...served(peers.laptop), Origin: 'https://other.example.test' })).status, 403)
  assert.equal((await whoami({ ...served(peers.laptop), Origin: 'https://devchat.example.test:8443' })).status, 200)
})

test('JSON-RPC: initialize, ping, tools/list with the advertised tools, notifications, and the errors', async (t) => {
  const host = await startHost(t)
  const initialize = await host.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  assert.deepEqual(initialize.json(), { jsonrpc: '2.0', id: 7, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'devchat', version: '9.9.9' } } })
  assert.equal(initialize.headers['mcp-session-id'], undefined, 'stateless: no session')
  assert.equal((await host.rpc('initialize', { protocolVersion: '1999-01-01' })).json().result?.protocolVersion, '2025-06-18')
  assert.deepEqual((await host.rpc('ping')).json(), { jsonrpc: '2.0', id: 7, result: {} })
  const listed = (await host.rpc('tools/list')).json().result as { tools: { name: string; inputSchema: { type: string } }[] }
  assert.deepEqual(listed.tools.map(({ name }) => name), fixture.reads.tools)
  assert.ok(listed.tools.every(({ inputSchema }) => inputSchema.type === 'object'))

  const notified = await host.call('/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })
  assert.deepEqual([notified.status, notified.text], [202, ''])
  assert.deepEqual((await host.rpc('resources/list')).json().error, { code: -32601, message: 'Method not found' })
  assert.equal((await host.rpc('tools/call', { name: 'inbox', arguments: {} })).json().error?.code, -32602)
  assert.equal((await host.rpc('tools/call', { name: 'whoami', arguments: { machine: 'desktop' } })).json().error?.code, -32602)
  assert.equal((await host.rpc('tools/call', { name: 'post', arguments: { text: 'no rid' } })).json().error?.code, -32602)
  const parse = await host.call('/mcp', { body: '{"jsonrpc":' })
  assert.deepEqual([parse.status, parse.json()], [400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }])
  const batch = await host.call('/mcp', { body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] })
  assert.deepEqual([batch.status, batch.json().error?.code], [400, -32600])
  assert.equal((await host.call('/mcp', { body: { jsonrpc: '2.0', id: null, method: 'ping' } })).json().error?.code, -32600)
  const get = await host.call('/mcp', { method: 'GET' })
  assert.deepEqual([get.status, get.headers.allow], [405, 'POST'])
  assert.equal((await host.call('/mcp', { method: 'DELETE' })).status, 405)
  assert.equal((await host.call('/mcp', { headers: { ...served(peers.laptop), 'Content-Type': 'text/plain' }, body: '{}' })).status, 415)
  const big = await host.call('/mcp', { body: { jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(64 * 1024) } } })
  assert.equal(big.status, 413)
  // MCP-Protocol-Version: a supported one or none passes; another is 400 with fixed words.
  assert.equal((await host.rpc('ping', undefined, { ...served(peers.laptop), 'MCP-Protocol-Version': '2025-06-18' })).status, 200)
  const version = await host.rpc('ping', undefined, { ...served(peers.laptop), 'MCP-Protocol-Version': '1999-01-01' })
  assert.deepEqual([version.status, version.json<object>()], [400, { error: 'unsupported MCP-Protocol-Version' }])
})

test('post overwrites a forged machine with the verified one and marks the root mv=1; a Board inbox post with a forged machine applies as claimed, without mv', async (t) => {
  const host = await startHost(t)
  const decision = await host.post(work('work-forged', { machine: 'desktop' }))
  assert.equal(decision?.applied, true)
  assert.equal(host.wakes(), 1, 'a post that wrote wakes the ingest loop')
  assert.deepEqual(await host.rootLabels('work-forged'), {
    rid: 'work-forged', by: 'laptop-claude', repo: 'example/project', machine: 'laptop', env: 'env-laptop', mv: '1', status: 'open', stage: 'started',
  })
  // The receipt keeps the verification across a restart and scopes it to this epoch.
  const [own] = (await host.inbox()).filter(({ id }) => id === decision?.inbox)
  assert.equal(JSON.parse(own?.text ?? '{}').machine, 'laptop')
  assert.deepEqual({ ...own?.labels, digest: undefined }, { digest: undefined, admitted: '1', machine: 'laptop', epoch: '1' })

  await host.submit(work('work-claimed', { machine: 'desktop', thread: 'thread-claimed' }), 'mcp:work-claimed')
  await host.writer.pass()
  assert.deepEqual(await host.rootLabels('work-claimed'), {
    rid: 'work-claimed', by: 'laptop-claude', repo: 'example/project', machine: 'desktop', env: 'env-desktop', status: 'open', stage: 'started',
  })
})

test('A saved MCP decision and a canonical-only reply replay after the target repo leaves the allowlist', async (t) => {
  const allowlist = ['example']
  const host = await startHost(t, { allowlist })
  await host.post(work('work-replay-root'))
  const { intent, answer } = fixture.post.canonicalReplay
  const saved = { ...intent, rid: 'note-saved' }
  const first = await host.post(saved)
  assert.equal(first?.applied, true)
  await host.submit({ ...intent, rid: String(intent.rid) })
  await host.writer.pass()
  allowlist.pop()

  assert.deepEqual(await host.post(saved), first)
  const replayed = await host.post(intent)
  assert.match(String(replayed?.inbox ?? ''), /^\d+$/)
  assert.deepEqual(replayed, { ...answer, inbox: (await host.own(`mcp:${intent.rid}`))?.id })
  assert.deepEqual(await host.post(intent), replayed)
  const newest = await host.post({ ...intent, rid: 'note-new' })
  assert.equal(newest?.refused, 'repo')
  assert.equal(await host.own('app:note-new'), null)
})

test('MCP refolds a canonical-only replay before applying the guard to new text', async (t) => {
  const host = await startHost(t)
  const intent = work('work-legacy-guard', { text: 'Use api_key=example.' })
  const old = await host.owner.post('work', {
    id: 'app:work-legacy-guard',
    text: intent.text,
    labels: { rid: intent.rid, by: 'laptop-claude', repo: 'example/project', machine: 'laptop', mv: '1',
      digest: sha256(intent.text) },
  })
  assert.equal(old.labels.status, undefined)
  const replayed = await host.post(intent)
  assert.match(String(replayed?.inbox ?? ''), /^\d+$/)
  assert.deepEqual(replayed, { rid: intent.rid, applied: true, inbox: (await host.own('mcp:work-legacy-guard'))?.id })
  assert.equal((await host.rootLabels(intent.rid)).status, 'open')
})

test('Only a receipt with the current epoch, matching machine, and app receipt ID can verify a new root', async (t) => {
  const host = await startHost(t)
  await host.writer.pass()
  const marker = await host.owner.posted(boardMarker.id)
  await host.owner.label(marker.id, { set: { epoch: '2' } })
  const cases = [
    { rid: 'work-prior-epoch', id: 'mcp:work-prior-epoch', machine: 'laptop', epoch: '1' },
    { rid: 'work-mismatched-machine', id: 'mcp:work-mismatched-machine', machine: 'desktop', epoch: '2' },
    { rid: 'work-other-id', id: 'other-id', machine: 'laptop', epoch: '2' },
  ]
  const receipts = []
  for (const { rid, id, machine, epoch } of cases) {
    const intent = work(rid, { thread: 'thread-claimed' })
    receipts.push(await host.owner.post('inbox', { id, text: JSON.stringify(intent), labels: { machine, epoch } }))
  }
  await host.writer.pass()
  for (const { rid } of cases) {
    assert.deepEqual(await host.rootLabels(rid), {
      rid, by: 'laptop-claude', repo: 'example/project', machine: 'laptop', env: 'env-laptop', status: 'open', stage: 'started',
    })
  }
  assert.equal((await host.owner.posted(appMarker.id)).labels.applied, receipts.at(-1)?.id)
})

test('A rid a client posted to Board first is refused rid through post, and the client\'s root never gets mv', async (t) => {
  const host = await startHost(t)
  const intent = work('work-first')
  await host.submit(intent)
  const decision = await host.post(intent)
  assert.equal(decision?.refused, 'rid')
  assert.equal(typeof decision?.inbox, 'string')
  assert.equal((await host.rootLabels('work-first')).mv, undefined)
  // Again after the client's post was folded by an earlier pass: still refused, still no mv.
  await host.submit(work('work-second'))
  await host.writer.pass()
  assert.equal((await host.post(work('work-second')))?.refused, 'rid')
  assert.equal((await host.rootLabels('work-second')).mv, undefined)
})

test('A retried post answers the first decision and writes nothing twice; the same rid with another body is refused rid', async (t) => {
  const host = await startHost(t)
  const first = await host.post(work('work-retry'))
  const again = await host.post(work('work-retry'))
  assert.deepEqual(again, first)
  const refused = await host.post(work('work-refused-retry', { repo: 'elsewhere/project' }))
  assert.deepEqual(await host.post(work('work-refused-retry', { repo: 'elsewhere/project' })), refused)
  assert.equal(refused?.refused, 'repo')
  const ours = (await host.inbox()).filter(({ text }) => text.includes('work-retry'))
  assert.equal(ours.length, 1, 'one inbox post')
  assert.equal((await host.owner.threads({ channel: 'work', label: ['rid=work-retry'] })).threads.length, 1, 'one canonical post')
  // Same rid, another body: Board hands back the first post, whose digest differs.
  const other = await host.post(work('work-retry', { text: 'Something else.' }))
  assert.deepEqual(other, { rid: 'work-retry', refused: 'rid' })
  assert.equal((await host.inbox()).filter(({ text }) => text.includes('work-retry')).length, 1)
})

test('A rid that names one of the app\'s own client IDs takes none of them: not the marker app, nor the canonical ID app:<rid> a later intent needs', async (t) => {
  const host = await startHost(t)
  await host.writer.pass()
  const marker = await host.owner.posted(appMarker.id)
  assert.equal((await host.post(work('app')))?.applied, true)
  const after = await host.owner.posted(appMarker.id)
  assert.deepEqual([after.id, after.text], [marker.id, marker.text])
  // A rid spelled as another intent's canonical client ID, then that intent: both apply.
  assert.equal((await host.post(work('app:work-later')))?.applied, true)
  assert.equal((await host.post(work('work-later')))?.applied, true)
  assert.equal((await host.rootLabels('work-later')).mv, '1')
})

test('A root post wrote keeps mv when a later process re-reads the same inbox post without the mark', async (t) => {
  const host = await startHost(t)
  const decision = await host.post(work('work-restart', { thread: 'thread-restart' }))
  assert.equal(decision?.applied, true)
  // Re-read an older receipt from before the app stored verification labels.
  const receipt = await host.owner.posted('mcp:work-restart')
  await host.owner.label(receipt.id, { unset: ['machine', 'epoch'] })
  await rm(host.stateFile)
  await createStateWriter({ settings: { allowlist: settings.allowlist, machines }, stateFile: host.stateFile }).pass()
  const own = (await host.inbox()).find(({ id }) => id === decision?.inbox)
  assert.equal(own?.labels.refused, undefined, 'the replay is not refused rid')
  assert.equal((await host.rootLabels('work-restart')).mv, '1')
  assert.equal((await host.rootLabels('work-restart')).thread, 'thread-restart')
})

test('The LocalAPI whois: the socket path, Host header, and query tailscaled takes; the machine name from Node.Name, never Hostinfo; the self rule; 404 as unknown; a deadline', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-whois-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const socketPath = join(dir, 'tailscaled.sock')
  const seen: string[] = []
  let hang = false
  const fake = createServer((req, res) => {
    seen.push(`${req.headers.host} ${req.url}`)
    if (hang) return
    if (req.headers.host !== 'local-tailscaled.sock') return void res.writeHead(403).end('invalid localapi request')
    const url = new URL(req.url ?? '/', 'http://local-tailscaled.sock')
    if (url.pathname === '/localapi/v0/status') return void res.writeHead(200).end(JSON.stringify({ Self: { ID: 'nSELF', HostName: 'build-host-tailnet' }, Peer: {} }))
    const node = {
      '100.64.0.3': { StableID: 'nSELF', Name: 'build-host-tailnet.example.ts.net.', Hostinfo: { Hostname: 'build-host-tailnet' } },
      'fd7a:115c:a1e0::1': { StableID: 'nPEER', Name: 'laptop.example.ts.net.', Hostinfo: { Hostname: 'laptop' } },
      // A second node that reports the laptop's host name: tailscaled gives it a machine name of its own.
      '100.64.0.5': { StableID: 'nOTHER', Name: 'laptop-1.example.ts.net.', Hostinfo: { Hostname: 'laptop' } },
    }[url.searchParams.get('addr') ?? '']
    if (url.pathname !== '/localapi/v0/whois' || !node) return void res.writeHead(404).end('no match for IP:port')
    res.writeHead(200).end(JSON.stringify({ Node: { ID: 1, ...node, Key: 'nodekey:x' }, UserProfile: { LoginName: 'user@example.com' }, CapMap: {} }))
  })
  fake.listen(socketPath)
  await once(fake, 'listening')
  t.after(() => fake.close())
  const whois = createLocalWhois({ socketPath, timeoutMs: 200 })
  assert.deepEqual(await whois('100.64.0.3'), { name: 'build-host-tailnet', self: true })
  assert.deepEqual(await whois('fd7a:115c:a1e0::1'), { name: 'laptop', self: false })
  assert.deepEqual(await whois('100.64.0.5'), { name: 'laptop-1', self: false })
  assert.equal(await whois('100.64.0.200'), 'unknown')
  assert.deepEqual(seen.slice(0, 2), ['local-tailscaled.sock /localapi/v0/whois?addr=100.64.0.3', 'local-tailscaled.sock /localapi/v0/status?peers=false'])
  assert.equal(seen[2], 'local-tailscaled.sock /localapi/v0/whois?addr=fd7a%3A115c%3Aa1e0%3A%3A1')
  // Through the route: the node that reports the laptop's host name is not the laptop.
  const host = await startHost(t, { whois })
  const refused = await host.rpc('tools/call', { name: 'whoami', arguments: {} }, served('100.64.0.5'))
  assert.deepEqual([refused.status, refused.json<object>()], [403, { error: machineRefusals.machine[1], refused: 'machine' }])
  assert.equal((await host.tool('whoami', {}, served('fd7a:115c:a1e0::1'))).structuredContent?.machine, 'laptop')
  hang = true
  await assert.rejects(whois('100.64.0.3'))
  await assert.rejects(createLocalWhois({ socketPath: join(dir, 'missing.sock') })('100.64.0.3'))
})

test('Node\'s own fetch, as the plugin calls /mcp, sends neither Origin nor Sec-Fetch-Site, so the browser check passes it', async (t) => {
  let headers: IncomingHttpHeaders = {}
  const echo = createServer((req, res) => {
    headers = req.headers
    res.writeHead(200).end('{}')
  })
  echo.listen(0, '127.0.0.1')
  await once(echo, 'listening')
  t.after(() => echo.close())
  await fetch(`http://127.0.0.1:${(echo.address() as AddressInfo).port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}', redirect: 'error' })
  assert.equal(headers.origin, undefined)
  assert.equal(headers['sec-fetch-site'], undefined)
})

test('contract 5 files planned items and publishes read-only item tools', async (t) => {
  const host = await startHost(t)
  for (const [name, read] of [['item_list', fixture.reads.list], ['item_show', fixture.reads.show]] as const) {
    assert.deepEqual((await host.tool(name, read.args)).structuredContent, read.answer)
  }
  const item = { ...work('intake'), kind: 'item', harness: 'codex', issue: 'example/project#1' }
  const posted = await host.post(item)
  assert.equal(posted?.applied, true)
  assert.deepEqual(await host.post(item), posted)
  const filtered = (await host.tool('item_list', { repo: 'Example/Project', status: 'planned' })).structuredContent
  assert.deepEqual((filtered?.items as { labels: { rid: string; stage: string } }[]).map(({ labels }) => [labels.rid, labels.stage]), [['intake', 'planned']])
  const shown = (await host.tool('item_show', { rid: item.rid })).structuredContent?.item as { text: string; labels: Record<string, string> }
  assert.equal(shown.text, item.text)
  assert.equal(shown.labels.machine, 'laptop')
  assert.equal(shown.labels.thread, undefined)
  assert.equal((await host.rpc('tools/call', { name: 'item_show', arguments: { rid: 'no space' } })).json().error?.code, -32602)
})

test('work-lane item serializes without machine or environment, and appears in Inbox', async (t) => {
  const host = await startHost(t)
  const item = { v: 1, rid: 'lane-item', kind: 'item', channel: 'work', text: 'Read the checklist.', by: 'devchat-work', work: 1 }
  assert.equal((await host.post(item))?.applied, true)
  const receipt = await host.own('mcp:lane-item')
  assert.deepEqual(JSON.parse(receipt?.text ?? 'null'), item)
  for (const key of ['repo', 'issue', 'machine', 'env', 'thread', 'harness', 'mv']) {
    assert.equal(receipt?.labels[key], undefined, key)
    assert.equal((await host.rootLabels(item.rid))[key], undefined, key)
    assert.deepEqual(await host.post({ ...item, rid: `invalid-${key}`, [key]: 'example/data' }), { rid: `invalid-${key}`, refused: 'invalid' })
  }
  const inbox = (await host.tool('item_list', { repo: null })).structuredContent?.items as { labels: { rid: string } }[]
  assert.deepEqual(inbox.map(({ labels }) => labels.rid), ['lane-item'])
})

test('item canonical replay without an MCP receipt uses the normalized request', async (t) => {
  const host = await startHost(t)
  const item = { ...work('direct-item'), kind: 'item', harness: 'codex', issue: 'https://github.com/Example/Project/issues/001' }
  const variants = [
    [item, undefined],
    [{ ...item, repo: 'Example/Project', issue: 'example/project#1' }, undefined],
    [{ ...item, repo: 'example/other' }, 'rid'],
    [{ ...item, issue: 'example/project#2' }, 'rid'],
    [{ ...item, text: 'Different text.' }, 'rid'],
    [{ ...item, machine: 'desktop' }, 'rid'],
    [{ ...item, harness: 't3' }, 'rid'],
    [{ ...item, by: 'other' }, 'rid'],
    [{ v: 1, rid: item.rid, kind: 'item', channel: 'work', by: item.by, text: item.text, work: 1 }, 'rid'],
  ] as const
  const posts = []
  for (const [index, [intent, refusal]] of variants.entries()) {
    posts.push([await host.submit(intent, `item-request-${index}`), refusal] as const)
  }
  await host.writer.pass()
  const inbox = await host.inbox()
  for (const [post, refusal] of posts) assert.equal(inbox.find(({ id }) => id === post.id)?.labels.refused, refusal, post.id)
  const labels = await host.rootLabels(item.rid)
  assert.equal(labels.issue, 'example/project#1')
  assert.match(labels.req ?? '', /^1:[a-f0-9]{64}$/)
  assert.equal((await host.own(`mcp:${item.rid}`)), null)
})

test('new todo intents are refused update and applied todos can still replay', async (t) => {
  const host = await startHost(t)
  const todo = { v: 1, rid: 'old-todo', kind: 'todo', channel: 'todos', text: 'An existing todo.', by: 'agent', machine: 'laptop' }
  await host.owner.post('todos', { id: 'app:old-todo', text: todo.text, labels: { rid: todo.rid, by: todo.by, machine: 'laptop', env: 'env-laptop', digest: sha256(todo.text) } })
  const replay = await host.submit(todo)
  const newer = await host.submit({ ...todo, rid: 'new-todo' })
  await host.writer.pass()
  const inbox = await host.inbox()
  assert.equal(inbox.find(({ id }) => id === replay.id)?.labels.refused, undefined)
  assert.equal(inbox.find(({ id }) => id === newer.id)?.labels.refused, 'update')
  assert.equal(await host.own('app:new-todo'), null)
  assert.equal((await host.post({ ...todo, rid: 'new-mcp-todo' }))?.refused, 'update')
})

test('items in Inbox need qualified issues on either ingress', async (t) => {
  const host = await startHost(t)
  const item = { v: 1, rid: 'inbox-bare', kind: 'item', channel: 'work', issue: '#42', text: 'Check this.', by: 'agent' }
  const direct = await host.submit(item)
  await host.writer.pass()
  assert.equal((await host.inbox()).find(({ id }) => id === direct.id)?.labels.refused, 'invalid')
  assert.equal((await host.post({ ...item, rid: 'inbox-bare-mcp' }))?.refused, 'invalid')
  assert.equal((await host.post({ ...item, issue: 'example/project#42', rid: 'inbox-qualified' }))?.applied, true)
})

test('implicit item lookup uses the verified environment and excludes resolved items', async (t) => {
  const host = await startHost(t)
  const capture = { v: 1, kind: 'item', channel: 'work', by: 'desktop-claude', text: 'A saved item.' }
  const start = { v: 1, kind: 'start', by: 'laptop-codex', thread: 'shared-thread', harness: 'codex' }
  for (const [rid, peer] of [['item-a', peers.laptop], ['item-b', peers.desktop], ['item-c', peers.laptop]] as const) {
    assert.equal((await host.post({ ...capture, rid }, peers.desktop))?.applied, true)
    assert.equal((await host.post({ ...start, rid: 'start-' + rid, root: rid }, peer))?.applied, true)
  }
  const list = async (peer: string, thread = 'shared-thread') => {
    const result = await host.tool('item_list', { thread }, served(peer))
    return (result.structuredContent?.items as { labels: { rid: string } }[]).map(({ labels }) => labels.rid).sort()
  }
  assert.deepEqual(await list(peers.laptop), ['item-a', 'item-c'])
  assert.deepEqual(await list(peers.desktop), ['item-b'])
  assert.deepEqual(await list(peers.laptop, 'other-thread'), [])
  await host.post({ v: 1, kind: 'done', rid: 'done-c', root: 'item-c', by: 'laptop-codex', text: '' })
  assert.deepEqual(await list(peers.laptop), ['item-a'])
  const result = await host.tool('item_show', { rid: 'item-a' })
  assert.deepEqual((result.structuredContent?.item as { attachment: unknown }).attachment,
    { rid: 'start-item-a', thread: 'shared-thread', env: 'env-laptop', machine: 'laptop', harness: 'codex' })
})
