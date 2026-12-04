import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { createApp } from '../src/server/app.ts'
import { createBridge } from '../src/server/bridge.ts'
import { createIngestLoop } from '../src/server/ingest-loop.ts'
import { createT3Connection } from '../src/server/t3-connection.ts'
import { createT3Mcp, redirectUri, T3ConnectError, t3Tools } from '../src/server/t3-mcp.ts'
import { T3Error } from '../src/server/t3-port.ts'
import { createStateWriter } from '../src/server/writer.ts'
import { createMemoryBoard, createT3Fake } from '../src/testing/index.ts'

const ui = (n: number) => `ui-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const day = 24 * 60 * 60 * 1000
/** The codes each stub's user minted, by level: T3 redeems a code only for its own level, once (P4 Q2). */
const minted = { 'AUTO-FIRST0000001': 'auto', 'AUTO-SECOND000002': 'auto', 'AUTO-THIRD0000003': 'auto', 'AUTO-FOURTH000004': 'auto', 'AUTO-FIFTH0000005': 'auto', 'FULL-OTHERLEVEL01': 'full-access' }

type Answer = 'json' | 'sse'
type Logged = { path: string; method?: string; tool?: string; session?: string; environmentId?: string }

/**
 * T3 Code as P4 describes it, on 127.0.0.1: OAuth (register, decision with a pairing code, token
 * with PKCE) and Streamable HTTP MCP, backed by the T3 fake. Every request is logged with its
 * JSON-RPC method and tool. Nothing here is a real T3 or a real OAuth endpoint.
 */
async function startStub(t: TestContext) {
  const fake = createT3Fake({ pageSize: 100 })
  const log: Logged[] = []
  const tokens = new Set<string>()
  const sessions = new Set<string>()
  /** The token that started each session. */
  const sessionTokens = new Map<string, string>()
  const pending = new Map<string, { challenge: string; clientId: string; redirect: string }>()
  const codes = new Map<string, string>(Object.entries(minted))
  const stub = {
    fake, log, tokens, sessions,
    origin: '',
    /** Each launch's arguments, as the app sent them. */
    launchArgs: [] as Record<string, unknown>[],
    /** Launches answer `runId` and `status` as null, as T3 may. */
    launchRunNull: false,
    /** How the next answers come: a JSON body, or an event stream with a notification first, left open. */
    answer: 'json' as Answer,
    /** Unknown sessions get this: 404 after a T3 restart, or 400. */
    lostSession: 404 as 404 | 400,
    /** Overrides the decision's answer, to test what the app refuses. */
    decision: undefined as ((input: { state: string; code: string; redirect: string }) => [number, unknown, Record<string, string>?]) | undefined,
    /** Overrides the token endpoint's body. */
    tokenBody: undefined as string | undefined,
    /** T3's own origin, as it writes `iss` and reads `resource`: the stub's, unless a test serves another port through it. */
    issuer: '',
    /** Sends to a thread above the caller's level fail as T3 words it (P4 Q3). */
    aboveLimit: false,
    /** The next tool call fails with this text, as T3 words a declared failure, and does nothing. */
    toolError: undefined as string | undefined,
    /** The next send is performed, then answered with a JSON-RPC internal error or a tool error devchat does not know. */
    afterSend: undefined as 'rpc-internal' | 'tool-unknown' | undefined,
    /** The next read answers an empty page with a numeric `earlierPosition`, as a page of hidden items may. */
    emptyRead: false,
    /** Threads archived in T3: a send to one is refused before it is dispatched (T3's sendToThread). */
    archived: new Set<string>(),
    /** The next MCP request in a session gets this HTTP status and nothing else. */
    httpFail: 0,
    /** The next answer in a session is this, built from the request's id and the real result. */
    rawAnswer: undefined as ((id: unknown, result: unknown) => unknown) | undefined,
    /** An event stream sends T3's own request, with the call's id, before the answer. */
    serverRequestFirst: false,
    /** Sends and reads leave out `runId`, `status`, and `recentRuns`, as an older peer may; else they carry the fake's, with null for a message in no run. */
    bareRuns: false,
    /** Messages whose text a read gives as cut (`textTruncated`), by their whole text. */
    truncate: new Set<string>(),
    /** The next initialize names the session with these `mcp-session-id` values, each a session the stub then serves. */
    sessionIds: undefined as string[] | undefined,
    /**
     * The next send is performed, then T3 drops every session and the token, and answers 404, as its
     * pre-response hook can after the call ran: the client's new session then meets a 401.
     */
    goneAfterSend: false,
    /** An event stream's line ends: LF, CR alone, or CRLF with the CR and LF in separate writes. */
    lineEnd: 'lf' as 'lf' | 'cr' | 'crlf-split',
    /** Pads the next MCP answer with this many bytes, or the token endpoint's answer with `oauthPad`. */
    mcpPad: 0,
    oauthPad: 0,
    issued: 0,
    /** Requests sent under a session another token started. */
    crossed: 0,
    /** Every body the stub sent, so a test can look for a planted secret in what the app passes on. */
    sent: [] as string[],
    revoke: (token: string) => void tokens.delete(token),
    /** T3 stops: its port refuses every connection. */
    close: async () => {},
    /** A T3 restart: the MCP sessions are gone, the tokens stay (P4 Q5). */
    restart: () => sessions.clear(),
    tools: () => [...new Set(log.flatMap(({ method, tool }) => (method ? [tool ? `${method}:${tool}` : method] : [])))].sort(),
  }

  const send = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    stub.sent.push(text)
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(text)
  }
  const readBody = async (incoming: IncomingMessage) => {
    let text = ''
    for await (const chunk of incoming as AsyncIterable<Buffer>) text += chunk.toString('utf8')
    return text
  }

  async function tool(name: string, args: Record<string, unknown>) {
    const threadId = String(args.threadId ?? '')
    const target = typeof args.environmentId === 'string' ? { environmentId: args.environmentId } : {}
    try {
      if (stub.toolError !== undefined) {
        const error = stub.toolError
        stub.toolError = undefined
        return { error }
      }
      if (name === t3Tools.launch) {
        const selection = args.modelSelection as { instanceId: string; model: string }
        assert.ok(selection.instanceId && selection.model, 'modelSelection names an instance and a model')
        stub.launchArgs.push(args)
        const launched = await fake.port.launch({ title: String(args.title), projectId: String(args.projectId), model: `${selection.instanceId}/${selection.model}`, message: String(args.message), clientRequestId: String(args.clientRequestId), ...target, ...(args.runtimeMode === 'full-access' ? { runtimeMode: 'full-access' as const } : {}) })
        // T3's launch answer (P4): `runId` and `status` may be null.
        return { threadId: launched.threadId, link: 't3://thread', projectId: args.projectId, modelSelection: selection, runId: stub.launchRunNull ? null : launched.runId ?? null, status: stub.launchRunNull ? null : launched.status ?? null }
      }
      if (name === t3Tools.links) {
        const { environmentId, links } = await fake.port.links()
        return { environmentId, links: links.map((link) => ({ ...link, lastError: null })), notListed: 'Link it in T3.' }
      }
      if (name === t3Tools.projects) {
        const all = await fake.port.projects(target)
        const start = Number(args.cursor ?? 0)
        const page = all.slice(start, start + Number(args.limit ?? 100))
        return {
          projects: page.map(({ projectId, title, repository }) => ({ id: projectId, title, workspaceRoot: `/work/${title}`, // T3 may give a field it lacks as null.
          repositoryIdentity: repository ? { displayName: null, ...repository } : null, scripts: [] })),
          nextCursor: start + page.length < all.length ? start + page.length : null,
        }
      }
      if (name === t3Tools.send) {
        if (stub.archived.has(threadId)) return { error: `Thread ${threadId} is archived and cannot receive messages.` }
        // T3's declared failure (P6): JSON with the code that says it, in the wording of 20261202.
        if (stub.aboveLimit) return { error: JSON.stringify({ _tag: 'OrchestratorMcpFailure', code: 'runtime_mode_escalation_denied', message: aboveLimitText(threadId) }) }
        const { messageId, runId, status } = await fake.port.send({ threadId, message: String(args.message), clientRequestId: String(args.clientRequestId), ...target })
        const after = stub.afterSend
        stub.afterSend = undefined
        if (after === 'rpc-internal') return { rpcError: -32603 }
        if (after === 'tool-unknown') return { error: 'The run could not be queued.' }
        return { threadId, messageId, ...(stub.bareRuns ? {} : { runId, status }), delivery: 'queued' }
      }
      if (name === t3Tools.read) {
        assert.equal(args.view, 'messages')
        if (stub.emptyRead) {
          stub.emptyRead = false
          const newest = stub.fake.messages(threadId).at(-1)?.position ?? 0
          return { thread: { threadId }, recentRuns: [], nextPosition: null, hasMore: true, earlierPosition: newest + 1, items: [] }
        }
        const { messages, thread, runs = [] } = await fake.port.read({
          threadId, limit: Number(args.limit), ...(args.beforePosition === undefined ? {} : { beforePosition: Number(args.beforePosition) }),
          ...(args.runLimit === undefined ? {} : { runLimit: Number(args.runLimit) }), ...target,
        })
        return {
          thread: { threadId, ...thread, model: 'model-1', runtimeMode: 'full-access', archived: false }, nextPosition: null, hasMore: false,
          ...(stub.bareRuns ? {} : { recentRuns: runs.map(({ runId, status }, n) => ({ runId, ordinal: runs.length - n, status, providerInstanceId: 'codex', model: 'model-1', requestedAt: '2026-12-03T00:00:00.000Z', startedAt: null, completedAt: null })) }),
          // Null once the page reaches the thread's first message, as T3 answers.
          earlierPosition: messages[0] === undefined || messages[0].position === stub.fake.messages(threadId)[0]?.position ? null : messages[0].position,
          items: messages.map(({ id, position, role, text, createdAt, runId }) => ({
            itemId: id, position, visibility: 'local', sourceThreadId: threadId, ...(stub.bareRuns ? {} : { runId: runId ?? null }), messageId: null, createdBy: role === 'user' ? 'user' : 'agent',
            creationSource: 'mcp', type: role === 'user' ? 'user_message' : role === 'assistant' ? 'assistant_message' : 'proposed_plan', status: 'completed', title: null,
            ...(stub.truncate.has(text) ? { text: text.slice(0, 2), textTruncated: true } : { text, textTruncated: false }), updatedAt: createdAt,
          })),
        }
      }
      return { error: `Tool ${name} is not one the stub serves` }
    } catch (error) {
      if (error instanceof T3Error && error.reason === 'thread-missing') return { error: `Thread ${threadId} was not found. Did you mean \`mcp:${threadId}\`?` }
      throw error
    }
  }

  async function mcp(incoming: IncomingMessage, response: ServerResponse) {
    const message = JSON.parse(await readBody(incoming)) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }
    const session = incoming.headers['mcp-session-id']
    const environmentId = message.params?.arguments?.environmentId
    log.push({
      path: '/mcp', method: message.method, ...(message.params?.name ? { tool: message.params.name } : {}), ...(typeof session === 'string' ? { session } : {}),
      ...(typeof environmentId === 'string' ? { environmentId } : {}),
    })
    const token = /^Bearer (.+)$/.exec(incoming.headers.authorization ?? '')?.[1]
    if (!token || !tokens.has(token)) {
      return send(response, 401, { error: 'invalid_mcp_credential', message: 'A valid T3 Code MCP credential is required.' }, { 'www-authenticate': 'Bearer' })
    }
    if (message.method === 'initialize') {
      const id = `session-${sessions.size + 1}-${log.length}`
      const ids = stub.sessionIds ?? [id]
      stub.sessionIds = undefined
      // Each value, and the values joined as a client that reads one header would, is a session the stub serves.
      for (const one of [...ids, ids.join(', ')]) {
        sessions.add(one)
        sessionTokens.set(one, token)
      }
      return send(response, 200, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'T3 Code', version: 'stub' } } }, { 'mcp-session-id': ids.length === 1 ? ids[0] ?? id : ids })
    }
    if (typeof session !== 'string' || !sessions.has(session)) return send(response, stub.lostSession, { error: 'unknown session' })
    if (sessionTokens.get(session) !== token) stub.crossed += 1
    if (message.method === 'notifications/initialized') return void response.writeHead(202).end()
    if (stub.httpFail) {
      const status = stub.httpFail
      stub.httpFail = 0
      return send(response, status, { error: 'stub failure' })
    }
    let result: unknown
    if (message.method === 'ping') result = {}
    else if (message.method === 'tools/call') {
      const outcome = await tool(message.params?.name ?? '', message.params?.arguments ?? {})
      if (stub.goneAfterSend && message.params?.name === t3Tools.send) {
        stub.goneAfterSend = false
        sessions.clear()
        tokens.delete(token)
        return send(response, 404, { error: 'unknown session' })
      }
      if ('rpcError' in outcome) return send(response, 200, { jsonrpc: '2.0', id: message.id, error: { code: outcome.rpcError, message: 'Internal error' } })
      result = 'error' in outcome
        ? { isError: true, content: [{ type: 'text', text: outcome.error }] }
        : { isError: false, structuredContent: outcome, content: [{ type: 'text', text: JSON.stringify(outcome) }] }
    } else return send(response, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method ${message.method} not found` } })
    const pad = stub.mcpPad
    stub.mcpPad = 0
    // A two-byte character: the cap counts bytes, which a count of characters would halve.
    const raw = stub.rawAnswer
    stub.rawAnswer = undefined
    const answer = raw ? raw(message.id, result) : { jsonrpc: '2.0', id: message.id, result: pad ? { ...result as object, pad: '\u00e9'.repeat(pad / 2) } : result }
    if (stub.answer === 'json') return send(response, 200, answer)
    // An event stream: a notification first, then the answer, and the stream left open, as a server may.
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const end = stub.lineEnd === 'cr' ? '\r' : stub.lineEnd === 'crlf-split' ? '\r\n' : '\n'
    const event = (data: unknown) => `event: message${end}data: ${JSON.stringify(data)}${end}${end}`
    const notification = { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'working' } }
    if (stub.serverRequestFirst) response.write(event({ jsonrpc: '2.0', id: message.id, method: 'sampling/createMessage', params: { messages: [] } }))
    if (stub.lineEnd !== 'crlf-split') {
      response.write(event(notification))
      response.write(event(answer))
      return
    }
    // Each CR ends one write and its LF starts the next: a CRLF must not read as two line ends.
    for (const part of `${event(notification)}${event(answer)}`.split(/(?<=\r)/)) response.write(part)
  }

  async function oauth(incoming: IncomingMessage, response: ServerResponse, path: string) {
    const body = await readBody(incoming)
    log.push({ path })
    if (path === '/oauth/mcp/register') {
      const { redirect_uris } = JSON.parse(body) as { redirect_uris: string[] }
      return send(response, 201, { client_id: `client:${redirect_uris[0]}`, redirect_uris })
    }
    if (path === '/oauth/mcp/decision') {
      const { authorization, decision } = JSON.parse(body) as { authorization: Record<string, string>; decision: { _tag: string; access: string; code: string } }
      assert.equal(decision._tag, 'pairing-code')
      assert.equal(authorization.resource, `${stub.issuer || stub.origin}/mcp`)
      if (stub.decision) {
        const [status, answer, headers] = stub.decision({ state: authorization.state ?? '', code: decision.code, redirect: authorization.redirect_uri ?? '' })
        return send(response, status, answer, headers)
      }
      // A code is redeemed only for its own level, and only once.
      const level = codes.get(decision.code)
      if (level === undefined || level !== decision.access) return send(response, 400, { error: 'invalid_request', message: `code ${decision.code} cannot approve ${decision.access}` })
      codes.delete(decision.code)
      const code = `authcode-${++stub.issued}`
      pending.set(code, { challenge: authorization.code_challenge ?? '', clientId: authorization.client_id ?? '', redirect: authorization.redirect_uri ?? '' })
      const url = new URL(authorization.redirect_uri ?? '')
      url.search = new URLSearchParams({ code, state: authorization.state ?? '', iss: stub.issuer || stub.origin }).toString()
      return send(response, 200, { redirectTo: url.href })
    }
    if (path === '/oauth/mcp/token') {
      const form = new URLSearchParams(body)
      const grant = pending.get(form.get('code') ?? '')
      pending.delete(form.get('code') ?? '')
      const verified = grant && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === grant.challenge
      if (!grant || !verified || grant.clientId !== form.get('client_id') || grant.redirect !== form.get('redirect_uri')) return send(response, 400, { error: 'invalid_grant' })
      const token = `token-${stub.issued}-secret`
      tokens.add(token)
      // A clientRequestId replays only within one token session (P4 Q4).
      fake.changeNamespace()
      if (stub.tokenBody !== undefined) return send(response, 200, stub.tokenBody.replaceAll('TOKEN', token))
      return send(response, 200, { access_token: token, token_type: 'Bearer', expires_in: 30 * 86_400, scope: 'orchestration:read orchestration:operate', ...(stub.oauthPad ? { pad: 'x'.repeat(stub.oauthPad) } : {}) })
    }
    send(response, 404, { error: 'not found' })
  }

  const server = createServer((incoming, response) => {
    const path = new URL(incoming.url ?? '/', 'http://stub.invalid').pathname
    const handled = path === '/mcp' ? mcp(incoming, response) : path.startsWith('/oauth/') ? oauth(incoming, response, path) : (log.push({ path }), send(response, 404, {}))
    void Promise.resolve(handled).catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500)
      response.end(String(error))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((done) => server.close(done)))
  // The event streams the stub leaves open must not hold the test up.
  t.after(() => server.closeAllConnections())
  stub.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  stub.close = () => new Promise((done) => {
    server.closeAllConnections()
    server.close(() => done())
  })
  return stub
}

async function startClient(t: TestContext, { access = 'auto', now = () => new Date('2026-12-02T12:00:00Z') }: { access?: 'auto' | 'full-access'; now?: () => Date } = {}) {
  const stub = await startStub(t)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tokenFile = join(dir, 't3.json')
  const client = createT3Mcp({ origin: stub.origin, access, tokenFile, version: '0.0.0', now, timeout: 2_000 })
  const saved = async () => JSON.parse(await readFile(tokenFile, 'utf8')) as { token: string; expiresAt: string }
  return { stub, dir, tokenFile, client, saved }
}

/** T3's words for a send above the caller's level, as of 20261202 (P6). */
const aboveLimitText = (threadId: string) =>
  `Thread "${threadId}" runs in full-access/default, above this caller's auto/default limit. For linked calls, this limit is also capped by the link's approved access.`

const definite = (state?: string, reason?: string) => (error: unknown) =>
  error instanceof T3Error && error.kind === 'definite' && error.state === state && error.reason === reason

test('Connect: register, the decision with the code, the code from redirectTo, then the token with PKCE, saved mode 600', async (t) => {
  const { stub, client, tokenFile, saved } = await startClient(t)
  assert.deepEqual(await client.status(), { state: 'not-connected' })
  assert.deepEqual(stub.log, [], 'with no token, the status check asks T3 nothing')
  const { expiresAt } = await client.connect('AUTO-FIRST0000001')
  assert.equal(expiresAt, '2027-01-01T12:00:00.000Z')
  assert.deepEqual(stub.log.map(({ path }) => path), ['/oauth/mcp/register', '/oauth/mcp/decision', '/oauth/mcp/token'])
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600)
  assert.deepEqual(await saved(), { origin: stub.origin, access: 'auto', token: 'token-1-secret', expiresAt })
  assert.deepEqual(await client.status(), { state: 'connected', expiresAt })
})

for (const answer of ['json', 'sse'] as const) {
  test(`Tools answer as ${answer === 'json' ? 'application/json' : 'text/event-stream, with a notification first and the stream left open'}: launch, send, and read`, async (t) => {
    const { stub, client } = await startClient(t)
    await client.connect('AUTO-FIRST0000001')
    stub.answer = answer
    const { threadId } = await client.launch({ title: 'devchat coordinator 2026-12-02', projectId: 'project-1', model: 'claudeAgent/claude-opus-5-5', message: 'The brief.', clientRequestId: 'devchat-coordinator@2026-12-02' })
    assert.deepEqual(stub.fake.launched.map(({ title }) => title), ['devchat coordinator 2026-12-02'])
    await client.send({ threadId, message: '[devchat delivery] id=x\ndevchat-attempt: k', clientRequestId: 'x' })
    stub.fake.post(threadId, 'assistant', 'On it.')
    const { messages } = await client.read({ threadId, limit: 2 })
    assert.deepEqual(messages.map(({ role, text, position }) => [role, text, position]), [['user', '[devchat delivery] id=x\ndevchat-attempt: k', 2], ['assistant', 'On it.', 3]])
    const older = await client.read({ threadId, limit: 2, beforePosition: 2 })
    assert.deepEqual(older.messages.map(({ text }) => text), ['The brief.'])
    assert.deepEqual(await client.status(), { state: 'connected', expiresAt: '2027-01-01T12:00:00.000Z' })
  })
}

for (const lostSession of [404, 400] as const) {
  test(`After T3 drops the MCP session (${lostSession}), the client starts a new one once and the call goes through`, async (t) => {
    const { stub, client } = await startClient(t)
    await client.connect('AUTO-FIRST0000001')
    stub.lostSession = lostSession
    const { threadId } = await client.launch({ title: 'one', projectId: 'p', model: 'claudeAgent/m', message: 'm', clientRequestId: 'a' })
    stub.restart()
    await client.send({ threadId, message: 'after the restart', clientRequestId: 'b' })
    const initializes = stub.log.filter(({ method }) => method === 'initialize').length
    assert.deepEqual({ initializes, sent: stub.fake.accepted.send }, { initializes: 2, sent: 1 })
  })
}

test('Errors: a 401 is not-connected, a send above the token\'s level is mode-denied, a missing thread is thread-missing', async (t) => {
  const { stub, client, saved } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const { threadId } = await client.launch({ title: 'one', projectId: 'p', model: 'claudeAgent/m', message: 'm', clientRequestId: 'a' })
  stub.aboveLimit = true
  await assert.rejects(client.send({ threadId, message: 'x', clientRequestId: 'b' }), definite('mode-denied'))
  stub.aboveLimit = false
  // The same words without the code are not the refusal: only the code says the level was above.
  stub.toolError = aboveLimitText(threadId)
  await assert.rejects(client.send({ threadId, message: 'x', clientRequestId: 'b2' }), (error) => error instanceof T3Error && error.kind === 'uncertain' && error.state === undefined)
  stub.toolError = JSON.stringify({ code: 'runtime_mode_escalation_denied', message: 'Any wording at all.' })
  await assert.rejects(client.send({ threadId, message: 'x', clientRequestId: 'b3' }), definite('mode-denied'))
  await assert.rejects(client.read({ threadId: 'thread-404', limit: 1 }), definite(undefined, 'thread-missing'))
  stub.revoke((await saved()).token)
  await assert.rejects(client.send({ threadId, message: 'x', clientRequestId: 'c' }), definite('not-connected'))
  assert.deepEqual(await client.status(), { state: 'not-connected', expiresAt: '2027-01-01T12:00:00.000Z' })
  assert.equal(stub.fake.accepted.send, 0)
})

test('environmentId goes to T3 on launch, send, and read, and only when given; a read names the thread\'s title, provider, and project; links and projects list as T3 answers', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const { threadId } = await client.launch({ title: 'On the laptop', projectId: 'p', model: 'codex/gpt-6.2-sol', message: 'm', clientRequestId: 'a', environmentId: 'env-laptop' })
  await client.send({ threadId, message: 'x', clientRequestId: 'b', environmentId: 'env-laptop' })
  const read = await client.read({ threadId, limit: 1, environmentId: 'env-laptop' })
  assert.deepEqual(read.thread, { title: 'On the laptop', providerInstanceId: 'codex', projectId: 'p' })
  // Another machine has no such thread: the environment ID chose where the call went.
  await assert.rejects(client.read({ threadId, limit: 1 }), definite(undefined, 'thread-missing'))
  const calls = stub.log.filter(({ method }) => method === 'tools/call')
  assert.deepEqual(calls.map(({ tool, environmentId }) => [tool, environmentId]), [
    [t3Tools.launch, 'env-laptop'], [t3Tools.send, 'env-laptop'], [t3Tools.read, 'env-laptop'], [t3Tools.read, undefined],
  ])
  stub.fake.setLinks([{ environmentId: 'env-laptop', label: 'laptop', status: 'reachable', access: 'full-access', expiresAt: '2027-01-01T00:00:00.000Z' }])
  assert.deepEqual(await client.links(), {
    environmentId: 'env-host', links: [{ environmentId: 'env-laptop', label: 'laptop', status: 'reachable', access: 'full-access', expiresAt: '2027-01-01T00:00:00.000Z' }],
  })
  // 150 projects on the laptop: two pages, and the repository identity only where T3 has one.
  stub.fake.setProjects(Array.from({ length: 150 }, (_, n) => ({
    projectId: `project-${n}`, title: `p${n}`, ...(n === 0 ? { repository: { canonicalKey: 'github.com/example/project', owner: 'example', name: 'project' } } : {}),
  })), 'env-laptop')
  const projects = await client.projects({ environmentId: 'env-laptop' })
  assert.equal(projects.length, 150)
  assert.deepEqual(projects[0], { projectId: 'project-0', title: 'p0', repository: { canonicalKey: 'github.com/example/project', owner: 'example', name: 'project' } })
  assert.deepEqual(projects[1], { projectId: 'project-1', title: 'p1' })
  assert.deepEqual(await client.projects({}), [], 'the host has no projects in the fake')
  assert.deepEqual(stub.log.filter(({ tool }) => tool === t3Tools.projects).map(({ environmentId }) => environmentId), ['env-laptop', 'env-laptop', undefined])
})

test('A launch answers its thread, run, and status, null ones left out, and asks T3 for no workspace strategy, so the thread starts at the project\'s checkout; a runtime mode goes only when asked for', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const first = await client.launch({ title: 'Fix the test', projectId: 'p', model: 'codex/gpt-6.2-sol', message: 'm', clientRequestId: 'a' })
  assert.deepEqual(first, { threadId: first.threadId, runId: `run:${first.threadId}:1`, status: 'running' })
  stub.launchRunNull = true
  const second = await client.launch({ title: 'Again', projectId: 'p', model: 'claudeAgent/claude-opus-5-5', message: 'm', clientRequestId: 'b' })
  assert.deepEqual(second, { threadId: second.threadId })
  // Only a launch that asks for a runtime mode, as the hub proof's on a sandboxed machine, sends one.
  await client.launch({ title: 'Doctor', projectId: 'p', model: 'claudeAgent/claude-opus-5-5', message: 'm', clientRequestId: 'c', runtimeMode: 'full-access' })
  assert.deepEqual(stub.launchArgs.map((args) => Object.keys(args).sort()), [
    ['clientRequestId', 'message', 'modelSelection', 'projectId', 'title'], ['clientRequestId', 'message', 'modelSelection', 'projectId', 'title'],
    ['clientRequestId', 'message', 'modelSelection', 'projectId', 'runtimeMode', 'title'],
  ])
  assert.deepEqual(stub.launchArgs[1]?.modelSelection, { instanceId: 'claudeAgent', model: 'claude-opus-5-5' })
  assert.equal(stub.launchArgs[2]?.runtimeMode, 'full-access')
  assert.deepEqual(stub.fake.launched.map(({ runtimeMode }) => runtimeMode), [undefined, undefined, 'full-access'])
})

test('A send answers its run and status, and a read each item\'s run and the newest runs up to runLimit; a peer that leaves them out still parses', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  stub.fake.addThread({ threadId: 'thread-a', title: 'A', providerInstanceId: 'codex' })
  const first = await client.send({ threadId: 'thread-a', message: 'one', clientRequestId: 'a' })
  const second = await client.send({ threadId: 'thread-a', message: 'two', clientRequestId: 'b' })
  assert.deepEqual([first.runId, first.status, second.runId, second.status], ['run:thread-a:1', 'running', 'run:thread-a:2', 'queued'])
  stub.fake.setRun('run:thread-a:1', 'completed')
  stub.fake.post('thread-a', 'assistant', 'Done.', { runId: 'run:thread-a:1' })
  stub.fake.post('thread-a', 'assistant', 'A note in no run.')
  const read = await client.read({ threadId: 'thread-a', limit: 10, runLimit: 1 })
  assert.deepEqual(read.messages.map(({ text, runId }) => [text, runId]), [['one', 'run:thread-a:1'], ['two', 'run:thread-a:2'], ['Done.', 'run:thread-a:1'], ['A note in no run.', undefined]])
  assert.deepEqual(read.runs, [{ runId: 'run:thread-a:2', status: 'queued' }], 'runLimit reaches T3: only the newest run')
  assert.equal(stub.log.filter(({ tool }) => tool === t3Tools.read).length, 1)
  stub.bareRuns = true
  const bare = await client.send({ threadId: 'thread-a', message: 'three', clientRequestId: 'c' })
  assert.deepEqual(bare, { messageId: bare.messageId })
  const old = await client.read({ threadId: 'thread-a', limit: 10 })
  assert.equal(old.runs, undefined)
  assert.ok(old.messages.every(({ runId }) => runId === undefined))
})

test('A read keeps an item that is neither a user nor an assistant message, such as a proposed plan, as `other`, in its place and run', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  stub.fake.addThread({ threadId: 'thread-a', title: 'A', providerInstanceId: 'codex' })
  await client.send({ threadId: 'thread-a', message: 'Plan it.', clientRequestId: 'a' })
  const runId = 'run:thread-a:1'
  stub.fake.post('thread-a', 'assistant', 'Here is the plan.', { runId })
  stub.fake.post('thread-a', 'other', '1. Do it.', { runId })
  const read = await client.read({ threadId: 'thread-a', limit: 10 })
  assert.deepEqual(read.messages.map(({ role, position, runId: run }) => [role, position, run]), [['user', 1, runId], ['assistant', 2, runId], ['other', 3, runId]])
})

/** T3's words, as of 0.1.14-nightly.20261202, for a launch model the provider does not offer (`requireAdvertisedModel`, code `model_unavailable`). */
const modelUnavailableText = [
  'Model gpt-6.2-sol is not advertised by provider codex. Advertised models: gpt-6.1-terra, gpt-6-luna.',
  'Model gpt-6.2-sol needs provider codex at v0.200.0 or newer, but the detected CLI is v0.190.0.',
]

test('A launch whose model T3 does not offer on that machine is a definite model-unavailable refusal, in T3\'s words for this model or by its code; the same words for another model are not', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const launch = (clientRequestId: string) => client.launch({ title: 'one', projectId: 'p', model: 'codex/gpt-6.2-sol', message: 'm', clientRequestId, environmentId: 'env-laptop' })
  for (const [n, text] of [...modelUnavailableText, JSON.stringify({ _tag: 'OrchestratorMcpFailure', code: 'model_unavailable', message: 'Any wording at all.' })].entries()) {
    stub.toolError = text
    await assert.rejects(launch(`a${n}`), (error) => definite(undefined, 'model-unavailable')(error) && !(error as Error).message.includes('gpt-6.2-sol'), text)
  }
  stub.toolError = 'Model gpt-6.1-terra is not advertised by provider codex. Advertised models: gpt-6-luna.'
  await assert.rejects(launch('b'), (error) => error instanceof T3Error && error.kind === 'uncertain' && error.reason === undefined)
  assert.equal(stub.fake.accepted.launch, 0)
})

test('A send to an archived thread is a definite refusal: T3 refuses it before dispatch', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const { threadId } = await client.launch({ title: 'one', projectId: 'p', model: 'claudeAgent/m', message: 'm', clientRequestId: 'a' })
  stub.archived.add(threadId)
  await assert.rejects(client.send({ threadId, message: 'x', clientRequestId: 'b' }), definite())
  assert.equal(stub.fake.accepted.send, 0)
  // Only T3's exact text: one that goes on after it is a failure devchat does not know.
  stub.archived.clear()
  stub.toolError = `Thread ${threadId} is archived and cannot receive messages. It was unarchived and failed later.`
  await assert.rejects(client.send({ threadId, message: 'x', clientRequestId: 'c' }), (error) => error instanceof T3Error && error.kind === 'uncertain')
})

/**
 * T3's words, as of 0.1.14-nightly.20261202, for a linked machine that did not answer: `PeerLinks.resolve`
 * with `transportFailure.unreachable`, `transportFailure.sessionNotStarted`, and `transportFailure.gateway`
 * for a gateway timeout (504, Cloudflare's 524).
 */
const gatewayText = (status: number) => `The linked environment's address answered HTTP ${status} instead of T3 Code. That is usually a tunnel or proxy in front of it reporting that T3 Code there is down, restarting, or took too long. The call may still have run there.`
const unansweredText = [
  'laptop did not answer at https://laptop.example.ts.net. It may be offline or asleep, or its address may have changed, and the call did not run there. Retrying right away rarely helps: go on with other work and try again later, or tell the user it is unreachable.',
  'The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. The call did not run there. Retry once in a moment; if it fails again, tell the user instead of retrying.',
  gatewayText(504),
  gatewayText(524),
]

test('A linked machine that did not answer, or a gateway timeout for it, in T3\'s words, plain or with its code, is a timeout there; a lost reply or another gateway status is not', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const timeout = (error: unknown) => error instanceof T3Error && error.kind === 'uncertain' && error.reason === 'timeout' && error.state === undefined
  for (const [n, message] of unansweredText.entries()) {
    stub.toolError = message
    await assert.rejects(client.send({ threadId: 't-1', message: 'x', clientRequestId: `a${n}`, environmentId: 'env-laptop' }), timeout)
    stub.toolError = JSON.stringify({ code: 'orchestration_error', message })
    await assert.rejects(client.read({ threadId: 't-1', limit: 1, environmentId: 'env-laptop' }), timeout)
  }
  // A lost reply, and a gateway that answered for a machine without a timeout, are not.
  for (const [n, message] of ['The connection to the linked environment dropped before its reply arrived. The call may still have run there.', gatewayText(502)].entries()) {
    stub.toolError = message
    await assert.rejects(client.send({ threadId: 't-1', message: 'x', clientRequestId: `b${n}`, environmentId: 'env-laptop' }), (error) => error instanceof T3Error && error.kind === 'uncertain' && error.reason === undefined)
  }
})

