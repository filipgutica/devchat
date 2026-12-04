import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { board } from '@vercel/board'
import { appInfo, checkApp, checkT3Sudo, checkVb, type CheckResult } from '../src/host/verify.ts'
import { startBoardServer } from '../src/testing/index.ts'

test('checkVb passes a refusal and fails an allowed write, for an authenticated caller', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  // The owner keeps manage but loses every channel: vb is authenticated and gets a 403 on a post.
  const owner = board()
  await owner.createGrants([{ principals: [{ kind: 'everyone' }], can: { '*': 'none' } }])
  for (const id of ['g1', 'g2', 'g3']) await owner.revokeGrant(id)

  const results: CheckResult[] = []
  const cli = fileURLToPath(new URL('./dist/cli.mjs', import.meta.resolve('@vercel/board/package.json')))
  checkVb({ url: server.url, route: 'owner', node: process.execPath, cli }, (name, ok, detail) => { results.push({ name, ok, detail }) })
  assert.deepEqual(results.map(({ name, ok, detail }) => [name, ok, detail.replace(/^exit \d+/, 'exit n')]), [
    ['owner: vb post in work denied', true, 'exit n, permission_denied'],
    // An owner may change grants: the check must fail, not take a nonzero exit for a refusal.
    ['owner: vb grant change denied', false, 'exit n, {"grant":"g999999","outcome":"unchanged"}'],
  ])
})

test('checkApp fails, and does not throw, when the app does not answer (devchat#10)', async () => {
  const results: CheckResult[] = []
  // A port that just had a listener and has none now, so the connection is refused.
  const closed = createServer().listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const appPort = (closed.address() as AddressInfo).port
  await new Promise((done) => closed.close(done))
  await checkApp({ appPort }, (name, ok, detail) => { results.push({ name, ok, detail }) })
  assert.deepEqual(results.map(({ name, ok }) => [name, ok]), [
    ['app: /devchat.json holds only the approved fields', false],
    ['app: /devchat.json reports the board reachable with a positive epoch', false],
  ])
  assert.match(results[0]?.detail ?? '', /^not answering \(fetch failed\)/)
})

test('N4: with T3 configured, as the app reports it, passwordless sudo fails verify; with T3 off the check does not run', () => {
  const run = (state: 'off' | 'connected' | 'not-connected' | 'mode-denied' | undefined, passwordless: boolean) => {
    const results: CheckResult[] = []
    let asked = 0
    checkT3Sudo(state === undefined ? undefined : { t3: { state } }, (name, ok, detail) => { results.push({ name, ok, detail }) }, () => (asked += 1, passwordless))
    return { asked, results: results.map(({ name, ok }) => [name, ok]) }
  }
  const name = 'no passwordless sudo while T3 is configured'
  for (const state of ['connected', 'not-connected', 'mode-denied'] as const) {
    assert.deepEqual(run(state, true), { asked: 1, results: [[name, false]] }, state)
    assert.deepEqual(run(state, false), { asked: 1, results: [[name, true]] }, state)
  }
  // T3 off, or an app that did not answer (checkApp failed already): sudo is not even asked.
  assert.deepEqual(run('off', true), { asked: 0, results: [] })
  assert.deepEqual(run(undefined, true), { asked: 0, results: [] })
})

test('verify takes /devchat.json\'s t3.access and t3.origin, a level and a loopback origin, and still refuses any other t3 field', () => {
  const info = (t3: Record<string, unknown>) => ({
    app: 'devchat', version: '1.17.0', board: { reachable: true }, epoch: 1, inboxSchedulesCanceled: 0, contract: 4, t3, push: { enabled: false },
  })
  assert.ok(appInfo.safeParse(info({ state: 'connected', expiresAt: '2027-01-01T00:00:00.000Z', access: 'full-access', origin: 'http://127.0.0.1:37915' })).success)
  assert.ok(appInfo.safeParse(info({ state: 'not-connected', access: 'auto', origin: 'http://127.0.0.1:37915' })).success)
  assert.ok(appInfo.safeParse(info({ state: 'off' })).success)
  for (const refused of [
    { state: 'connected', access: 'auto', origin: 'http://127.0.0.1:37915', token: 'x' },
    { state: 'connected', access: 'auto', origin: 'http://127.0.0.1:37915', sessionId: 'x' },
    { state: 'connected', access: 'root', origin: 'http://127.0.0.1:37915' },
    { state: 'connected', access: 'auto', origin: 'https://t3.example.com' },
  ]) assert.equal(appInfo.safeParse(info(refused)).success, false, JSON.stringify(refused))
})
