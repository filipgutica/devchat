import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { board, type Board } from '@vercel/board'
import { setupBoard } from '../src/host/grants.ts'
import { claimMigration, migrationRoot, parseSourceIds, postSources, releaseMigration, sourceReplyId, withHostLock } from '../src/host/migrate.ts'
import { migrateSteps, renderScript } from '../src/host/script.ts'
import { startBoardServer } from '../src/testing/index.ts'

const planA = 'a'.repeat(64)
const planB = 'b'.repeat(64)
const source = (n: number) => `guidance:v1:${n.toString(16).padStart(64, '0')}`
const sources = [1, 2, 3, 4, 5].map(source)
const silent = () => {}

/** Board whose `reply` throws after `limit` replies, as an apply that dies part way. */
function interrupted(handle: Board, limit: number): Board {
  let replies = 0
  return {
    ...handle,
    reply: async (id, input) => {
      if (replies >= limit) throw new Error('interrupted')
      replies += 1
      return handle.reply(id, input)
    },
  }
}

test('parseSourceIds takes one Field Guide ID per line and refuses the whole file on any other line', () => {
  assert.deepEqual(parseSourceIds(`${sources.join('\n')}\n`), sources)
  assert.deepEqual(parseSourceIds(''), [])
  for (const bad of [`${sources[0]}\n\n`, `${sources[0]}\nsecret text`, ` ${sources[0]}`, `${sources[0]}\r\n`, 'g-0123']) {
    assert.throws(() => parseSourceIds(bad), /is not a Field Guide ID/, JSON.stringify(bad))
  }
  // The refusal names a line number, never the line.
  assert.throws(() => parseSourceIds(`${sources[0]}\nsecret text`), (error: Error) => error.message.startsWith('line 2 ') && !error.message.includes('secret'))
})

test('migrate against vb serve: claim, sources, and release as the service account', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  const login = 'user@example.com'
  await setupBoard(board(), login, silent)
  const owner = board()
  const marker = async () => (await owner.posted('board')).labels
  const listed = async () => {
    const root = await owner.posted(migrationRoot.id)
    return (await owner.thread(root.id)).replies.map(({ text }) => text)
  }

  await t.test('claim with one hash twice succeeds; with another hash it fails and changes nothing', async () => {
    const first: string[] = []
    await claimMigration(owner, planA, (line) => first.push(line))
    assert.deepEqual(first, [`applied: migrating=${planA} on the board marker`])
    const again: string[] = []
    await claimMigration(owner, planA, (line) => again.push(line))
    assert.deepEqual(again, [`unchanged: migrating=${planA} on the board marker`])
    await assert.rejects(claimMigration(owner, planB, silent), new RegExp(`another plan holds the board: migrating=${planA}`))
    assert.deepEqual(await marker(), { epoch: '1', migrating: planA })
  })

  await t.test('sources refuses another plan, and a bad line posts nothing', async () => {
    await assert.rejects(postSources(owner, planB, sources, silent), new RegExp(`does not hold this plan: migrating=${planA}`))
    await assert.rejects(owner.posted(migrationRoot.id), /no post of yours/)
  })

  await t.test('an interrupted sources run resumes under the same claim, and a rerun posts nothing new', async () => {
    await assert.rejects(postSources(interrupted(owner, 2), planA, sources, silent), /interrupted/)
    assert.deepEqual(await listed(), sources.slice(0, 2))
    await claimMigration(owner, planA, silent)
    const resumed: string[] = []
    await postSources(owner, planA, sources, (line) => resumed.push(line))
    assert.deepEqual(resumed, ['applied: 3 source ID(s) added to the source list', 'unchanged: 2 source ID(s) already listed'])
    const rerun: string[] = []
    await postSources(owner, planA, sources, (line) => rerun.push(line))
    assert.deepEqual(rerun, ['unchanged: source list', 'unchanged: 5 source ID(s) already listed'])
    assert.deepEqual(await listed(), sources)
    const root = await owner.posted(migrationRoot.id)
    assert.equal(root.channel, 'sys')
    assert.equal((await owner.posted(sourceReplyId(sources[0] ?? ''))).text, sources[0])
  })

  await t.test('the tailnet login cannot post, reply, or label in sys: not the marker, not the source list', async () => {
    const markerId = (await owner.posted('board')).id
    const rootId = (await owner.posted(migrationRoot.id)).id
    const tailnet = server.tailnet.request
    assert.equal((await tailnet('/messages', { method: 'POST', body: { channel: 'sys', text: 'probe' } })).status, 403)
    assert.equal((await tailnet(`/messages/${markerId}/labels`, { method: 'POST', body: { unset: ['migrating'] } })).status, 403)
    assert.equal((await tailnet(`/messages/${markerId}/labels`, { method: 'POST', body: { set: { migrating: planB } } })).status, 403)
    assert.equal((await tailnet('/messages', { method: 'POST', body: { re: rootId, id: sourceReplyId(source(9)), text: source(9) } })).status, 403)
    assert.equal((await marker()).migrating, planA)
  })

  await t.test('release with another hash fails; with this one it unsets migrating, and again is a no-op; epoch stays', async () => {
    await assert.rejects(releaseMigration(owner, planB, silent), new RegExp(`another plan holds the board: migrating=${planA}`))
    const released: string[] = []
    await releaseMigration(owner, planA, (line) => released.push(line))
    await releaseMigration(owner, planA, (line) => released.push(line))
    assert.deepEqual(released, ['applied: migrating unset on the board marker', 'unchanged: migrating is unset on the board marker'])
    assert.deepEqual(await marker(), { epoch: '1' })
    await assert.rejects(postSources(owner, planA, sources, silent), /does not hold this plan: migrating is unset/)
  })

  await t.test('two plans claiming at once: exactly one holds the marker', async () => {
    const results = await Promise.allSettled([claimMigration(board(), planA, silent), claimMigration(board(), planB, silent)])
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1)
    const winner = (await marker()).migrating
    assert.ok(winner === planA || winner === planB)
    await releaseMigration(owner, winner, silent)
  })

  await t.test('a migrate write refuses any principal but the loopback owner, before it writes', async () => {
    const asLogin: Board = { ...owner, me: async () => ({ ...await owner.me(), principal: `tailscale:user:${login}` }) }
    for (const write of [claimMigration(asLogin, planA, silent), releaseMigration(asLogin, planA, silent), postSources(asLogin, planA, sources, silent)]) {
      await assert.rejects(write, /board setup needs the loopback owner/)
    }
    assert.equal((await marker()).migrating, undefined)
  })

  await t.test('the internal command, as the install runs it: exit codes and stdin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'devchat-migrate-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const config = join(dir, 'app.json')
    await writeFile(config, JSON.stringify({ login, host: 'board.example.test', httpsPort: 8443, boardPort: 4100, appPort: 4101, allowlist: [], machines: {} }))
    const cli = fileURLToPath(new URL('../src/host/cli.ts', import.meta.url))
    let lockedClaim: Promise<unknown[]> = Promise.resolve([])
    const run = (args: string[], input = '') => spawnSync(process.execPath, [cli, 'migrate-board', ...args, '--config', config, '--lock', join(dir, 'migrate.lock')], {
      input, encoding: 'utf8', env: { ...process.env, BOARD_URL: server.url, XDG_CONFIG_HOME: server.configHome },
    })
    const claimed = run(['claim', '--plan', planB])
    assert.equal(claimed.status, 0, claimed.stderr)
    const refused = run(['claim', '--plan', planA])
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, new RegExp(`error: another plan holds the board: migrating=${planB}`))
    const bad = run(['sources', '--plan', planB], `${source(7)}\nnot an id\n`)
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /line 2 of the source file is not a Field Guide ID/)
    assert.deepEqual(await listed(), sources)
    const posted = run(['sources', '--plan', planB], `${source(7)}\n`)
    assert.equal(posted.status, 0, posted.stderr)
    assert.match(posted.stdout, /applied: 1 source ID\(s\) added/)
    assert.equal(run(['release', '--plan', planB]).status, 0)
    assert.equal((await marker()).migrating, undefined)

    // While another migrate write holds the host lock, the command waits for it.
    await withHostLock(join(dir, 'migrate.lock'), async () => {
      const waiting = spawn(process.execPath, [cli, 'migrate-board', 'claim', '--plan', planB, '--config', config, '--lock', join(dir, 'migrate.lock')], {
        env: { ...process.env, BOARD_URL: server.url, XDG_CONFIG_HOME: server.configHome }, stdio: 'ignore',
      })
      t.after(() => waiting.kill())
      const exited = once(waiting, 'exit')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      assert.equal(waiting.exitCode, null, 'the claim ran while the lock was held')
      assert.equal((await marker()).migrating, undefined)
      lockedClaim = exited
    })
    assert.deepEqual(await lockedClaim, [0, null])
    assert.equal((await marker()).migrating, planB)
    assert.equal(run(['release', '--plan', planB]).status, 0)
  })
})