test('An mcp-session-id sent twice, with a space or a character past ASCII, or over 1024 characters is refused, and no call goes out under it', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  for (const ids of [['session-a', 'session-b'], ['session a'], ['session-\u00e9'], ['s'.repeat(1025)]]) {
    stub.sessionIds = ids
    const calls = stub.log.length
    await assert.rejects(client.read({ threadId: 'thread-1', limit: 1 }), (error) => error instanceof T3Error && error.message === 'T3 sent an MCP session ID devchat does not accept', ids.join(' | ').slice(0, 40))
    assert.deepEqual(stub.log.slice(calls).map(({ method }) => method), ['initialize'], 'nothing after the initialize')
  }
  // A well-formed one is used.
  stub.sessionIds = ['S-1024'.padEnd(1024, '~')]
  await assert.rejects(client.read({ threadId: 'thread-1', limit: 1 }), (error) => error instanceof T3Error && error.message === 'T3 refused the call: the thread does not exist')
})

test('A JSON-RPC answer is only a message with no method and exactly one of result and error, with integer id and code', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const { threadId } = await client.launch({ title: 'one', projectId: 'p', model: 'claudeAgent/m', message: 'm', clientRequestId: 'a' })
  const uncertainError = (error: unknown) => error instanceof T3Error && error.kind === 'uncertain'
  // T3's own request on the stream, with the call's id: skipped, and the answer after it is read.
  stub.answer = 'sse'
  stub.serverRequestFirst = true
  assert.equal((await client.read({ threadId, limit: 1 })).messages.length, 1)
  stub.serverRequestFirst = false
  stub.answer = 'json'
  // Both a result and an error, neither, or a fractional id or code: no answer devchat reads.
  for (const [name, raw] of [
    ['result and error', (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result, error: { code: -32601, message: 'no' } })],
    ['neither', (id: unknown) => ({ jsonrpc: '2.0', id })],
    ['a request', (id: unknown) => ({ jsonrpc: '2.0', id, method: 'ping', error: { code: -32601 } })],
    ['a fractional code', (id: unknown) => ({ jsonrpc: '2.0', id, error: { code: -32601.5 } })],
  ] as const) {
    stub.rawAnswer = raw
    await assert.rejects(client.read({ threadId, limit: 1 }), uncertainError, name)
  }
})

