import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { createApp } from '../src/server/app.ts'
import { guardReason } from '../src/server/guard.ts'
import { createT3Connection } from '../src/server/t3-connection.ts'
import { createStateWriter } from '../src/server/writer.ts'
import { createMemoryBoard } from '../src/testing/index.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const host = 'devchat.example.test'
const login = 'user@example.com'

type Pairing = { id: string; credential: string; label: string; kind: 'bootstrap' | 'code'; access?: string }
type Step = 'exchange' | 'mint' | 'decision' | 'redirect'

/**
 * T3 Code as `t3-connect` meets it, on 127.0.0.1: the `t3 auth` commands (the fake `t3` on PATH
 * forwards its argv here), the bootstrap token exchange, the pairing-token mint, and the OAuth
 * endpoints the app's connect route uses. Every credential it issues holds `SECRET`, so a test can
 * look for any of them in what the command printed or passed as arguments.
 */
async function startT3(t: TestContext) {
  const pairings = new Map<string, Pairing>()
  /** Each session's `client`, as `t3 auth session list` gives it: T3 may give none, or one without a label. */
  const sessions = new Map<string, { label?: string | null } | null>()
  const accessTokens = new Map<string, string>()
  const grants = new Map<string, string>()
  const fake = {
    origin: '',
    /** Each `t3` run's argv, as the command passed it. */
    argv: [] as string[][],
    /** Each HTTP path T3 was asked for. */
    paths: [] as string[],
    /** Each HTTP path and `t3` command, in the order they came. */
    events: [] as string[],
    /** The step that fails next: T3 refuses the exchange or the mint, answers the exchange with a redirect, or refuses the app's decision. */
    fail: null as Step | null,
    /** Sessions T3 holds that are not this run's, as the app's own `devchat` one. */
    sessions,
    /** `t3` commands, such as `auth session list`, that fail once, the next time they run. */
    failOnce: new Set<string>(),
    pairings,
    issued: [] as string[],
  }
  let n = 0
  const issue = (kind: string) => {
    const secret = `${kind}-SECRET-${++n}`
    fake.issued.push(secret)
    return secret
  }
  const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  const body = async (incoming: IncomingMessage) => {
    let text = ''
    for await (const chunk of incoming as AsyncIterable<Buffer>) text += chunk.toString('utf8')
    return text
  }

  /** `t3 <argv>`: what it prints and its exit status. */
  function cli(argv: string[]): { status: number; stdout: string } {
    fake.argv.push(argv)
    const args = argv.filter((arg, at) => arg !== '--log-level' && argv[at - 1] !== '--log-level')
    const flag = (name: string) => args[args.indexOf(name) + 1]
    const command = args.filter((arg) => !arg.startsWith('--')).slice(0, 3).join(' ')
    fake.events.push(`t3 ${command || args[0]}`)
    if (fake.failOnce.delete(command)) return { status: 1, stdout: '' }
    if (args[0] === '--version') return { status: 0, stdout: '0.1.14\n' }
    if (command.startsWith('auth pairing create')) {
      const pairing: Pairing = { id: `pair-${++n}`, credential: issue('BOOT'), label: flag('--label') ?? '', kind: 'bootstrap' }
      pairings.set(pairing.id, pairing)
      return { status: 0, stdout: `${JSON.stringify({ id: pairing.id, credential: pairing.credential, label: pairing.label, scopes: [], expiresAt: '2026-12-02T12:05:00.000Z' }, null, 2)}\n` }
    }
    // As T3 may: the list leaves out approval codes, the ones /api/auth/pairing-token made.
    if (command === 'auth pairing list') return { status: 0, stdout: JSON.stringify([...pairings.values()].filter(({ kind }) => kind === 'bootstrap').map(({ id, label }) => ({ id, label }))) }
    if (command === 'auth pairing revoke') return { status: pairings.delete(args[3] ?? '') ? 0 : 1, stdout: '' }
    if (command === 'auth session list') return { status: 0, stdout: JSON.stringify([...sessions].map(([sessionId, client]) => ({ sessionId, method: 'bearer', scopes: [], client }))) }
    if (command === 'auth session revoke') return { status: sessions.delete(args[3] ?? '') ? 0 : 1, stdout: '' }
    return { status: 2, stdout: '' }
  }

  const server = createServer((incoming, response) => void (async () => {
    const path = new URL(incoming.url ?? '/', 'http://t3.invalid').pathname
    fake.paths.push(path)
    if (path !== '/fake/cli') fake.events.push(path)
    const text = await body(incoming)
    if (path === '/fake/cli') return json(response, 200, cli(JSON.parse(text) as string[]))
    if (path === '/.well-known/t3/environment') return json(response, 200, { environmentId: 'env-host', label: 'host' })
    if (path === '/oauth/token') {
      const form = new URLSearchParams(text)
      const pairing = [...pairings.values()].find(({ credential, kind }) => kind === 'bootstrap' && credential === form.get('subject_token'))
      if (fake.fail === 'redirect') return response.writeHead(302, { location: `${fake.origin}/redirected` }).end()
      if (fake.fail === 'exchange' || !pairing) return json(response, 400, { error: 'invalid_grant', echoed: form.get('subject_token') })
      pairings.delete(pairing.id)
      const sessionId = `session-${++n}`
      sessions.set(sessionId, { label: form.get('client_label') ?? '' })
      const token = issue('ACCESS')
      accessTokens.set(token, sessionId)
      return json(response, 200, { access_token: token, token_type: 'Bearer', expires_in: 3600 })
    }
    if (path === '/api/auth/pairing-token') {
      const token = /^Bearer (.+)$/.exec(incoming.headers.authorization ?? '')?.[1] ?? ''
      if (!sessions.has(accessTokens.get(token) ?? '')) return json(response, 401, { error: 'unauthorized' })
      if (fake.fail === 'mint') return json(response, 500, { error: `could not mint for ${token}` })
      const { access, label } = JSON.parse(text) as { access: string; label: string }
      const code: Pairing = { id: `code-${++n}`, credential: issue('AUTO-CODE'), label, kind: 'code', access }
      pairings.set(code.id, code)
      return json(response, 201, { id: code.id, credential: code.credential, label, expiresAt: '2026-12-02T12:05:00.000Z', access })
    }
    if (path === '/oauth/mcp/register') return json(response, 201, { client_id: 'client-1' })
    if (path === '/oauth/mcp/decision') {
      const { authorization, decision } = JSON.parse(text) as { authorization: Record<string, string>; decision: { access: string; code: string } }
      const code = [...pairings.values()].find(({ credential, kind }) => kind === 'code' && credential === decision.code)
      if (fake.fail === 'decision' || !code || code.access !== decision.access) return json(response, 400, { error: 'invalid_request' })
      pairings.delete(code.id)
      const grant = `grant-${++n}`
      grants.set(grant, authorization.code_challenge ?? '')
      const url = new URL(authorization.redirect_uri ?? '')
      url.search = new URLSearchParams({ code: grant, state: authorization.state ?? '', iss: fake.origin }).toString()
      return json(response, 200, { redirectTo: url.href })
    }
    if (path === '/oauth/mcp/token') return json(response, 200, { access_token: issue('MCP'), token_type: 'Bearer', expires_in: 30 * 86_400 })
    json(response, 404, {})
  })().catch((error: unknown) => {
    if (!response.headersSent) response.writeHead(500)
    response.end(String(error))
  }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((done) => server.close(done)))
  fake.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return fake
}

/** The devchat app as main builds it with `t3` and no coordinator, on a board in memory, at `access`. */
async function startApp(t: TestContext, origin: string, access: 'auto' | 'full-access' = 'auto') {
  const { handle, close } = createMemoryBoard()
  t.after(close)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-t3-connect-app-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = { allowlist: ['example'], machines: {}, t3: { origin, access } }
  const writer = createStateWriter({ settings, stateFile: join(dir, 'app-state.json'), openBoard: () => handle })
  const connection = createT3Connection({ settings, stateDir: dir, version: '0.0.0', openBoard: () => handle })
  assert.ok(connection)
  const app = createApp({
    version: '0.0.0', openBoard: () => handle, t3: { status: connection.bridge.status, access: connection.access, origin: connection.origin },
    ui: {
      settings: { login, host, httpsPort: 8443, allowlist: ['example'] }, guard: guardReason, writer,
      t3: { status: connection.bridge.status, access: connection.client.access, connect: connection.client.connect },
    },
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  return { port: (app.address() as AddressInfo).port, connection, dir }
}

/** A directory for PATH with a fake `t3`, forwarding to `t3`'s server, and a fake `tailscale` that reports `self`. */
async function fakeBin(t: TestContext, { t3 = true, self = { Self: { DNSName: `${host}.`, UserID: 7 }, User: { 7: { LoginName: login } } } }: { t3?: boolean; self?: unknown } = {}) {
  const bin = await mkdtemp(join(tmpdir(), 'devchat-t3-connect-bin-'))
  t.after(() => rm(bin, { recursive: true, force: true }))
  if (t3) {
    await writeFile(join(bin, 't3'), `#!${process.execPath}
const answer = await fetch(process.env.FAKE_T3_URL + '/fake/cli', { method: 'POST', body: JSON.stringify(process.argv.slice(2)) })
const { status, stdout } = await answer.json()
process.stdout.write(stdout)
process.exitCode = status
`)
    await chmod(join(bin, 't3'), 0o755)
  }
  await writeFile(join(bin, 'tailscale'), `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(self))})\n`)
  await chmod(join(bin, 'tailscale'), 0o755)
  return bin
}

/** The real CLI, `devchat-host t3-connect <args>`, with only `bin` on PATH. */
async function run(bin: string, t3Origin: string, args: string[]) {
  const child = spawn(process.execPath, ['src/host/cli.ts', 't3-connect', ...args], { cwd: repoRoot, env: { PATH: bin, FAKE_T3_URL: t3Origin, HOME: bin } })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const [code] = await once(child, 'exit') as [number | null]
  return { code, stdout, stderr }
}

/** No credential T3 issued shows in what the command printed or in any argument it passed to `t3`. */
function assertNoSecret(fake: Awaited<ReturnType<typeof startT3>>, { stdout, stderr }: { stdout: string; stderr: string }) {
  const argv = JSON.stringify(fake.argv)
  for (const secret of fake.issued) {
    assert.ok(!stdout.includes(secret), `stdout holds ${secret}`)
    assert.ok(!stderr.includes(secret), `stderr holds ${secret}`)
    assert.ok(!argv.includes(secret), `an argument holds ${secret}`)
  }
  assert.doesNotMatch(`${stdout}${stderr}${argv}`, /SECRET/)
}

const ports = (port: number) => ['--app-port', String(port), '--https-port', '8443']

test('t3-connect mints a code headlessly, hands it to the app\'s connect route, and leaves no minting session or pairing token behind', async (t) => {
  const fake = await startT3(t)
  // The app's own session, labeled devchat: never revoked by this run. Nor are sessions with no client or no label.
  fake.sessions.set('session-app', { label: 'devchat' })
  fake.sessions.set('session-web', null)
  fake.sessions.set('session-cli', { label: null })
  const app = await startApp(t, fake.origin)
  const bin = await fakeBin(t)
  const result = await run(bin, fake.origin, ports(app.port))
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^Connected to T3 \(auto\), token expires \d{4}-\d{2}-\d{2}\n$/)
  assert.equal(result.stderr, '')
  // The app saved a token from the code this run minted, for this origin and level: only the app's account holds it.
  const saved = JSON.parse(await readFile(join(app.dir, 't3.json'), 'utf8')) as { origin: string; access: string; token: string }
  assert.deepEqual([saved.origin, saved.access], [fake.origin, 'auto'])
  assert.match(saved.token, /^MCP-SECRET-/)
  assert.deepEqual([...fake.sessions.keys()], ['session-app', 'session-web', 'session-cli'], 'only the minting session went')
  assert.deepEqual([...fake.pairings.keys()], [], 'the bootstrap credential and the code were both used')
  assertNoSecret(fake, result)
  // The minting session went by its tag, the run's own, and right after the mint.
  const create = fake.argv.find((argv) => argv[2] === 'create') ?? []
  assert.match(create[create.indexOf('--label') + 1] ?? '', /^devchat-t3-connect-[0-9a-f]{16}$/)
  assert.deepEqual(create.filter((arg, at) => create[at - 1] === '--scope'), ['access:write', 'orchestration:read', 'orchestration:operate'])
  assert.deepEqual(fake.events, [
    't3 --version', '/.well-known/t3/environment', 't3 auth pairing create', '/oauth/token', '/api/auth/pairing-token', 't3 auth session list', 't3 auth session revoke',
    '/oauth/mcp/register', '/oauth/mcp/decision', '/oauth/mcp/token',
  ], 'T3 consumed both pairing tokens, so nothing is left to revoke')
  assert.deepEqual(fake.paths.filter((path) => !path.startsWith('/fake/')), [
    '/.well-known/t3/environment', '/oauth/token', '/api/auth/pairing-token', '/oauth/mcp/register', '/oauth/mcp/decision', '/oauth/mcp/token',
  ])
})

test('t3-connect connects with no problem left when listing the sessions fails once and the retry revokes the minting session', async (t) => {
  const fake = await startT3(t)
  const app = await startApp(t, fake.origin)
  fake.failOnce.add('auth session list')
  const result = await run(await fakeBin(t), fake.origin, ports(app.port))
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.deepEqual([...fake.sessions.keys()], [])
  assert.deepEqual(fake.events.filter((event) => event.startsWith('t3 auth session')), ['t3 auth session list', 't3 auth session list', 't3 auth session revoke'])
})

test('t3-connect asks for the Full access scopes when the app does', async (t) => {
  const fake = await startT3(t)
  const app = await startApp(t, fake.origin, 'full-access')
  const result = await run(await fakeBin(t), fake.origin, ports(app.port))
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /^Connected to T3 \(full-access\)/)
  const create = fake.argv.find((argv) => argv[2] === 'create') ?? []
  assert.deepEqual(create.filter((arg, at) => create[at - 1] === '--scope'), ['access:write', 'orchestration:read', 'orchestration:operate', 'settings:write', 'source-control:write'])
})

for (const [step, left] of [
  ['exchange', 'the bootstrap credential, unused, is revoked by its ID; no session was made'],
  ['mint', 'the minting session is revoked by its tag'],
  ['decision', 'the minting session is revoked, and the code the app could not use is revoked by its ID'],
  ['redirect', 'the redirect is not followed, and the bootstrap credential is revoked'],
] as const) {
  test(`t3-connect fails at the ${step} and cleans up: ${left}`, async (t) => {
    const fake = await startT3(t)
    fake.sessions.set('session-app', { label: 'devchat' })
    const app = await startApp(t, fake.origin)
    fake.fail = step
    const result = await run(await fakeBin(t), fake.origin, ports(app.port))
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^error: /)
    assert.deepEqual([...fake.sessions.keys()], ['session-app'], 'no minting session is left, and the app\'s stays')
    assert.deepEqual([...fake.pairings.keys()], [], 'no pairing token this run made is left')
    assert.ok(!fake.paths.includes('/redirected'), 'no redirect was followed')
    await assert.rejects(readFile(join(app.dir, 't3.json')), { code: 'ENOENT' }, 'the app saved no token')
    assertNoSecret(fake, result)
  })
}

