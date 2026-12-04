// The restore rehearsal. Board, its config, app state, clients, and backups live in one temp dir.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { board } from '@vercel/board'
import { exportBoard } from '../../src/host/export.ts'
import { setupBoard } from '../../src/host/grants.ts'
import { boardUrl } from '../../src/host/settings.ts'
import { checkApp } from '../../src/host/verify.ts'
import { createApp } from '../../src/server/app.ts'
import { createBridge, cutoverFileOf } from '../../src/server/bridge.ts'
import { localDate } from '../../src/shared/delivery.ts'
import { createStateWriter, withDigest } from '../../src/server/writer.ts'
import { boardMarker } from '../../src/shared/layout.ts'
import { createT3Fake, startBoardServer } from '../../src/testing/index.ts'
// The plain Node plugin tests use this loopback proxy in place of Tailscale Serve.
import { startTailnetProxy } from './board-harness.mjs'

const run = promisify(execFile)
const hostCli = fileURLToPath(new URL('../../src/host/cli.ts', import.meta.url))
const clientCli = fileURLToPath(new URL('../../plugin/skills/devchat/scripts/devchat.mjs', import.meta.url))
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const firstLaunch = 'ui-00000000-0000-4000-8000-000000000001'
const laterLaunch = 'ui-00000000-0000-4000-8000-000000000002'
const todo = (rid) => ({
  v: 1, rid, kind: 'todo', channel: 'todos', text: 'Check restored records.', by: 'laptop-codex',
  repo: 'example/project', machine: 'laptop',
})