test('An expired token or one for another origin or level is never sent; the reminder is due from 3 days before expiry', async (t) => {
  const clock = { now: new Date('2026-12-02T12:00:00Z') }
  const { stub, client, tokenFile, saved } = await startClient(t, { now: () => clock.now })
  await client.connect('AUTO-FIRST0000001')
  assert.equal(await client.reminder(), null)
  clock.now = new Date('2026-12-29T11:59:59Z')
  assert.equal(await client.reminder(), null)
  clock.now = new Date('2026-12-29T12:00:00Z')
  assert.equal(await client.reminder(), 'reconnect@2027-01-01T12:00:00.000Z')
  clock.now = new Date('2027-01-01T12:00:00Z')
  const before = stub.log.length
  assert.deepEqual(await client.status(), { state: 'not-connected', expiresAt: '2027-01-01T12:00:00.000Z' })
  await assert.rejects(client.send({ threadId: 't', message: 'x', clientRequestId: 'c' }), definite('not-connected'))
  clock.now = new Date('2026-12-02T12:00:00Z')
  const logged = t.mock.method(console, 'error', () => {})
  // A token saved for another T3 port is not this connection's: logged once, however often it is read.
  await writeFile(tokenFile, JSON.stringify({ ...await saved(), origin: 'http://127.0.0.1:1' }), { mode: 0o600 })
  assert.deepEqual(await client.status(), { state: 'not-connected' })
  assert.deepEqual(await client.status(), { state: 'not-connected' })
  const other = createT3Mcp({ origin: stub.origin, access: 'full-access', tokenFile, version: '0', now: () => clock.now })
  await writeFile(tokenFile, JSON.stringify({ ...await saved(), origin: stub.origin }), { mode: 0o600 })
  assert.deepEqual(await other.status(), { state: 'not-connected' })
  assert.equal(stub.log.length, before, 'none of these reached T3')
  const line = `devchat: t3: ${tokenFile} was approved for another T3 origin or access level; connect again to replace it`
  assert.deepEqual(logged.mock.calls.map(({ arguments: [text] }) => String(text)), [line, line], 'once per client, naming no token')
})

