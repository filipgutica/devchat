import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { hubMachines, readMachineMap, serveUrl } from '../scripts/hub-run.ts'
import { assertNoSecret, fakeBin, host, startT3 } from './t3-auth-fake.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

async function tempDir(t: TestContext, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** The fake `t3` and `tailscale` first on this process's PATH: only for commands that do not call back into this process. */
async function onPath(t: TestContext) {
  const bin = await fakeBin(t)
  const saved = process.env.PATH
  process.env.PATH = `${bin}:${saved ?? ''}`
  t.after(() => { process.env.PATH = saved })
}

/** What T3 lists of the sessions labeled like the hub's. */
const hubSessions = (fake: Awaited<ReturnType<typeof startT3>>) => [...fake.sessions.values()].filter((client) => client?.label?.startsWith('devchat-hub-'))

/**
 * `openRunToken` in a child process, as the scripts run it: the fake `t3` calls back into this
 * process, which a `spawnSync` here would block. The child prints one JSON line once the token is
 * open (or why it failed), waits for a line on stdin, then closes it and prints what `close` answered.
 */
const driver = `
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openRunToken } from './scripts/hub-run.ts'
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
let token
try {
  token = await openRunToken({ origin: process.env.FAKE_T3_URL, version: '1.22.0', run: 'proof', stateHome: process.env.STATE_HOME })
} catch (error) {
  say({ failed: error.name + ': ' + error.message })
  process.exit(0)
}
const saved = JSON.parse(readFileSync(join(token.dir, 't3.json'), 'utf8'))
say({ dirMode: statSync(token.dir).mode & 0o777, fileMode: statSync(join(token.dir, 't3.json')).mode & 0o777, access: saved.access, issued: saved.token.startsWith('MCP-') })
process.stdin.once('data', () => {
  say({ closed: token.close(), again: token.close() })
  process.exit(0)
})
`

async function runDriver(t: TestContext, fake: Awaited<ReturnType<typeof startT3>>, whileOpen: () => void = () => {}) {
  const bin = await fakeBin(t)
  const stateHome = await tempDir(t, 'devchat-hub-state-')
  const child = spawn(process.execPath, ['--input-type=module', '-e', driver], {
    cwd: repoRoot, env: { PATH: `${bin}:${dirname(process.execPath)}`, FAKE_T3_URL: fake.origin, HOME: bin, STATE_HOME: stateHome },
  })
  const lines: unknown[] = []
  let stdout = ''
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
    for (;;) {
      const at = stdout.indexOf('\n')
      if (at === -1) break
      const line = JSON.parse(stdout.slice(0, at)) as Record<string, unknown>
      stdout = stdout.slice(at + 1)
      lines.push(line)
      if ('dirMode' in line) {
        whileOpen()
        child.stdin.end('close\n')
      }
    }
  })
  await once(child, 'exit')
  return { lines, stderr, stateHome }
}

test('The run token is minted at full-access into a mode-700 directory, under its own session label; close revokes that session alone and wipes the directory', async (t) => {
  const fake = await startT3(t, { mcpSessions: true })
  // The app's own session, labeled devchat: never revoked by a run.
  fake.sessions.set('session-app', { label: 'devchat' })
  let open: (string | undefined)[] = []
  const { lines, stderr, stateHome } = await runDriver(t, fake, () => {
    // The minting session went at once; the token's session carries the run's tag.
    open = hubSessions(fake).map((client) => client?.label?.replace(/[0-9a-f]{16}$/, '<id>'))
  })
  assert.deepEqual(lines, [
    { dirMode: 0o700, fileMode: 0o600, access: 'full-access', issued: true },
    // Once: a second close (as a signal after the finally) revokes nothing more.
    { closed: [], again: [] },
  ], stderr)
  assert.deepEqual(open, ['devchat-hub-proof-<id>'])
  const create = fake.argv.find((argv) => argv[2] === 'create') ?? []
  assert.deepEqual(create.filter((arg, at) => create[at - 1] === '--scope'), ['access:write', 'orchestration:read', 'orchestration:operate', 'settings:write', 'source-control:write'])
  assert.deepEqual([...fake.sessions.keys()], ['session-app'])
  assert.deepEqual([...fake.pairings.keys()], [])
  assert.deepEqual(await readdir(stateHome), [])
})