test('Offline backup and restore under a new epoch, with the T3 fake', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'devchat-restore-'))
  const server = await startBoardServer({ directory: root })
  t.after(async () => {
    await server.stop()
    await rm(root, { recursive: true, force: true })
  })
  const settings = {
    login: 'user@example.com', host: 'board.example.test', httpsPort: 8443,
    boardPort: Number(new URL(server.url).port), appPort: 4101, allowlist: ['example'], machines: { laptop: 'env-host' },
  }
  process.env.BOARD_URL = boardUrl(settings)
  process.env.BOARD_TOKEN = ''
  process.env.XDG_CONFIG_HOME = server.configHome
  const openBoard = () => board()
  await setupBoard(openBoard(), settings.login, () => {})

  const stateDir = join(root, 'state')
  const configDir = join(root, 'etc')
  const exports = join(root, 'exports')
  const bin = join(root, 'bin')
  const backup = join(root, 'backup')
  await Promise.all([stateDir, configDir, exports, bin, backup].map((dir) => mkdir(dir)))
  const configFile = join(configDir, 'app.json')
  await writeFile(configFile, JSON.stringify(settings))
  // The host CLI also runs against the disposable Board. It cannot inspect or change any real unit.
  await writeFile(join(bin, 'systemctl'), '#!/bin/sh\n[ "$*" = "is-active devchat-app.service" ] || exit 1\nprintf "%s\\n" "$FAKE_APP_STATE"\n', { mode: 0o700 })
  const restoreEpoch = (state) => run(process.execPath, [hostCli, 'restore-epoch', '--config', configFile], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_APP_STATE: state },
  })

  const writerFor = () => createStateWriter({ settings, stateFile: join(stateDir, 'app-state.json'), openBoard })
  const stateFile = join(stateDir, 'bridge-state.json')
  const clock = new Date()
  const day = localDate(clock)
  // Keep the backup before the summary is due, then turn the clock back to the restore day after
  // the first summary has already gone to T3. The Board's restored export will contain no record for it.
  const beforeSummary = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate(), 7)
  const afterSummary = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate(), 9)
  let now = beforeSummary
  const fake = createT3Fake({ now: () => now })
  fake.addThread({ threadId: 'thread-summary', title: 'Morning summary', providerInstanceId: 'codex', environmentId: 'env-host' })
  const bridgeFor = () => createBridge({
    t3: fake.port, stateFile, openBoard, now: () => now, machines: settings.machines,
    coordinatorThread: async () => 'thread-summary', summary: { time: '08:00', state: async () => 'Example board state.' },
  })
  const launch = async (rid) => {
    const result = await writerFor().launch({ rid, kind: 'launch', text: 'Check the backup.', machine: 'laptop', project: 'project-1', model: 'codex/gpt-6.2-sol' }, async () => ({
      env: 'env-host', repo: 'example/project',
    }))
    assert.ok(!('refused' in result))
  }

  const oldBridge = bridgeFor()
  await oldBridge.cutover()
  await writerFor().pass()
  await launch(firstLaunch)
  fake.failNext({ kind: 'ok' }, { kind: 'lost' })
  await oldBridge.run()
  assert.equal(fake.accepted.launch, 1)
  assert.equal(await oldBridge.resend(firstLaunch, 'ui-00000000-0000-4000-8000-000000000003'), 'resend')
  assert.ok((await readJson(stateFile)).attempts[firstLaunch], 'a resend attempt is saved in the backup')

  const owner = openBoard()
  const pendingLegacy = await owner.post('inbox', { id: 'legacy-held', text: JSON.stringify(todo('legacy-held')) })
  const pendingMcp = todo('mcp-held')
  await owner.post('inbox', { id: 'mcp:mcp-held', ...withDigest({ text: JSON.stringify(pendingMcp), labels: {} }) })
  const scheduled = await server.tailnet.request('/schedules', {
    method: 'POST', body: { channel: 'inbox', text: JSON.stringify(todo('held-schedule')), in: '1h' },
  })
  assert.equal(scheduled.status, 201, scheduled.body)
  const exportRecords = async (date) => readJson((await exportBoard(openBoard(), exports, date)).file)
  const savedExport = await exportRecords(beforeSummary)

  await server.restart({ whileStopped: async () => {
    await Promise.all([
      cp(server.dataDir, join(backup, 'board'), { recursive: true }),
      cp(stateDir, join(backup, 'state'), { recursive: true }),
      cp(configDir, join(backup, 'etc'), { recursive: true }),
    ])
  } })
  await launch(laterLaunch)
  await writerFor().post({ intent: todo('post-backup-write'), machine: 'laptop' })
  now = afterSummary
  await bridgeFor().run()
  assert.equal(fake.accepted.launch, 2, 'the saved resend found the original thread, and one later request started')
  assert.equal(fake.accepted.send, 1, 'the morning summary already went out in the old epoch')
  const preRestore = await exportRecords(afterSummary)
  assert.ok(preRestore.records['post-backup-write'])
  assert.ok(preRestore.records[laterLaunch])
  assert.ok(preRestore.records[`out:summary@${day}`])

  await server.restart({ whileStopped: async () => {
    for (const [name, path] of [['board', server.dataDir], ['state', stateDir], ['etc', configDir]]) {
      await rename(path, join(root, `before-restore-${name}`))
      await cp(join(backup, name), path, { recursive: true })
    }
  } })
  const { exportedAt: _, ...rawRestored } = await exportRecords(new Date(afterSummary.getTime() + 1000))
  const { exportedAt: _saved, ...expected } = savedExport
  assert.deepEqual(rawRestored, expected, 'the offline restore reproduces the backup exactly')
  const marker = await openBoard().posted(boardMarker.id)
  await t.test('the host command refuses while the app is active', async () => {
    await assert.rejects(restoreEpoch('active'), /devchat-app.service must be inactive/)
    assert.equal((await openBoard().posted(boardMarker.id)).labels.epoch, '1')
  })
  await t.test('the host command refuses an uninitialized marker before canceling schedules', async () => {
    await openBoard().label(marker.id, { unset: ['epoch'] })
    try {
      await assert.rejects(restoreEpoch('inactive'), /the restored board has no live board marker with an epoch/)
      assert.deepEqual((await openBoard().schedules({ channel: 'inbox', all: true })).map(({ state }) => state), ['pending'])
    } finally {
      await openBoard().label(marker.id, { set: { epoch: '1' } })
    }
  })
  const { stdout } = await restoreEpoch('inactive')
  const restoredMarker = await openBoard().posted(boardMarker.id)
  const epoch = restoredMarker.labels.epoch
  assert.ok(epoch && epoch !== marker.labels.epoch && Number.isSafeInteger(Number(epoch)))
  assert.match(stdout, new RegExp(`epoch ${epoch}\\b`))
  assert.ok(BigInt(restoredMarker.labels['restored-through'] ?? '0') >= BigInt(pendingLegacy.id))
  assert.equal(restoredMarker.labels['restored-on'], day)

  const withoutMarker = ({ records: { [`#${marker.id}`]: _marker, ...records }, duplicates }) => ({ records, duplicates })
  assert.deepEqual(withoutMarker(await exportRecords(new Date(afterSummary.getTime() + 2000))), withoutMarker(savedExport))

  const bridge = bridgeFor()
  const launchHead = (await openBoard().channel('work').messages({ limit: 1 })).cursor
  await bridge.cutover()
  assert.deepEqual(await readJson(cutoverFileOf(stateFile)), { epoch, heads: { work: launchHead, msg: launchHead } })

  const writer = writerFor()
  const app = createApp({ version: 'dev', openBoard, writerStats: writer.stats })
  app.listen(0, '127.0.0.1')
  t.after(() => new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve(undefined))))
  await once(app, 'listening')
  const appPort = app.address().port
  const appInfo = await fetch(`http://127.0.0.1:${appPort}/devchat.json`).then((response) => response.json())
  assert.equal(appInfo.epoch, Number(epoch))
  await t.test('host verify accepts the new epoch', async () => {
    await checkApp({ appPort }, (name, ok, detail) => assert.ok(ok, `${name}: ${detail}`))
  })

  await t.test('the epoch command cancels restored inbox schedules before the app starts', async () => {
    assert.deepEqual((await openBoard().schedules({ channel: 'inbox', all: true })).map(({ state }) => state), ['canceled'])
  })

  await t.test('post-restore passes leave pending inbox entries behind', async () => {
    await writer.pass()
    await writerFor().pass()
    for (const rid of ['legacy-held', 'mcp-held', 'post-backup-write']) {
      await assert.rejects(openBoard().posted(`app:${rid}`), { code: 'post_not_found' })
    }
  })

  await t.test('old launch attempts and the morning summary are fenced through restarts', async () => {
    const { launch, send } = fake.calls
    await bridge.run()
    await bridgeFor().run()
    assert.equal(fake.calls.launch, launch)
    assert.equal(fake.calls.send, send)
    assert.deepEqual((await readJson(stateFile)).attempts, {})
    assert.deepEqual((await readJson(stateFile)).watches, {})
    await assert.rejects(openBoard().posted(`app:${laterLaunch}`), { code: 'post_not_found' })
    await assert.rejects(openBoard().posted(`out:summary@${day}`), { code: 'post_not_found' })

    const firstIdleExport = await exportRecords(new Date(afterSummary.getTime() + 3000))
    assert.deepEqual(withoutMarker(firstIdleExport), withoutMarker(savedExport))

    now = new Date(afterSummary.getFullYear(), afterSummary.getMonth(), afterSummary.getDate() + 1, 9)
    await bridge.run()
    assert.equal(fake.calls.send, send + 1, 'the following morning still gets its summary')
  })

  await t.test('new receipts apply and retries of fenced MCP receipts are refused', async () => {
    const write = await writer.post({ intent: todo('fresh-inbox'), machine: 'laptop' })
    assert.ok('applied' in write)
    assert.deepEqual(await writer.post({ intent: pendingMcp, machine: 'laptop' }), { rid: pendingMcp.rid, inbox: (await openBoard().posted('mcp:mcp-held')).id, refused: 'rid' })
  })

  const proxy = await startTailnetProxy(server.url)
  t.after(proxy.close)
  proxy.app = appInfo
  for (const populated of [false, true]) {
    await t.test(`client recovery with an ${populated ? 'old and unknown epoch' : 'empty'} queue`, async () => {
      const client = join(root, populated ? 'populated' : 'empty')
      const state = join(client, 'state', 'devchat')
      const config = join(client, 'config', 'devchat')
      const outbox = join(state, 'outbox')
      await mkdir(join(outbox, 'sent'), { recursive: true })
      await mkdir(config, { recursive: true })
      const env = { HOME: client, XDG_CONFIG_HOME: join(client, 'config'), XDG_STATE_HOME: join(client, 'state'), PATH: process.env.PATH }
      await writeFile(join(config, 'config.json'), JSON.stringify({ mode: 'readwrite', boardUrl: proxy.url, machine: 'laptop', githubLogin: 'example', allowlist: ['example'] }))
      const sync = () => run(process.execPath, [clientCli, 'sync'], { env })
      const entry = (rid, epoch) => ({
        schema: 1, op: 'post', target: rid, profile: 'laptop-codex', repo: 'example/project', lane: 'repo',
        board: proxy.url, epoch, body: JSON.stringify({ channel: 'inbox', id: rid, text: JSON.stringify(todo(rid)) }),
        queuedAt: beforeSummary.toISOString(),
      })
      const snapshot = join(state, 'snapshot.json')
      await writeFile(snapshot, JSON.stringify({ schema: 1, board: proxy.url, epoch: '1', items: [] }))
      if (populated) {
        await writeFile(join(outbox, '1-old.json'), JSON.stringify(entry('old-client', '1')))
        await writeFile(join(outbox, '2-unknown.json'), JSON.stringify(entry('unknown-client', null)))
        await writeFile(join(outbox, 'sent', 'old.json'), JSON.stringify({ ...entry('sent-client', '1'), inboxId: pendingLegacy.id }))
      }
      proxy.requests.length = 0
      await assert.rejects(sync(), /nothing is sent or pulled until the outbox is reconciled/)
      if (populated) {
        // Even without its old snapshot a client still holds an entry with a known old epoch.
        await rename(snapshot, join(state, 'old-snapshot.json'))
        await assert.rejects(sync(), /queued under board epoch 1/)
        await rename(join(state, 'old-snapshot.json'), snapshot)
      }
      const posts = () => proxy.requests.filter(({ method }) => method === 'POST')
      assert.deepEqual(posts(), [])
      const archive = join(state, 'restore-archive')
      await mkdir(archive)
      for (const name of ['outbox', 'snapshot.json']) await rename(join(state, name), join(archive, name))
      await sync()
      assert.equal((await readJson(snapshot)).epoch, epoch)
      assert.deepEqual(posts(), [])
      if (populated) {
        assert.equal((await readJson(join(archive, 'outbox', '2-unknown.json'))).epoch, null)
        assert.equal((await readJson(join(archive, 'outbox', 'sent', 'old.json'))).target, 'sent-client')
      }

      await mkdir(outbox, { recursive: true })
      const fresh = populated ? 'after-populated' : 'after-empty'
      await writeFile(join(outbox, 'fresh.json'), JSON.stringify(entry(fresh, epoch)))
      await sync()
      await writer.pass()
      await sync()
      assert.equal((await openBoard().posted(`app:${fresh}`)).labels.rid, fresh)
      assert.deepEqual(posts().map(({ body }) => JSON.parse(body).id), [fresh])
    })
  }
})