test('The token file must be a regular file of mode 600: a link or a wider mode reads as not connected, with one fixed log line', async (t) => {
  const { stub, client, tokenFile, dir } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const logged = t.mock.method(console, 'error', () => {})
  await chmod(tokenFile, 0o644)
  assert.deepEqual(await client.status(), { state: 'not-connected' })
  assert.deepEqual(await client.status(), { state: 'not-connected' })
  await chmod(tokenFile, 0o600)
  await rm(join(dir, 'real.json'), { force: true })
  await writeFile(join(dir, 'real.json'), await readFile(tokenFile), { mode: 0o600 })
  await rm(tokenFile)
  await symlink(join(dir, 'real.json'), tokenFile)
  assert.deepEqual(await client.status(), { state: 'not-connected' })
  const lines = logged.mock.calls.map(({ arguments: [line] }) => String(line))
  assert.deepEqual(lines, [`devchat: t3: ${tokenFile} must be a regular file of mode 600, not a link: fix or remove it; connect again to replace it`])
  assert.equal(stub.log.filter(({ path }) => path === '/mcp').length, 0)
})

test('The client refuses an origin that is not 127.0.0.1 and a port, before any request', () => {
  for (const origin of ['http://example.com:37915', 'http://localhost:37915', 'https://127.0.0.1:37915', 'http://127.0.0.1', 'http://127.0.0.2:37915', 'http://user@127.0.0.1:1']) {
    assert.throws(() => createT3Mcp({ origin, access: 'auto', tokenFile: '/nonexistent/t3.json', version: '0' }), Error, origin)
  }
})

