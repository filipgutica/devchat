// The restore rehearsal. Board, its config, app state, clients, and backups live in one temp dir.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { exportBoard } from '../../src/host/export.ts'
import { setupBoard } from '../../src/host/grants.ts'
import { boardUrl } from '../../src/host/settings.ts'
import { checkApp } from '../../src/host/verify.ts'
import { createApp, listenApp } from '../../src/server/app.ts'
import { cancelInboxSchedules, createBoardPort } from '../../src/server/board-port.ts'
import { createBridge, cutoverFileOf } from '../../src/server/bridge.ts'
import { localDate } from '../../src/shared/delivery.ts'
import { createStateWriter, withDigest } from '../../src/server/writer.ts'
import { boardMarker, intentSchema } from '../../src/shared/layout.ts'
import { createT3Fake, startBoardServer } from '../../src/testing/index.ts'
// The plain Node plugin tests use this loopback proxy in place of Tailscale Serve.
import { startTailnetProxy } from './board-harness.mjs'

const run = promisify(execFile)
const hostCli = fileURLToPath(new URL('../../src/host/cli.ts', import.meta.url))
const clientCli = fileURLToPath(new URL('../../plugin/skills/devchat/scripts/devchat.mjs', import.meta.url))
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const firstLaunch = 'ui-00000000-0000-4000-8000-000000000001'
const laterLaunch = 'ui-00000000-0000-4000-8000-000000000002'
const item = (rid) => ({
  v: 1, rid, kind: 'item', channel: 'work', text: 'Check restored records.', by: 'laptop-codex',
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
  const pendingLegacy = await owner.post('inbox', { id: 'legacy-held', text: JSON.stringify(item('legacy-held')) })
  const pendingMcp = item('mcp-held')
  await owner.post('inbox', { id: 'mcp:mcp-held', ...withDigest({ text: JSON.stringify(intentSchema.parse(pendingMcp)), labels: {} }) })
  const scheduled = await server.tailnet.request('/schedules', {
    method: 'POST', body: { channel: 'inbox', text: JSON.stringify(item('held-schedule')), in: '1h' },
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
  await writerFor().post({ intent: item('post-backup-write'), machine: 'laptop' })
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
  const expectedCutover = { epoch, heads: { work: launchHead, msg: launchHead } }

  const writer = writerFor()
  const app = createApp({
    version: 'dev', openBoard, writerStats: writer.stats,
    mcp: { settings, writer, whois: async () => ({ name: 'laptop', self: false }), hostname: 'example-host' },
  })
  const listen = app.listen.bind(app)
  t.mock.method(app, 'listen', (...args) => {
    assert.deepEqual(JSON.parse(readFileSync(cutoverFileOf(stateFile), 'utf8')), expectedCutover)
    return listen(...args)
  })
  await listenApp({ server: app, port: 0, cutover: bridge.cutover })
  t.after(() => new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve(undefined))))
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

  const proxy = await startTailnetProxy(server.url)
  t.after(proxy.close)
  proxy.app = appInfo
  proxy.mcp = async (_req, body) => {
    const response = await new Promise((resolve, reject) => {
      const call = request(`http://127.0.0.1:${appPort}/mcp`, { method: 'POST', headers: {
        Host: `${settings.host}:${settings.httpsPort}`, 'Content-Type': 'application/json',
        'Tailscale-User-Login': settings.login, 'X-Forwarded-For': '100.64.0.1',
      } }, resolve)
      call.on('error', reject)
      call.end(body)
    })
    let text = ''
    for await (const chunk of response) text += chunk
    return { status: response.statusCode, body: JSON.parse(text) }
  }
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
        board: proxy.url, epoch, contract: 5, body: JSON.stringify({ channel: 'inbox', id: rid, text: JSON.stringify(item(rid)) }),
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
      assert.equal((await openBoard().posted(`app:${fresh}`)).labels.rid, fresh)
      assert.deepEqual(await readJson(cutoverFileOf(stateFile)), expectedCutover)
      assert.deepEqual(posts().map(({ body }) => JSON.parse(body).params.arguments.rid), [fresh])
      if (populated) {
        await writeFile(join(outbox, 'retry.json'), JSON.stringify(entry(pendingMcp.rid, epoch)))
        const { stdout } = await sync()
        assert.match(stdout, /rejected retry\.json: the host refused it: rid/)
        assert.equal((await readJson(join(outbox, 'rejected', 'retry.json'))).target, pendingMcp.rid)
        await assert.rejects(openBoard().posted(`app:${pendingMcp.rid}`), { code: 'post_not_found' })
      }
    })
  }
})

