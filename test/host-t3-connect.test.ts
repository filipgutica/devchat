import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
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
import { assertNoSecret, fakeBin, host, login, startT3 } from './t3-auth-fake.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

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