test('A wrong state, redirect_uri, iss, an error in redirectTo, or a redirect answer is refused, and no token is saved', async (t) => {
  const { stub, client, tokenFile } = await startClient(t)
  const at = (base: string, params: Record<string, string>) => `${base}?${new URLSearchParams(params)}`
  const cases: [string, (input: { state: string; code: string; redirect: string }) => [number, unknown, Record<string, string>?]][] = [
    ['another state', ({ redirect }) => [200, { redirectTo: at(redirect, { code: 'c1', state: 'f'.repeat(32) }) }]],
    ['no state', ({ redirect }) => [200, { redirectTo: at(redirect, { code: 'c1' }) }]],
    ['two states', ({ redirect, state }) => [200, { redirectTo: `${at(redirect, { code: 'c1', state })}&state=${state}` }]],
    ['two codes', ({ redirect, state }) => [200, { redirectTo: `${at(redirect, { code: 'c1', state })}&code=c2` }]],
    ['another redirect path', ({ state }) => [200, { redirectTo: at('http://127.0.0.1:9/elsewhere', { code: 'c1', state }) }]],
    ['another redirect host', ({ state }) => [200, { redirectTo: at('http://example.com:9/devchat-callback', { code: 'c1', state }) }]],
    ['another redirect port', ({ state }) => [200, { redirectTo: at('http://127.0.0.1:10/devchat-callback', { code: 'c1', state }) }]],
    ['user information', ({ state }) => [200, { redirectTo: at('http://user@127.0.0.1:9/devchat-callback', { code: 'c1', state }) }]],
    ['another iss', ({ redirect, state }) => [200, { redirectTo: at(redirect, { code: 'c1', state, iss: 'http://127.0.0.1:1' }) }]],
    ['no URL', () => [200, { redirectTo: 'not a url' }]],
    ['a redirect answer', ({ redirect, state }) => [302, { redirectTo: at(redirect, { code: 'c1', state }) }, { location: `${stub.origin}/trap` }]],
  ]
  for (const [name, decide] of cases) {
    stub.decision = decide
    await assert.rejects(client.connect('AUTO-FIRST0000001'), (error) => error instanceof T3ConnectError && error.reason === 't3', name)
  }
  stub.decision = ({ redirect, state }) => [200, { redirectTo: at(redirect, { error: 'access_denied', state }) }]
  await assert.rejects(client.connect('AUTO-FIRST0000001'), (error) => error instanceof T3ConnectError && error.reason === 'code')
  assert.equal(stub.log.filter(({ path }) => path === '/oauth/mcp/token' || path === '/trap').length, 0, 'no token exchange, and the redirect was not followed')
  await assert.rejects(stat(tokenFile), { code: 'ENOENT' })
  // The redirect_uri the app registers and checks is its own, which nothing serves.
  assert.equal(redirectUri, 'http://127.0.0.1:9/devchat-callback')
})

test('T3 on port 80 writes iss without the port: the client compares origins in canonical form, and still refuses another iss', async (t) => {
  const stub = await startStub(t)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-80-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // T3 on port 80, which a test can't bind: each request goes to the stub's port instead.
  const client = createT3Mcp({ origin: 'http://127.0.0.1:80', access: 'auto', tokenFile: join(dir, 't3.json'), version: '0', post: postTo(stub), now: () => new Date('2026-12-02T12:00:00Z') })
  stub.issuer = 'http://127.0.0.1'
  assert.deepEqual(await client.connect('AUTO-FIRST0000001'), { expiresAt: '2027-01-01T12:00:00.000Z' })
  assert.deepEqual(await client.status(), { state: 'connected', expiresAt: '2027-01-01T12:00:00.000Z' })
  // Another iss is still refused, whatever its form.
  for (const issuer of ['http://127.0.0.1:81', 'http://localhost']) {
    stub.issuer = issuer
    await assert.rejects(client.connect('AUTO-SECOND000002'), (error) => error instanceof T3ConnectError && error.reason === 't3', issuer)
  }
})

test('A session that fails to start, as a re-approval replaced its token, leaves the newer session in place', async (t) => {
  const stub = await startStub(t)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let release = () => {}
  let gate: Promise<void> | null = null
  const client = createT3Mcp({ origin: stub.origin, access: 'auto', tokenFile: join(dir, 't3.json'), version: '0', now: () => new Date('2026-12-02T12:00:00Z'),
    post: postTo(stub, async (body) => {
      if (gate && body.includes('"method":"initialize"')) {
        const held = gate
        gate = null
        await held
      }
    }) })
  await client.connect('AUTO-FIRST0000001')
  // A status check with the first token starts a session; its initialize waits.
  gate = new Promise((resolve) => { release = resolve })
  const first = client.status()
  // Meanwhile the user approves again, and a check with the new token starts its own session.
  stub.revoke('token-1-secret')
  await client.connect('AUTO-SECOND000002')
  assert.equal((await client.status()).state, 'connected')
  // The first token's initialize now meets a 401.
  release()
  assert.equal((await first).state, 'not-connected')
  // The newer session stays: the next call starts none.
  assert.equal((await client.status()).state, 'connected')
  assert.deepEqual({ initializes: stub.log.filter(({ method }) => method === 'initialize').length, crossed: stub.crossed }, { initializes: 2, crossed: 0 })
})

test('A session belongs to the token that started it: once the token file holds another, the client starts a new session', async (t) => {
  const { stub, client, tokenFile } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  assert.equal((await client.status()).state, 'connected')
  // Another approval writes a new token where this client's session can't see it, as a re-approval
  // that lands between a call's token read and its session does.
  const other = createT3Mcp({ origin: stub.origin, access: 'auto', tokenFile, version: '0', now: () => new Date('2026-12-02T12:00:00Z') })
  await other.connect('AUTO-SECOND000002')
  assert.equal((await client.status()).state, 'connected')
  assert.equal(stub.crossed, 0, 'no request went under a session another token started')
})

test('redirectTo is checked as this request\'s answer before its error or code: a bare fragment, or an error with another state, is not T3 refusing the code', async (t) => {
  const { stub, client } = await startClient(t)
  const at = (base: string, params: Record<string, string>) => `${base}?${new URLSearchParams(params)}`
  stub.decision = ({ redirect, state }) => [200, { redirectTo: `${at(redirect, { code: 'c1', state })}#` }]
  await assert.rejects(client.connect('AUTO-FIRST0000001'), (error) => error instanceof T3ConnectError && error.reason === 't3')
  stub.decision = ({ redirect }) => [200, { redirectTo: at(redirect, { error: 'access_denied', state: 'f'.repeat(32) }) }]
  await assert.rejects(client.connect('AUTO-FIRST0000001'), (error) => error instanceof T3ConnectError && error.reason === 't3', 'an error for another request is not about this code')
  stub.decision = ({ redirect, state }) => [200, { redirectTo: at(redirect, { error: 'access_denied', state, iss: 'http://127.0.0.1:1' }) }]
  await assert.rejects(client.connect('AUTO-FIRST0000001'), (error) => error instanceof T3ConnectError && error.reason === 't3', 'nor one from another issuer')
  assert.equal(stub.log.filter(({ path }) => path === '/oauth/mcp/token').length, 0, 'no token exchange')
})

test('A code for another level fails and leaves the old token in place; a new code of the level replaces it', async (t) => {
  const { stub, client, saved } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  const first = await saved()
  await assert.rejects(client.connect('FULL-OTHERLEVEL01'), (error) => error instanceof T3ConnectError && error.reason === 'code')
  assert.deepEqual(await saved(), first)
  assert.deepEqual(await client.status(), { state: 'connected', expiresAt: first.expiresAt })
  await client.connect('AUTO-SECOND000002')
  assert.equal((await saved()).token, 'token-2-secret')
  assert.ok(stub.tokens.has('token-2-secret'))
})

test('No error, log, or answer holds the token or the code, also when T3 quotes them back', async (t) => {
  const { stub, client, dir } = await startClient(t)
  const logs: string[] = []
  for (const stream of ['error', 'log', 'warn'] as const) t.mock.method(console, stream, (...args: unknown[]) => void logs.push(args.map(String).join(' ')))
  const messages: string[] = []
  const attempt = async (code: string) => client.connect(code).then(() => 'connected', (error: unknown) => {
    messages.push(error instanceof Error ? `${error.name} ${error.message} ${String(error.stack)}` : String(error))
    return 'refused'
  })
  // T3 refuses, quoting the code back.
  assert.equal(await attempt('AUTO-NOTMINTED999'), 'refused')
  // A redirectTo that is not a URL and quotes the code; then one that is not JSON.
  stub.decision = ({ code }) => [200, { redirectTo: `::${code}::` }]
  assert.equal(await attempt('AUTO-FIRST0000001'), 'refused')
  stub.decision = ({ code }) => [200, `{"redirectTo": "${code}`]
  assert.equal(await attempt('AUTO-SECOND000002'), 'refused')
  // A token answer that is not JSON, then one with a token in a shape devchat refuses.
  stub.decision = undefined
  stub.tokenBody = '{"access_token": "TOKEN", oops'
  assert.equal(await attempt('AUTO-THIRD0000003'), 'refused')
  stub.tokenBody = '{"access_token": "TOKEN\\r\\nx", "token_type": "Bearer", "expires_in": 60}'
  assert.equal(await attempt('AUTO-FOURTH000004'), 'refused')
  // A tool error that quotes a token and a code back: only fixed text leaves the client.
  stub.tokenBody = undefined
  assert.equal(await attempt('AUTO-FIFTH0000005'), 'connected')
  stub.toolError = 'Refused for token-5-secret, approved with AUTO-FIFTH0000005.'
  await client.send({ threadId: 'thread-1', message: 'x', clientRequestId: 'x' }).catch((error: unknown) => {
    messages.push(error instanceof Error ? `${error.name} ${error.message} ${String(error.stack)}` : String(error))
  })
  // The app's own log of an unreadable token file, and its MCP errors.
  await writeFile(join(dir, 't3.json'), '{"token": "token-3-secret"', { mode: 0o600 })
  await client.status()
  const secret = /AUTO-[A-Z0-9]{12}|token-\d+-secret|authcode-/
  assert.ok(stub.sent.some((body) => body.includes('AUTO-NOTMINTED999')) && stub.sent.some((body) => /token-\d+-secret/.test(body)), 'the stub did quote a code and a token back')
  for (const text of [...logs, ...messages]) assert.doesNotMatch(text, secret)
  assert.ok(logs.length > 0)
  assert.equal(messages.length, 6)
})