test('t3-connect mints nothing when the app does not answer, T3 is off in it, t3 is not on PATH, T3 does not answer, or the route refuses the login', async (t) => {
  const fake = await startT3(t)
  const app = await startApp(t, fake.origin)
  const minted = () => fake.argv.some((argv) => argv.includes('create')) || fake.paths.includes('/oauth/token')
  const closed = createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const nobody = (closed.address() as AddressInfo).port
  await new Promise((done) => closed.close(done))

  const down = await run(await fakeBin(t), fake.origin, ports(nobody))
  assert.equal(down.code, 1)
  assert.match(down.stderr, /the devchat app does not answer/)

  // An app built without t3: /devchat.json says T3 is off.
  const { handle, close } = createMemoryBoard()
  t.after(close)
  const off = createApp({ version: '0.0.0', openBoard: () => handle })
  off.listen(0, '127.0.0.1')
  await once(off, 'listening')
  t.after(() => off.close())
  const offResult = await run(await fakeBin(t), fake.origin, ports((off.address() as AddressInfo).port))
  assert.equal(offResult.code, 1)
  assert.match(offResult.stderr, /T3 is off in devchat/)

  const noT3 = await run(await fakeBin(t, { t3: false }), fake.origin, ports(app.port))
  assert.equal(noT3.code, 1)
  assert.match(noT3.stderr, /t3 is not on PATH/)

  const wrongLogin = await run(await fakeBin(t, { self: { Self: { DNSName: `${host}.`, UserID: 7 }, User: { 7: { LoginName: 'other@example.com' } } } }), fake.origin, ports(app.port))
  assert.equal(wrongLogin.code, 1)
  assert.match(wrongLogin.stderr, /devchat refused devchat\.example\.test:8443 as other@example\.com/)

  // A tagged node names no user: --login gives it.
  const tagged = { Self: { DNSName: `${host}.`, UserID: 9 }, User: {} }
  const noLogin = await run(await fakeBin(t, { self: tagged }), fake.origin, ports(app.port))
  assert.equal(noLogin.code, 1)
  assert.match(noLogin.stderr, /pass --login/)
  assert.equal(minted(), false)

  const staleT3 = await startApp(t, `http://127.0.0.1:${nobody}`)
  const t3Down = await run(await fakeBin(t), fake.origin, ports(staleT3.port))
  assert.equal(t3Down.code, 1)
  assert.match(t3Down.stderr, /T3 does not answer at http:\/\/127\.0\.0\.1:/)
  assert.equal(minted(), false)

  // Something answers on the origin, but not as T3 Code: no environment at /.well-known/t3/environment.
  const impostor = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'text/plain' }).end('hello'))
  impostor.listen(0, '127.0.0.1')
  await once(impostor, 'listening')
  t.after(() => new Promise((done) => impostor.close(done)))
  const notT3 = await startApp(t, `http://127.0.0.1:${(impostor.address() as AddressInfo).port}`)
  const notT3Result = await run(await fakeBin(t), fake.origin, ports(notT3.port))
  assert.equal(notT3Result.code, 1)
  assert.match(notT3Result.stderr, /answers, but not as T3 Code/)
  assert.equal(minted(), false)

  const withLogin = await run(await fakeBin(t, { self: tagged }), fake.origin, [...ports(app.port), '--login', login])
  assert.equal(withLogin.code, 0, withLogin.stderr)
})