test('A mint T3 refuses leaves no session, no code, and no directory, and says so in fixed words', async (t) => {
  const fake = await startT3(t, { mcpSessions: true })
  fake.fail = 'decision'
  const { lines, stateHome } = await runDriver(t, fake)
  assert.deepEqual(lines, [{ failed: 'HubFailure: T3 did not complete the run token\'s approval' }])
  assert.deepEqual([...fake.sessions.keys()], [])
  assert.deepEqual([...fake.pairings.keys()], [])
  assert.deepEqual(await readdir(stateHome), [])
})

/**
 * A script run as the host user would, against the fake T3: a fake app stands in for devchat through
 * `--url` (its `/devchat.json`, and empty UI reads), and `--machine` gives the map. `stateHome` is
 * where the run's directory goes; `onSpawn` gets the child, the output directory, and the fake `t3`'s directory on PATH.
 * `drop` names reads the fake app answers 404.
 */
async function runScript(t: TestContext, script: 'hub-demo' | 'hub-proof', fake: Awaited<ReturnType<typeof startT3>>, onSpawn?: (child: ReturnType<typeof spawn>, out: string, bin: string) => void, drop: readonly string[] = []) {
  const reads: Record<string, unknown> = {
    '/devchat.json': { version: '1.22.0', contract: 4, mcp: 1, t3: { state: 'connected', origin: fake.origin } },
    '/api/ui/send-work/projects': { projects: [] },
    '/api/ui/threads': { threads: [] },
    '/api/ui/search': { threads: [] },
    '/api/ui/needs-you': { open: [] },
  }
  const app = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://app.invalid').pathname
    const read = drop.includes(path) ? undefined : reads[path]
    response.writeHead(read === undefined ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(read ?? {}))
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const bin = await fakeBin(t)
  const stateHome = await tempDir(t, 'devchat-hub-state-')
  const out = await tempDir(t, 'devchat-hub-out-')
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
  const child = spawn(process.execPath, [`scripts/${script}.ts`, '--url', url, '--machine', 'laptop=env-laptop', '--out', out, ...(script === 'hub-demo' ? ['--no-record'] : ['--version', '1.22.0'])], {
    cwd: repoRoot, env: { PATH: `${bin}:${dirname(process.execPath)}`, FAKE_T3_URL: fake.origin, HOME: bin, XDG_RUNTIME_DIR: stateHome },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  onSpawn?.(child, out, bin)
  const [code, signal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null]
  const written = await Promise.all((await readdir(out)).map(async (name) => `${name}:\n${await readFile(join(out, name), 'utf8')}`))
  return { code, signal, stdout, stderr, files: written.join('\n'), names: await readdir(out), stateHome }
}

test('A run that fails after the mint revokes its token and wipes its directory, and prints no credential', async (t) => {
  // T3 answers the run's first tool call with HTTP 500.
  const fake = await startT3(t, { mcpSessions: true, mcp: 'fail' })
  fake.sessions.set('session-app', { label: 'devchat' })
  const result = await runScript(t, 'hub-demo', fake)
  assert.equal(result.code, 1, result.stderr)
  assert.match(result.stderr, /^devchat hub demo: T3 answered HTTP 500\n$/)
  assert.match(result.stdout, /run token: minted at full-access\n.*run token: revoked, and its directory wiped\n$/s)
  assert.deepEqual([...fake.sessions.keys()], ['session-app'])
  assert.deepEqual(await readdir(result.stateHome), [])
  assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
})

test('Ctrl+C in the middle of a run revokes its token and wipes its directory before the process ends', async (t) => {
  // T3 holds the run's first tool call open, so the run is waiting when the signal comes.
  const fake = await startT3(t, { mcpSessions: true })
  fake.sessions.set('session-app', { label: 'devchat' })
  const result = await runScript(t, 'hub-proof', fake, (child) => void fake.mcpCalled.then(() => child.kill('SIGINT')))
  assert.equal(result.code, 130, result.stderr)
  assert.equal(result.stderr, 'devchat hub: stopped by SIGINT; the run token is revoked\n')
  assert.deepEqual([...fake.sessions.keys()], ['session-app'])
  assert.deepEqual([...fake.pairings.keys()], [])
  assert.deepEqual(await readdir(result.stateHome), [])
  assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
})

for (const script of ['hub-demo', 'hub-proof'] as const) {
  test(`${script}: a step log that cannot be written once the token is minted still revokes the token and wipes its directory`, { skip: process.getuid?.() === 0 && 'root writes a read-only file' }, async (t) => {
    const fake = await startT3(t, { mcpSessions: true })
    fake.sessions.set('session-app', { label: 'devchat' })
    let log = ''
    // The token's approval is the last step of the mint: from here on, the step log refuses writes.
    fake.onRequest = async (path) => {
      if (path === '/oauth/mcp/token') await chmod(log, 0o444)
    }
    const result = await runScript(t, script, fake, (_child, out) => { log = join(out, script === 'hub-demo' ? 'steps.log' : 'proof-steps.log') })
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, /EACCES/)
    assert.deepEqual([...fake.sessions.keys()], ['session-app'])
    assert.deepEqual([...fake.pairings.keys()], [])
    assert.deepEqual(await readdir(result.stateHome), [])
    assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
  })
}

test('A t3 gone from PATH after the token is issued still wipes the run\'s directory, reports the revoke it could not do, and never says the token is revoked', async (t) => {
  // T3 answers the run's first tool call with HTTP 500, so the run goes to its cleanup.
  const fake = await startT3(t, { mcpSessions: true, mcp: 'fail' })
  fake.sessions.set('session-app', { label: 'devchat' })
  let bin = ''
  // The token is issued; then `t3` is gone, so each revoke throws, not just fails.
  fake.onRequest = async (path) => {
    if (path === '/mcp') await rm(join(bin, 't3'))
  }
  const result = await runScript(t, 'hub-demo', fake, (_child, _out, dir) => { bin = dir })
  assert.equal(result.code, 1, result.stderr)
  assert.deepEqual(await readdir(result.stateHome), [])
  assert.match(result.stdout, /run token: the cleanup did not finish:\n.*could not revoke the run token's session labeled devchat-hub-demo-[0-9a-f]{16} \(t3 is not on PATH\); revoke it with t3 auth session revoke\n/s)
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /revoked, and its directory wiped|the run token is revoked/)
  // The token's session is still there for the user to revoke, as the problem says.
  assert.deepEqual(hubSessions(fake).length, 1)
  assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
})

test('Ctrl+C while T3 is still issuing the token waits for the issue to settle, then revokes the session T3 made', async (t) => {
  const fake = await startT3(t, { mcpSessions: true })
  fake.sessions.set('session-app', { label: 'devchat' })
  let child: ReturnType<typeof spawn> | undefined
  // The signal comes while T3 holds the token request; T3 then finishes issuing, as it would.
  fake.onRequest = async (path) => {
    if (path !== '/oauth/mcp/token') return
    child?.kill('SIGINT')
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  const result = await runScript(t, 'hub-proof', fake, (spawned) => { child = spawned })
  assert.equal(result.code, 130, result.stderr)
  assert.equal(result.stderr, 'devchat hub: stopped by SIGINT; the run token is revoked\n')
  assert.deepEqual([...fake.sessions.keys()], ['session-app'])
  assert.deepEqual([...fake.pairings.keys()], [])
  assert.deepEqual(await readdir(result.stateHome), [])
  assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
})

test('Ctrl+C whose revoke T3 refuses says the cleanup did not finish, never that the token is revoked', async (t) => {
  const fake = await startT3(t, { mcpSessions: true })
  fake.sessions.set('session-app', { label: 'devchat' })
  const result = await runScript(t, 'hub-proof', fake, (child) => void fake.mcpCalled.then(() => {
    fake.failOnce.add('auth session revoke')
    child.kill('SIGINT')
  }))
  assert.equal(result.code, 130, result.stderr)
  assert.match(result.stderr, /^devchat hub: could not revoke the minting session labeled devchat-hub-proof-[0-9a-f]{16}; revoke it with t3 auth session revoke\ndevchat hub: stopped by SIGINT; the run token's cleanup did not finish\n$/)
  assert.doesNotMatch(result.stderr, /is revoked/)
  assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
})

test('A completed demo and proof write hub-demo.json and hub-proof.md with no code or token in them', async (t) => {
  const fake = await startT3(t, { mcpSessions: true, mcp: 'tools' })
  fake.sessions.set('session-app', { label: 'devchat' })
  const demo = await runScript(t, 'hub-demo', fake)
  assert.equal(demo.code, 0, demo.stderr)
  assert.ok(demo.names.includes('hub-demo.json'), demo.names.join(', '))
  const proof = await runScript(t, 'hub-proof', fake)
  // laptop is not linked and has no project: rows 2 and 3 fail, so the proof exits 1.
  assert.equal(proof.code, 1, proof.stderr)
  assert.ok(proof.names.includes('hub-proof.md'), proof.names.join(', '))
  assert.match(proof.files, /\| 2 \| Links \|/)
  assert.deepEqual([...fake.sessions.keys()], ['session-app'])
  assertNoSecret(fake, { stdout: `${demo.stdout}${demo.files}${proof.stdout}${proof.files}`, stderr: `${demo.stderr}${proof.stderr}` })
})

test('A demo whose cleanup search fails exits 1, with the token revoked and the problem in hub-demo.json', async (t) => {
  const fake = await startT3(t, { mcpSessions: true, mcp: 'tools' })
  fake.sessions.set('session-app', { label: 'devchat' })
  const result = await runScript(t, 'hub-demo', fake, undefined, ['/api/ui/search'])
  assert.equal(result.code, 1, result.stderr)
  // The exit is the cleanup's problem, not the token's: that cleanup finished.
  assert.match(result.stdout, /run token: revoked, and its directory wiped\n$/)
  assert.ok(result.files.includes('"could not search the board for items that came late; resolve any \\"hub demo:\\" item left open in the UI"'), result.files)
  assertNoSecret(fake, { stdout: `${result.stdout}${result.files}`, stderr: result.stderr })
})

test('The machine map comes from --machine flags, else app.json; an app.json the user cannot read says to pass the flags', async (t) => {
  const dir = await tempDir(t, 'devchat-hub-map-')
  const file = join(dir, 'app.json')
  assert.deepEqual(readMachineMap({ flags: ['laptop=env-laptop', 'desktop=env-desktop'], file }), { machines: { laptop: 'env-laptop', desktop: 'env-desktop' }, source: '--machine flags' })
  assert.throws(() => readMachineMap({ flags: ['laptop'], file }), /--machine takes <name>=<T3 environment ID>/)
  await writeFile(file, JSON.stringify({ allowlist: ['example'], machines: { laptop: 'env-laptop', studio: 'env-host' } }))
  assert.deepEqual(readMachineMap({ flags: [], file }), { machines: { laptop: 'env-laptop', studio: 'env-host' }, source: file })
  // As install writes it, root:devchat 640, read by a user outside the group.
  await chmod(file, 0o000)
  if (process.getuid?.() !== 0) {
    assert.throws(() => readMachineMap({ flags: [], file }), {
      message: `${file} is not readable by this user (devchat-host install writes it root:devchat 640): pass --machine <name>=<T3 environment ID> for each machine of the host's map`,
    })
  }
})

test('The host\'s own machine is acted on with no environment, as the bridge sends to it; --machines limits the run', () => {
  const map = { studio: 'env-host', laptop: 'env-laptop', desktop: 'env-desktop' }
  assert.deepEqual(hubMachines({ map, hostEnv: 'env-host' }), [
    { name: 'desktop', env: 'env-desktop' }, { name: 'laptop', env: 'env-laptop' }, { name: 'studio', env: undefined },
  ])
  assert.deepEqual(hubMachines({ map, hostEnv: 'env-host', only: ['laptop'] }), [{ name: 'laptop', env: 'env-laptop' }])
  assert.throws(() => hubMachines({ map, hostEnv: 'env-host', only: ['server'] }), /--machines names server, not in the host's map/)
})

test('The devchat origin is this node\'s tailnet name at the https port routes.json names', async (t) => {
  await onPath(t)
  const dir = await tempDir(t, 'devchat-hub-routes-')
  const routesFile = join(dir, 'routes.json')
  await writeFile(routesFile, JSON.stringify({ httpsPort: 8443, boardPort: 4100, appPort: 4101 }))
  assert.equal(serveUrl({ routesFile }), `https://${host}:8443`)
  assert.equal(serveUrl({ url: 'https://laptop.example.test:9443/x', routesFile }), 'https://laptop.example.test:9443')
})