test('Every request goes straight to T3, even with an environment proxy that Node would use', { timeout: 20_000 }, async (t) => {
  const stub = await startStub(t)
  const proxied: string[] = []
  // The proxy answers every request, tunnel or not, with a 502: a fetch whose tunnel is dropped
  // instead retries without end on Node 24, so the child would never exit.
  const proxy = createNetServer((socket) => socket.once('data', (data) => {
    proxied.push(data.toString('latin1').split('\r\n', 1)[0] ?? '')
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
  }))
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-proxy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // The control request goes to an address of its own, the proxy's (fetch refuses ports such as 9):
  // Node 24 tunnels it with CONNECT, whose line names only the host and port, so the proxy's log
  // must tell it from T3 by those.
  const control = proxyUrl
  const child = spawn(process.execPath, ['--input-type=module', '-e', proxyChild, new URL('../src/server/t3-mcp.ts', import.meta.url).href, stub.origin, join(dir, 't3.json'), control], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, NO_PROXY: '', no_proxy: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
  const [code] = await once(child, 'close') as [number]
  assert.equal(code, 0, output)
  // Only the child's own control request, over Node's global fetch, went through the proxy.
  assert.deepEqual(proxied.filter((line) => line.includes(new URL(stub.origin).host)), [], 'a request to T3 went through the proxy')
  if (honorsEnvProxy) assert.deepEqual(proxied.map((line) => line.includes(new URL(control).host)), [true], `the environment proxy was in force: ${proxied.join('; ')}`)
  assert.deepEqual(JSON.parse(output).outcome, { connected: true, state: 'connected' })
  assert.deepEqual(stub.log.map(({ path, method }) => method ?? path), ['/oauth/mcp/register', '/oauth/mcp/decision', '/oauth/mcp/token', 'initialize', 'notifications/initialized', 'ping'])
})

/** Whether this Node routes `fetch` and its global agent through `HTTP_PROXY` under `NODE_USE_ENV_PROXY`: from 22.21 and 24.5. */
const honorsEnvProxy = (() => {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21)
})()

/** The child of the test above: connect and a status check against the stub, then a control request over the global fetch. */
const proxyChild = `
const { createT3Mcp } = await import(process.argv[1])
const [origin, tokenFile, control] = process.argv.slice(2)
const client = createT3Mcp({ origin, access: 'auto', tokenFile, version: '0', timeout: 5000 })
const connected = await client.connect('AUTO-FIRST0000001').then(() => true, (error) => error.message)
const { state } = await client.status().catch((error) => ({ state: error.message }))
const controlled = await fetch(control + '/control', { method: 'POST', signal: AbortSignal.timeout(5000) }).then((response) => response.status, (error) => error.name)
console.log(JSON.stringify({ outcome: { connected, state }, control: controlled }))
`

test('An event stream may end its lines with CR alone, or split a CRLF across writes', async (t) => {
  const { stub, client } = await startClient(t)
  await client.connect('AUTO-FIRST0000001')
  stub.answer = 'sse'
  for (const lineEnd of ['cr', 'crlf-split'] as const) {
    stub.lineEnd = lineEnd
    assert.deepEqual(await client.status(), { state: 'connected', expiresAt: '2027-01-01T12:00:00.000Z' }, lineEnd)
  }
})

test('Event streams: the media type in any case and exactly, a CRLF with an empty chunk in it, and only message events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-sse-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const origin = 'http://127.0.0.1:1'
  const tokenFile = join(dir, 't3.json')
  await writeFile(tokenFile, JSON.stringify({ origin, access: 'auto', token: 'token-1', expiresAt: '2027-01-01T12:00:00.000Z' }), { mode: 0o600 })
  // T3 as a script: initialize and its notification answer plainly; each ping answers as `ping` says.
  let ping: (id: number) => { type: string; chunks: string[] } = () => ({ type: 'application/json', chunks: [] })
  const post: NonNullable<Parameters<typeof createT3Mcp>[0]['post']> = async (_url, _headers, body) => {
    const { id, method } = JSON.parse(body) as { id?: number; method: string }
    const answer = method === 'ping' ? ping(id ?? 0)
      : method === 'initialize' ? { type: 'application/json', chunks: [JSON.stringify({ jsonrpc: '2.0', id, result: {} })] }
      : { type: 'application/json', chunks: [] }
    const encoder = new TextEncoder()
    const headers = (name: string) => (name === 'content-type' ? [answer.type] : name === 'mcp-session-id' ? ['session-1'] : [])
    const reply = {
      status: method === 'notifications/initialized' ? 202 : 200, headers, header: (name: string) => headers(name)[0],
      body: (async function* () { for (const chunk of answer.chunks) yield encoder.encode(chunk) })(), close: () => {},
    }
    return reply
  }
  const client = createT3Mcp({ origin, access: 'auto', tokenFile, version: '0', post, now: () => new Date('2026-12-02T12:00:00Z') })
  const answer = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, result: {} })
  const cases: [string, typeof ping][] = [
    ['a plain stream, as a control', (id) => ({ type: 'text/event-stream', chunks: [`data: ${answer(id)}\n\n`] })],
    ['the media type in another case, with a parameter', (id) => ({ type: 'Text/Event-Stream; charset=UTF-8', chunks: [`data: ${answer(id)}\n\n`] })],
    ['another media type that starts the same, holding JSON', (id) => ({ type: 'text/event-streamx', chunks: [answer(id)] })],
    // Two data lines, CRLF between them, with an empty chunk after the CR.
    ['a CRLF split by an empty chunk', (id) => ({ type: 'text/event-stream', chunks: [`data: {"jsonrpc":"2.0",\r`, '', `\ndata: "id":${id},"result":{}}\r\n\r\n`] })],
    // A refusal for the same id under another event type comes first: skipped.
    ['another event type first', (id) => ({ type: 'text/event-stream', chunks: [`event: other\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } })}\n\nevent: message\ndata: ${answer(id)}\n\n`] })],
  ]
  const states: Record<string, string> = {}
  for (const [name, script] of cases) {
    ping = script
    states[name] = (await client.status()).state
  }
  assert.deepEqual(states, Object.fromEntries(cases.map(([name]) => [name, 'connected'])))
})

test('A deadline that passes while T3 streams no result is a timeout, as one that passes before its headers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-stall-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const origin = 'http://127.0.0.1:1'
  const tokenFile = join(dir, 't3.json')
  await writeFile(tokenFile, JSON.stringify({ origin, access: 'auto', token: 'token-1', expiresAt: '2027-01-01T12:00:00.000Z' }), { mode: 0o600 })
  // initialize answers; a tool call opens a stream, sends a keepalive comment, and then nothing until the deadline.
  const post: NonNullable<Parameters<typeof createT3Mcp>[0]['post']> = async (_url, _headers, body, signal) => {
    const { id, method } = JSON.parse(body) as { id?: number; method: string }
    const stalls = method === 'tools/call'
    const headers = (name: string) => (name === 'content-type' ? [stalls ? 'text/event-stream' : 'application/json'] : name === 'mcp-session-id' ? ['session-1'] : [])
    const encoder = new TextEncoder()
    return {
      status: method === 'notifications/initialized' ? 202 : 200, headers, header: (name: string) => headers(name)[0], close: () => {},
      body: (async function* () {
        if (!stalls) return void (yield encoder.encode(JSON.stringify({ jsonrpc: '2.0', id, result: {} })))
        yield encoder.encode(': keepalive\n\n')
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      })(),
    }
  }
  const client = createT3Mcp({ origin, access: 'auto', tokenFile, version: '0', post, timeout: 100, now: () => new Date('2026-12-02T12:00:00Z') })
  await assert.rejects(client.read({ threadId: 'thread-1', limit: 1 }), (error: unknown) => error instanceof T3Error && error.kind === 'uncertain' && error.reason === 'timeout')
})

test('An answer over the cap is refused, counted in bytes: an MCP answer over 4 MiB, as JSON or a stream, and an OAuth answer over 64 KiB', async (t) => {
  const { stub, client, tokenFile } = await startClient(t)
  stub.oauthPad = 65 * 1024
  await assert.rejects(client.connect('AUTO-FIRST0000001'), (error) => error instanceof T3ConnectError && error.reason === 't3')
  await assert.rejects(stat(tokenFile), { code: 'ENOENT' })
  stub.oauthPad = 0
  await client.connect('AUTO-SECOND000002')
  for (const answer of ['json', 'sse'] as const) {
    stub.answer = answer
    // 2 Mi two-byte characters: 4 MiB of bytes, under 4 Mi characters.
    stub.mcpPad = 4 * 1024 * 1024
    await assert.rejects(client.read({ threadId: 'thread-1', limit: 1 }), (error) => error instanceof T3Error && error.kind === 'uncertain', answer)
    assert.deepEqual(await client.status(), { state: 'connected', expiresAt: '2027-01-01T12:00:00.000Z' }, `${answer}: the next answer reads`)
  }
})

/**
 * Sends each request to the stub over its own connection, as the client's transport does, to the
 * stub's port whatever port the URL names; `before` runs first, with the request's body.
 */