test('A canceled inbox schedule that was already sending cannot apply after the restore cursor', { timeout: 5_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-restore-schedule-'))
  const backend = local({ memory: true })
  const sending = Promise.withResolvers()
  const release = Promise.withResolvers()
  const posted = Promise.withResolvers()
  t.after(async () => {
    release.resolve()
    await backend.close()
    await rm(dir, { recursive: true, force: true })
  })
  const owner = board({ backend, middleware: [async ({ source, next }) => {
    if (source.kind !== 'schedule') return next()
    sending.resolve()
    await release.promise
    await next()
    posted.resolve()
  }] })
  const marker = await owner.post('sys', { id: 'board', text: 'devchat board marker', labels: { epoch: '1' } })
  const schedule = await owner.schedule('inbox', { text: JSON.stringify(item('in-flight')), at: new Date().toISOString() })
  await sending.promise
  await cancelInboxSchedules(createBoardPort(owner))
  const { cursor } = await owner.channel('inbox').messages({ limit: 1 })
  await owner.label(marker.id, { set: { epoch: '2', 'restored-through': cursor } })
  assert.deepEqual((await owner.schedules({ all: true })).map(({ state }) => state), ['canceled'])
  release.resolve()
  await posted.promise

  const [late] = (await owner.channel('inbox').messages({ after: cursor })).messages
  assert.equal(late.schedule.id, schedule.id)
  const writer = createStateWriter({ settings: { allowlist: ['example'], machines: {} }, stateFile: join(dir, 'app-state.json'), openBoard: () => owner })
  await writer.pass()
  await assert.rejects(owner.posted('app:in-flight'), { code: 'post_not_found' })
  const [refused] = (await owner.channel('inbox').messages({ after: cursor })).messages
  assert.equal(refused.labels.refused, 'invalid')
})

test('The runbook stops before replacing live state or retiring a snapshot when a prerequisite fails', async (t) => {
  const doc = await readFile(new URL('../../docs/restore.md', import.meta.url), 'utf8')
  const blocks = [...doc.matchAll(/```sh\n([\s\S]*?)```/g)].map(([, block]) => block)
  const host = blocks.find((block) => block.includes('sudo mv /var/lib/devchat'))
  const backupExport = blocks.find((block) => block.includes('sudo mv "$export_dir" "$backup/board-export"'))
  // The shell function stands in for sudo. All its subcommands stay in this process.
  const prepare = blocks.find((block) => block.includes('sudo mktemp') && block.includes('/var/backups/devchat/pre-restore-'))
  const backup = blocks.find((block) => block.includes('sudo mktemp') && block.includes('/var/backups/devchat/pre-install-'))
  for (const [name, block] of [['backup', backup], ['pre-restore archive', prepare]]) {
    await t.test(`a failed ${name} directory creation stops the block`, async () => {
      await assert.rejects(run('sh', ['-c', `
        sudo() {
          case "$1" in
            install|systemctl) return 0 ;;
            mktemp) return 19 ;;
            *) printf 'unexpected %s\\n' "$1" ;;
          esac
        }
        ${block}
      `]), (error) => {
        assert.equal(error.stdout, '')
        assert.equal(error.code, 19)
        return true
      })
    })
  }
  await t.test('a completed export supplies the archive path to the replacement step', async () => {
    const { stdout } = await run('sh', ['-c', `
      sudo() {
        case "$1 $2 $3" in
          "mktemp -d "*) printf '%s\\n' /mock/pre-restore ;;
          "-u devchat mktemp") printf '%s\\n' /mock/export ;;
          "-u devchat env") printf '%s\\n' exported ;;
          "systemctl stop "*|"mv /mock/export /mock/pre-restore/board-export") return 0 ;;
          *) return 99 ;;
        esac
      }
      ${prepare}
      printf '%s\\n' "$before_restore"
    `])
    assert.equal(stdout, '/mock/pre-restore\n')
  })
  for (const archive of ['', '/missing']) {
    await t.test(`host commands stop with an ${archive ? 'absent' : 'empty'} archive path`, async () => {
      for (const [block, paths] of [[host, { backup: '/backup', before_restore: archive }], [backupExport, { backup: archive }]]) {
        await assert.rejects(run('sh', ['-c', `
          sudo() {
            case "$*" in
              'test -d /missing'|'test -d /missing/board-export') return 19 ;;
              'test '*) return 0 ;;
              *) printf 'unexpected %s\\n' "$1" ;;
            esac
          }
          ${block}
        `], { env: { ...process.env, ...paths } }), (error) => {
          assert.equal(error.stdout, '')
          return true
        })
      }
    })
  }
  await assert.rejects(run('sh', ['-c', 'sudo() { [ "$1" = test ] && return 17; printf "unexpected %s\\n" "$1"; }; backup=/backup; before_restore=/before\n' + host]), (error) => {
    assert.equal(error.stdout, '')
    assert.equal(error.code, 17)
    return true
  })

  const dir = await mkdtemp(join(tmpdir(), 'devchat-restore-client-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = join(dir, 'devchat')
  await mkdir(join(state, 'outbox'), { recursive: true })
  await writeFile(join(state, 'snapshot.json'), '{}')
  const client = blocks.find((block) => block.includes('devchat sync') && block.includes('pre-restore'))
  await assert.rejects(run('sh', ['-c', 'mv() { return 18; }; devchat() { printf "unexpected sync\\n"; };\n' + client], {
    env: { ...process.env, XDG_STATE_HOME: dir },
  }), (error) => {
    assert.equal(error.stdout, '')
    assert.equal(error.code, 18)
    return true
  })
  assert.equal(await readFile(join(state, 'snapshot.json'), 'utf8'), '{}')
})