test('migrateSteps runs one sys write as the service account, from the root-owned install, and only with a plan hash', () => {
  const script = renderScript(migrateSteps({ action: 'claim', plan: planA }))
  assert.match(script, /"\$\{AS_DEVCHAT\[@\]\}" \/opt\/devchat\/bin\/node \S+\/dist\/host\/cli\.js migrate-board claim --config \/etc\/devchat\/app\.json --plan a{64}\)/)
  assert.match(script, /safe_path \/opt\/devchat\/bin\/node/)
  assert.throws(() => migrateSteps({ action: 'claim', plan: `${planA}; rm -rf /` }), /SHA-256/)
  const checked = spawnSync('bash', ['-n', '-c', script])
  assert.equal(checked.status, 0, checked.stderr.toString())
})

test('an old plan cannot append sources after a new plan takes the board (Critic round 1 interleaving)', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', silent)
  const owner = board()
  const dir = await mkdtemp(join(tmpdir(), 'devchat-lock-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const locked = <T>(task: () => Promise<T>) => withHostLock(join(dir, 'migrate.lock'), task)
  await claimMigration(owner, planA, silent)

  // Plan A's sources pauses before its first reply.
  let paused!: () => void
  const reachedReply = new Promise<void>((resolve) => { paused = resolve })
  let resume!: () => void
  const gate = new Promise<void>((resolve) => { resume = resolve })
  const events: string[] = []
  const pausing: Board = { ...owner, reply: async (id, input) => {
    paused()
    await gate
    const reply = await owner.reply(id, input)
    events.push(`A reply while migrating=${(await owner.posted('board')).labels.migrating === planB ? 'B' : 'not B'}`)
    return reply
  } }
  const sourcesA = locked(() => postSources(pausing, planA, sources.slice(0, 1), silent)).then(() => events.push('A sources done'), (error: Error) => events.push(`A sources refused: ${error.message}`))
  await reachedReply
  const takeover = locked(() => releaseMigration(owner, planA, silent)).then(() => locked(() => claimMigration(owner, planB, silent))).then(() => events.push('B claimed'))
  await new Promise((resolve) => setTimeout(resolve, 200))
  resume()
  await Promise.all([sourcesA, takeover])
  assert.deepEqual(events, ['A reply while migrating=not B', 'A sources done', 'B claimed'])
})