function postTo(stub: { origin: string }, before: (body: string) => Promise<void> = async () => {}): NonNullable<Parameters<typeof createT3Mcp>[0]['post']> {
  const port = new URL(stub.origin).port
  return async (url, headers, body, signal) => {
    await before(body)
    return new Promise((resolve, reject) => {
      const target = new URL(url)
      target.port = port
      const sent = request(target, { method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) }, signal }, (response) => {
        // `header` too, the one-value reader an older client calls, so a test can run against it.
        const answer = {
          status: response.statusCode ?? 0, headers: (name: string) => response.headersDistinct[name] ?? [], header: (name: string) => response.headersDistinct[name]?.[0],
          body: response, close: () => response.destroy(),
        }
        resolve(answer)
      })
      sent.on('error', reject)
      sent.end(body)
    })
  }
}

/**
 * The app's T3 side as main builds it, over the stub, with a board in memory, the state writer,
 * `/devchat.json`, and the UI route's connect.
 */
async function startApp(t: TestContext) {
  const stub = await startStub(t)
  const { handle, close } = createMemoryBoard()
  t.after(close)
  // Setup's board marker, which the bridge's cutover waits for.
  await handle.post('sys', { id: 'board', text: 'devchat board marker', labels: { epoch: '1' } })
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-app-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = {
    allowlist: ['example'], machines: {},
    t3: { origin: stub.origin, access: 'auto' as const },
    coordinator: { projectId: 'project-1', model: 'claudeAgent/claude-opus-5-5', summaryTime: '23:59' },
  }
  const writer = createStateWriter({ settings, stateFile: join(dir, 'app-state.json'), openBoard: () => handle })
  const connection = createT3Connection({ settings, stateDir: dir, version: '0.0.0' })
  assert.ok(connection)
  // The bridge as main builds it, on the memory board: same client, same coordinator thread source.
  const coordinatorThreads = new Map<string, string>()
  const bridge = createBridge({
    t3: connection.client,
    stateFile: join(dir, 'bridge-state.json'),
    openBoard: () => handle,
    coordinatorThread: async (date) => {
      const known = coordinatorThreads.get(date)
      if (known) return known
      const { threadId } = await connection.client.launch({ title: `devchat coordinator ${date}`, projectId: 'project-1', model: settings.coordinator.model, message: 'brief', clientRequestId: `devchat-coordinator@${date}` })
      coordinatorThreads.set(date, threadId)
      return threadId
    },
  })
  const loop = createIngestLoop({ pass: () => writer.pass(), push: { run: async () => {} }, t3: bridge, every: 60_000 })
  t.after(() => loop.stop())
  // As main does: the cutover before the app takes a write.
  await bridge.cutover()
  const app = createApp({ version: '0.0.0', openBoard: () => handle, t3: { status: bridge.status, access: 'auto', origin: stub.origin }, ui: {
    settings: { login: 'user@example.com', host: 'devchat.example.test', httpsPort: 8443, allowlist: ['example'] }, guard: () => null, writer,
    t3: { status: bridge.status, access: connection.client.access, connect: connection.client.connect },
  } })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const port = (app.address() as AddressInfo).port
  const call = (path: string, body?: unknown) => new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body)
    const req = request({
      hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: 'devchat.example.test:8443', 'Tailscale-User-Login': 'user@example.com', 'Sec-Fetch-Site': 'same-origin', Origin: 'https://devchat.example.test:8443',
        ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) }),
      },
    }, (res) => {
      let answer = ''
      res.setEncoding('utf8').on('data', (chunk: string) => { answer += chunk }).on('end', () => resolve({ status: res.statusCode, text: answer }))
    })
    req.on('error', reject)
    req.end(text)
  })
  const t3State = async () => (JSON.parse((await call('/devchat.json')).text) as { t3: { state: string } }).t3.state
  const write = async (rid: string, text: string) => assert.ok(!('refused' in await writer.writeUser({ kind: 'msg', rid, text })))
  const fwd = async (rid: string) => (await handle.posted(`app:${rid}`)).labels.fwd
  const delivered = () => [...coordinatorThreads.values()].flatMap((threadId) => stub.fake.messages(threadId))
    .flatMap(({ role, text }) => (role === 'user' ? /^\[devchat delivery\] id=(\S+)$/m.exec(text.split('\n', 1)[0] ?? '')?.[1] ?? [] : []))
  return { stub, handle, loop, bridge, call, t3State, write, fwd, delivered, dir }
}

test('A token revoked while the bridge is idle shows not-connected at the next status check; nothing is marked; after a new approval the waiting message arrives once', async (t) => {
  const app = await startApp(t)
  await app.loop.wake()
  assert.equal(await app.t3State(), 'not-connected')
  const connected = await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })
  assert.deepEqual([connected.status, Object.keys(JSON.parse(connected.text))], [200, ['state', 'expiresAt']])
  assert.doesNotMatch(connected.text, /secret|AUTO-/)
  await app.write(ui(1), 'First message.')
  await app.loop.wake()
  assert.equal(await app.t3State(), 'connected')
  assert.ok(await app.fwd(ui(1)))

  // Revoked in T3 while nothing waits: the next status check, with no send, finds it.
  app.stub.revoke('token-1-secret')
  await app.loop.wake()
  assert.equal(await app.t3State(), 'not-connected')
  const info = JSON.parse((await app.call('/api/ui/t3')).text)
  assert.deepEqual({ state: info.state, access: info.access }, { state: 'not-connected', access: 'auto' })
  await app.write(ui(2), 'Second message, while not connected.')
  await app.loop.wake()
  assert.equal(await app.fwd(ui(2)), undefined, 'nothing is marked')

  const again = await app.call('/api/ui/t3/connect', { code: 'AUTO-SECOND000002' })
  assert.equal(again.status, 200)
  await app.loop.wake()
  await app.loop.wake()
  assert.equal(await app.t3State(), 'connected')
  assert.ok(await app.fwd(ui(2)))
  assert.deepEqual(app.delivered(), [ui(1), ui(2)])
})

for (const failure of ['rpc-internal', 'tool-unknown'] as const) {
  test(`A send T3 performed but answered with ${failure === 'rpc-internal' ? 'a JSON-RPC internal error' : 'a tool error devchat does not know'} stays held; after a re-approval the read finds it, and it arrives once`, async (t) => {
    const app = await startApp(t)
    const logged = t.mock.method(console, 'error', () => {})
    assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
    await app.loop.wake()
    await app.write(ui(1), 'A message.')
    app.stub.afterSend = failure
    await app.loop.wake()
    assert.equal(await app.fwd(ui(1)), undefined)
    // A re-approval starts a new namespace for clientRequestId: a resend now would be a second message.
    assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-SECOND000002' })).status, 200)
    await app.loop.wake()
    await app.loop.wake()
    assert.ok(await app.fwd(ui(1)))
    assert.deepEqual(app.delivered(), [ui(1)])
    assert.equal(app.stub.log.filter(({ tool }) => tool === t3Tools.send).length, 1)
    assert.ok(logged.mock.calls.length > 0)
  })
}

test('A send T3 took before it dropped the session, whose new session then meets a 401, stays held: after a re-approval it arrives once', async (t) => {
  const app = await startApp(t)
  t.mock.method(console, 'error', () => {})
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
  await app.loop.wake()
  await app.write(ui(1), 'Starts the thread.')
  await app.loop.wake()
  await app.write(ui(2), 'Taken, then the session went.')
  app.stub.goneAfterSend = true
  await app.loop.wake()
  assert.equal(await app.fwd(ui(2)), undefined)
  assert.equal(await app.t3State(), 'not-connected')
  // A re-approval starts a new namespace for clientRequestId: a resend now would be a second message.
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-SECOND000002' })).status, 200)
  await app.loop.wake()
  await app.loop.wake()
  assert.ok(await app.fwd(ui(2)))
  assert.deepEqual(app.delivered(), [ui(1), ui(2)])
  assert.equal(app.stub.log.filter(({ tool }) => tool === t3Tools.send).length, 2)
})

test('A read whose page holds a cut brief and the intact envelope finds the send: one cut message does not sink the read', async (t) => {
  const app = await startApp(t)
  t.mock.method(console, 'error', () => {})
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
  await app.loop.wake()
  await app.write(ui(1), 'Starts the thread.')
  await app.loop.wake()
  await app.write(ui(2), 'Its answer is lost.')
  app.stub.fake.failNext({ kind: 'lost' })
  await app.loop.wake()
  assert.equal(await app.fwd(ui(2)), undefined)
  // The coordinator's brief, a message sent into the thread too, comes back cut.
  app.stub.truncate.add('brief')
  await app.loop.wake()
  assert.ok(await app.fwd(ui(2)))
  assert.deepEqual(app.delivered(), [ui(1), ui(2)])
})

test('A reconciliation read that answers an empty page with a numeric earlierPosition reads on from it: before a Send again, the send is found, not made again', async (t) => {
  const app = await startApp(t)
  t.mock.method(console, 'error', () => {})
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
  await app.loop.wake()
  // The first message starts the coordinator's thread; the second's send is taken and its answer lost.
  await app.write(ui(1), 'A message.')
  await app.loop.wake()
  await app.write(ui(2), 'Another message.')
  app.stub.fake.failNext({ kind: 'lost' })
  await app.loop.wake()
  assert.equal(await app.fwd(ui(2)), undefined)
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-SECOND000002' })).status, 200)
  // The user asks to send it again: the bridge reads the thread first, and the read's first page is empty.
  assert.equal(await app.bridge.resend(ui(2), ui(900)), 'resend')
  app.stub.emptyRead = true
  await app.loop.wake()
  await app.loop.wake()
  assert.ok(await app.fwd(ui(2)))
  assert.deepEqual(app.delivered(), [ui(1), ui(2)])
  assert.equal(app.stub.log.filter(({ tool }) => tool === t3Tools.send).length, 2)
})

test('A send to an archived thread reads refused, not uncertain: Stop trying gives it up, and T3 got nothing', async (t) => {
  const app = await startApp(t)
  t.mock.method(console, 'error', () => {})
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
  await app.loop.wake()
  await app.write(ui(1), 'Starts the thread.')
  await app.loop.wake()
  const [launched] = app.stub.fake.launched
  assert.ok(launched)
  app.stub.archived.add(launched.threadId)
  await app.write(ui(2), 'To an archived thread.')
  await app.loop.wake()
  assert.deepEqual(await app.bridge.deliveries([ui(2)]), { [ui(2)]: 'refused' })
  assert.equal(await app.bridge.stop(ui(2), ui(900)), 'stopped')
  assert.deepEqual(await app.bridge.deliveries([ui(2)]), { [ui(2)]: 'given-up' })
  assert.deepEqual(app.delivered(), [ui(1)])
})