test('t3-connect refuses an origin that is not loopback, and a flag that disagrees with what the app asks for, before anything is minted', async (t) => {
  const fake = await startT3(t)
  const app = await startApp(t, fake.origin)
  const level = await run(await fakeBin(t), fake.origin, [...ports(app.port), '--level', 'full-access'])
  assert.equal(level.code, 1)
  assert.match(level.stderr, /devchat asks for level auto, not full-access/)
  const origin = await run(await fakeBin(t), fake.origin, [...ports(app.port), '--t3-origin', 'https://t3.example.com'])
  assert.equal(origin.code, 1)
  assert.match(origin.stderr, /devchat asks for origin/)
  assert.deepEqual(fake.argv, [], 't3 was never run')
  assert.deepEqual(fake.paths, [], 'T3 was never asked anything')
})

test('With an app that reports no level or origin, the flags fill them in, and t3-connect refuses an origin that is not loopback or a level T3 does not take, minting nothing', async (t) => {
  const fake = await startT3(t)
  // An older app: /devchat.json says T3 is configured, without its level or origin.
  const older = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: 'devchat', t3: { state: 'not-connected' } })))
  older.listen(0, '127.0.0.1')
  await once(older, 'listening')
  t.after(() => new Promise((done) => older.close(done)))
  const port = (older.address() as AddressInfo).port
  const bin = await fakeBin(t)
  for (const [flags, said] of [
    [['--level', 'auto', '--t3-origin', 'https://t3.example.com'], /T3's origin must be http:\/\/127\.0\.0\.1:<port>/],
    [['--level', 'auto', '--t3-origin', 'http://localhost:1'], /T3's origin must be http:\/\/127\.0\.0\.1:<port>/],
    [['--level', 'root', '--t3-origin', fake.origin], /the level is not one T3 takes/],
    [['--t3-origin', fake.origin], /devchat does not report T3's level: pass --level/],
    [['--level', 'auto'], /devchat does not report T3's origin: pass --t3-origin/],
  ] as const) {
    const result = await run(bin, fake.origin, [...ports(port), ...flags])
    assert.equal(result.code, 1, flags.join(' '))
    assert.match(result.stderr, said)
  }
  assert.deepEqual(fake.argv, [], 't3 was never run')
  assert.deepEqual(fake.paths, [], 'T3 was never asked anything')
  // Both given and good: the command goes on to T3, and stops only at the app's UI route, which this stand-in lacks.
  const filled = await run(bin, fake.origin, [...ports(port), '--level', 'auto', '--t3-origin', fake.origin])
  assert.equal(filled.code, 1)
  assert.match(filled.stderr, /UI route does not offer a T3 connection/)
  assert.deepEqual(fake.events, ['t3 --version', '/.well-known/t3/environment'], 'it checked t3 and T3, then minted nothing')
})

test('t3-connect refuses a level or origin the app reports that T3 does not take, in fixed words that do not repeat it, minting nothing', async (t) => {
  const fake = await startT3(t)
  let reported: Record<string, string> = {}
  const app = createServer((_request, response) => void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ app: 'devchat', t3: { state: 'not-connected', ...reported } })))
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => new Promise((done) => app.close(done)))
  const bin = await fakeBin(t)
  for (const [odd, flags] of [
    [{ access: 'odd-level', origin: fake.origin }, ['--level', 'auto']],
    [{ access: 'auto', origin: 'https://odd-origin.example.com' }, ['--t3-origin', fake.origin]],
    [{ access: 'odd-level', origin: fake.origin }, []],
  ] as const) {
    reported = odd
    const result = await run(bin, fake.origin, [...ports((app.address() as AddressInfo).port), ...flags])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /devchat reports a T3 (level|origin) t3-connect cannot use/)
    assert.doesNotMatch(result.stderr, /odd/)
  }
  assert.deepEqual(fake.argv, [], 't3 was never run')
})