test('A status check that fails after a good one reports not-connected, with the token\'s expiry', async (t) => {
  const app = await startApp(t)
  t.mock.method(console, 'error', () => {})
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
  await app.loop.wake()
  const t3 = async () => (JSON.parse((await app.call('/devchat.json')).text) as { t3: { state: string; expiresAt?: string } }).t3
  const { state, expiresAt } = await t3()
  assert.equal(state, 'connected')
  assert.ok(expiresAt)
  app.stub.httpFail = 500
  await app.loop.wake()
  // /devchat.json keeps its shape, never the UI's reason; the UI route says T3 did not answer, so the UI asks for no new code.
  assert.deepEqual(await t3(), { state: 'not-connected', expiresAt, access: 'auto', origin: app.stub.origin })
  assert.deepEqual(JSON.parse((await app.call('/api/ui/t3')).text), { state: 'not-connected', expiresAt, reason: 'unanswered', access: 'auto' })
  // A 401 is T3 refusing the token: no reason, so the UI asks for a new code.
  app.stub.revoke('token-1-secret')
  await app.loop.wake()
  assert.deepEqual(JSON.parse((await app.call('/api/ui/t3')).text), { state: 'not-connected', expiresAt, access: 'auto' })
  // T3 down altogether: the refused connection is not a token problem either.
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-SECOND000002' })).status, 200)
  await app.loop.wake()
  await app.stub.close()
  await app.loop.wake()
  assert.equal((JSON.parse((await app.call('/api/ui/t3')).text) as { reason?: string }).reason, 'unanswered')
})

test('Against the stub, the app calls only initialize, ping, and the three thread tools', async (t) => {
  const app = await startApp(t)
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001' })).status, 200)
  // First enable: the bridge starts at the head, so only messages after this run are forwarded.
  await app.loop.wake()
  await app.write(ui(1), 'A message.')
  await app.loop.wake()
  // A send whose answer is lost, found by the read: the reconciliation path.
  app.stub.fake.failNext({ kind: 'lost' })
  await app.write(ui(2), 'Another message.')
  await app.loop.wake()
  await app.loop.wake()
  app.stub.answer = 'sse'
  await app.write(ui(3), 'A third, over an event stream.')
  await app.loop.wake()
  assert.deepEqual(app.delivered(), [ui(1), ui(2), ui(3)])
  assert.deepEqual(app.stub.tools(), [
    'initialize', 'notifications/initialized', 'ping', `tools/call:${t3Tools.launch}`, `tools/call:${t3Tools.read}`, `tools/call:${t3Tools.send}`,
  ])
})

test('The UI route refuses a malformed code or one for another level without quoting it, and reports T3 off without a connection', async (t) => {
  const app = await startApp(t)
  const malformed = await app.call('/api/ui/t3/connect', { code: 'AUTO FIRST\nsecret' })
  assert.deepEqual([malformed.status, JSON.parse(malformed.text)], [400, { error: 'that is not a T3 approval code', refused: 'code', access: 'auto' }])
  const other = await app.call('/api/ui/t3/connect', { code: 'FULL-OTHERLEVEL01' })
  assert.deepEqual([other.status, JSON.parse(other.text)], [400, { error: 'T3 refused the approval code', refused: 'code', access: 'auto' }])
  assert.ok(!other.text.includes('FULL-OTHERLEVEL01'))
  assert.equal((await app.call('/api/ui/t3/connect', { code: 'AUTO-FIRST0000001', extra: 1 })).status, 400)
  await assert.rejects(stat(join(app.dir, 't3.json')), { code: 'ENOENT' })
})

test('Without t3 there is no T3 connection; with t3, coordinator or not, building it calls nothing', async (t) => {
  const stub = await startStub(t)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-off-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const t3 = { origin: stub.origin, access: 'auto' as const }
  const coordinator = { projectId: 'project-1', model: 'claudeAgent/claude-opus-5-5', summaryTime: '00:00' }
  const posts: string[] = []
  const post = async (url: string): Promise<never> => {
    posts.push(url)
    throw new Error('no request is expected')
  }
  for (const settings of [{ allowlist: [], machines: {} }, { allowlist: [], machines: {}, coordinator }]) {
    assert.equal(createT3Connection({ settings, stateDir: dir, version: '0', post }), null, JSON.stringify(settings))
  }
  // With t3, alone or beside the coordinator: building it calls nothing either; the loop's first run does.
  assert.ok(createT3Connection({ settings: { allowlist: [], machines: {}, t3 }, stateDir: dir, version: '0', post }))
  assert.ok(createT3Connection({ settings: { allowlist: [], machines: {}, t3, coordinator }, stateDir: dir, version: '0', post }))
  assert.deepEqual({ posts, stub: stub.log }, { posts: [], stub: [] })
  // Without a connection, /devchat.json says off and the route answers T3 is off.
  const { handle, close } = createMemoryBoard()
  t.after(close)
  const app = createApp({ version: '0', openBoard: () => handle })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const info = await (await globalThis.fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/devchat.json`)).json() as { t3: unknown }
  assert.deepEqual(info.t3, { state: 'off' })
})

test('With t3 and no coordinator, /devchat.json says connected, the user\'s answer goes to its root\'s own thread in the root\'s env, a message root goes nowhere, and the root gets its title from T3', async (t) => {
  const stub = await startStub(t)
  const { handle, close } = createMemoryBoard()
  t.after(close)
  await handle.post('sys', { id: 'board', text: 'devchat board marker', labels: { epoch: '1' } })
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-hub-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = { allowlist: ['example'], machines: { laptop: 'env-laptop' }, t3: { origin: stub.origin, access: 'auto' as const } }
  const writer = createStateWriter({ settings, stateFile: join(dir, 'app-state.json'), openBoard: () => handle })
  const connection = createT3Connection({ settings, stateDir: dir, version: '0.0.0', openBoard: () => handle })
  assert.ok(connection)
  const loop = createIngestLoop({ pass: () => writer.pass(), push: { run: async () => {} }, t3: connection, every: 60_000 })
  t.after(() => loop.stop())
  await connection.bridge.cutover()
  const app = createApp({ version: '0.0.0', openBoard: () => handle, t3: { status: connection.bridge.status, access: connection.access, origin: connection.origin } })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const t3 = async () => (await (await globalThis.fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/devchat.json`)).json() as { t3: unknown }).t3

  await connection.client.connect('AUTO-FIRST0000001')
  // The work item's thread runs on the laptop, under Codex, though the client said Claude Code; the host links to the laptop.
  stub.fake.addThread({ threadId: 't3-thread-1', title: 'Ship the draft PR', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  // The app runs on the wall clock, so the link expires a month after it, not on a fixed date.
  stub.fake.setLinks([{ environmentId: 'env-laptop', label: 'laptop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }])
  // First enable: the bridge starts after every post on the board.
  await loop.wake()
  // The user's message root, and the user's answer to an agent's question in a work item with a thread.
  assert.ok(!('refused' in await writer.writeUser({ kind: 'msg', rid: ui(1), text: 'A message.' })))
  const agent = { v: 1, by: 'laptop-claude' } as const
  const submitted = await writer.post({
    machine: 'laptop',
    intent: { ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the draft.', repo: 'example/project', thread: 't3-thread-1' },
  })
  assert.ok('applied' in submitted)
  await handle.post('inbox', {
    id: 'ask-1', text: JSON.stringify({ ...agent, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Ship it now?' }),
  })
  await writer.pass()
  assert.ok(!('refused' in await writer.writeUser({ kind: 'answer', rid: ui(2), root: 'work-1', re: 'ask-1', text: 'Yes.' })))
  for (let run = 0; run < 3; run += 1) await loop.wake()

  // /devchat.json names the level and origin for t3-connect, and nothing secret: no token or session.
  const reported = await t3() as Record<string, unknown>
  assert.deepEqual(Object.keys(reported).sort(), ['access', 'expiresAt', 'origin', 'state'])
  assert.deepEqual([reported.state, reported.access, reported.origin], ['connected', 'auto', stub.origin])
  assert.ok(!JSON.stringify(reported).includes('secret'), 'the stub\'s tokens end in -secret')
  // One links read, one send of the answer, and one read for the title, each on the laptop; no launch.
  assert.deepEqual({ ...stub.fake.calls, status: 0 }, { launch: 0, send: 1, read: 1, status: 0, links: 1, projects: 0 })
  assert.deepEqual(stub.fake.targets, [
    { call: 'send', threadId: 't3-thread-1', environmentId: 'env-laptop' },
    { call: 'read', threadId: 't3-thread-1', environmentId: 'env-laptop' },
  ])
  assert.equal(stub.fake.messages('t3-thread-1')[0]?.text.split('\n')[0], `[devchat delivery] id=${ui(2)}`)
  const root = await handle.posted('app:work-1')
  assert.deepEqual([root.labels.title, root.labels.harness, root.labels.machine, root.labels.env], ['Ship the draft PR', 'codex', 'laptop', 'env-laptop'])
  assert.equal((await handle.posted(`app:${ui(2)}`)).labels.fwd, 't3-thread-1')
  // The message root has no thread to go to: no record, no fwd, no state, and Send again and Stop trying are refused.
  assert.deepEqual((await handle.channel('out').messages()).messages.map(({ labels }) => labels.rid), [ui(2)])
  assert.equal((await handle.posted(`app:${ui(1)}`)).labels.fwd, undefined)
  assert.equal(await connection.bridge.resend(ui(1), ui(3)), 'refused')
  assert.equal(await connection.bridge.stop(ui(1), ui(4)), 'refused')
  assert.deepEqual(await connection.bridge.deliveries([ui(1), ui(2)]), {})
  assert.deepEqual(await connection.bridge.resends(), {})
  await assert.rejects(stat(join(dir, 'coordinator-state.json')), { code: 'ENOENT' })
})
