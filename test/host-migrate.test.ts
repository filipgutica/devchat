import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { board, type Board } from '@vercel/board'
import { z } from 'zod'
import { setupBoard } from '../src/host/grants.ts'
import { abandonMigration, claimMigration, parsePlannedRecords, parseSourceIds, postSources, recordsDigest, releaseMigration, sourceListDigest, withHostLock } from '../src/host/migrate.ts'
import { migrateSteps, renderScript } from '../src/host/script.ts'
import { startBoardServer } from '../src/testing/index.ts'

const planA = 'a'.repeat(64)
const planB = 'b'.repeat(64)
const [planC, planD, planE, planF, planG] = ['c', 'd', 'e', 'f', '0'].map((digit) => digit.repeat(64)) as [string, string, string, string, string]
/** The client's reads of the source list and a receipt, as fixtures/guide.json pins them. */
const { migration: pinnedReads } = z.object({ migration: z.object({
  sourceList: z.object({ query: z.array(z.string()) }), receipt: z.object({ query: z.array(z.string()) }),
}) }).parse(JSON.parse(readFileSync(new URL('../fixtures/guide.json', import.meta.url), 'utf8')))
/** The receipt's list digest, written from the docs: SHA-256 of the sorted distinct IDs, joined by newlines. */
const digestOf = (ids: readonly string[]) => createHash('sha256').update([...new Set(ids)].sort().join('\n')).digest('hex')
const threadsPage = z.object({ threads: z.array(z.object({ message: z.object({ id: z.string(), text: z.string(), labels: z.record(z.string(), z.string()) }) })) })
const source = (n: number) => `guidance:v1:${n.toString(16).padStart(64, '0')}`
const sources = [1, 2, 3, 4, 5].map(source)
const silent = () => {}
/** The digest an empty records file binds: a plan that posts no record. */
const none = recordsDigest('')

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
  // The client's reads, pinned in guide.json: roots in sys found by their labels, as the tailnet login.
  const sysRoots = async (...labels: string[]) => {
    const query = labels.map((label) => `label=${encodeURIComponent(label)}`).join('&')
    const response = await server.tailnet.request(`/threads?channel=sys&${query}`)
    assert.equal(response.status, 200, response.body)
    return threadsPage.parse(JSON.parse(response.body)).threads.map(({ message }) => message)
  }
  const listed = async () => {
    const roots = await sysRoots(...pinnedReads.sourceList.query)
    assert.ok(roots.length <= 1, 'one source list')
    return roots[0] ? (await owner.thread(roots[0].id)).replies.map(({ text }) => text) : []
  }
  const receiptRoots = (plan: string) => sysRoots(...pinnedReads.receipt.query.map((label) => label.replace('<sha256>', plan)))
  const receipts = async (plan: string) => (await receiptRoots(plan)).map(({ labels }) => labels)

  await t.test('IDs another post already uses do not block the source list or the receipt', async () => {
    // Posts by the same account, elsewhere, under the client IDs release 3's first build used.
    await owner.post('dream', { id: 'migration', text: 'another post' })
    await owner.post('dream', { id: `migration:${source(1)}`, text: 'another post' })
  })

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

  await t.test('sources refuses another plan; release refuses a plan with no sources yet', async () => {
    await assert.rejects(postSources(owner, planB, sources, '', silent), new RegExp(`does not hold this plan: migrating=${planA}`))
    await assert.rejects(releaseMigration(owner, planA, '', silent), new RegExp(`plan ${planA} has no complete source list yet: run migrate sources first`))
    assert.deepEqual(await listed(), [])
    assert.deepEqual(await marker(), { epoch: '1', migrating: planA })
  })

  await t.test('an interrupted sources run: a retry with the same list completes it, a different list is refused before it appends', async () => {
    await assert.rejects(postSources(interrupted(owner, 2), planA, sources, '', silent), /interrupted/)
    assert.deepEqual(await listed(), sources.slice(0, 2))
    // The receipt came first and binds the plan to its list; it is not listed until every source is.
    assert.deepEqual(await receipts(planA), [{ kind: 'migration-receipt', plan: planA, sources: '5', digest: digestOf(sources), records: none }])
    await assert.rejects(releaseMigration(owner, planA, '', silent), /has no complete source list yet/)
    for (const other of [sources.slice(0, 3), [...sources, source(6)]]) {
      await assert.rejects(postSources(owner, planA, other, '', silent), new RegExp(`plan ${planA}'s source list changed: its receipt holds digest ${digestOf(sources)}, this list ${digestOf(other)}`))
    }
    assert.deepEqual(await listed(), sources.slice(0, 2), 'a refused list appends nothing')
    await claimMigration(owner, planA, silent)
    const resumed: string[] = []
    // The same list in another order, with a repeat, is the same list.
    await postSources(owner, planA, [...sources].reverse().concat(sources[0] ?? ''), '', (line) => resumed.push(line))
    assert.deepEqual(resumed, [
      `unchanged: receipt for plan ${planA}`,
      'applied: 3 source ID(s) added to the source list', 'unchanged: 2 source ID(s) already listed',
      `applied: 5 part(s) under plan ${planA}'s receipt (5 source ID(s), 0 record line(s) in all)`,
      `applied: plan ${planA}'s source list is complete`,
    ])
    const rerun: string[] = []
    await postSources(owner, planA, sources, '', (line) => rerun.push(line))
    assert.deepEqual(rerun, [
      `unchanged: receipt for plan ${planA}`, 'unchanged: source list', 'unchanged: 5 source ID(s) already listed',
      `unchanged: plan ${planA}'s receipt parts`, `unchanged: plan ${planA}'s source list is complete`,
    ])
    assert.deepEqual([...await listed()].sort(), [...sources].sort())
    assert.deepEqual(await receipts(planA), [{ kind: 'migration-receipt', plan: planA, sources: '5', digest: digestOf(sources), records: none, listed: '1' }])
  })

  await t.test('the tailnet login cannot post, reply, or label in sys: not the marker, the source list, or a receipt', async () => {
    const markerId = (await owner.posted('board')).id
    const [list] = await sysRoots(...pinnedReads.sourceList.query)
    const [receipt] = await receiptRoots(planA)
    assert.ok(list && receipt)
    const tailnet = server.tailnet.request
    assert.equal((await tailnet('/messages', { method: 'POST', body: { channel: 'sys', text: 'probe', labels: { kind: 'migration-receipt', plan: planB } } })).status, 403)
    assert.equal((await tailnet(`/messages/${markerId}/labels`, { method: 'POST', body: { unset: ['migrating'] } })).status, 403)
    assert.equal((await tailnet(`/messages/${markerId}/labels`, { method: 'POST', body: { set: { migrating: planB } } })).status, 403)
    assert.equal((await tailnet(`/messages/${receipt.id}/labels`, { method: 'POST', body: { set: { done: '1' } } })).status, 403)
    assert.equal((await tailnet('/messages', { method: 'POST', body: { re: list.id, text: source(9) } })).status, 403)
    assert.equal((await marker()).migrating, planA)
  })

  await t.test('release with another hash fails; with this one it completes the receipt and unsets migrating; a rerun changes nothing', async () => {
    await assert.rejects(releaseMigration(owner, planB, '', silent), new RegExp(`another plan holds the board: migrating=${planA}`))
    const released: string[] = []
    await releaseMigration(owner, planA, '', (line) => released.push(line))
    await releaseMigration(owner, planA, '', (line) => released.push(line))
    assert.deepEqual(released, [
      'unchanged: 0 planned record(s) stand on the board', `applied: receipt for plan ${planA} complete`, 'applied: migrating unset on the board marker',
      `unchanged: plan ${planA} is complete and migrating is unset`,
    ])
    assert.deepEqual(await marker(), { epoch: '1' })
    assert.deepEqual(await receipts(planA), [{ kind: 'migration-receipt', plan: planA, sources: '5', digest: digestOf(sources), records: none, listed: '1', done: '1' }])
    await assert.rejects(postSources(owner, planA, sources, '', silent), /does not hold this plan: migrating is unset/)
    await assert.rejects(releaseMigration(owner, planB, '', silent), new RegExp(`plan ${planB} is not complete: it holds no receipt`))
  })

  await t.test('two plans with the same list, and two with an empty one, each get their own receipt', async () => {
    for (const [plan, list] of [[planB, sources], [planC, []], [planD, []]] as const) {
      await claimMigration(owner, plan, silent)
      await postSources(owner, plan, list, '', silent)
      await releaseMigration(owner, plan, '', silent)
    }
    const complete = { kind: 'migration-receipt', records: none, listed: '1', done: '1' }
    assert.deepEqual(await receipts(planB), [{ ...complete, plan: planB, sources: '5', digest: digestOf(sources) }])
    assert.deepEqual(await receipts(planC), [{ ...complete, plan: planC, sources: '0', digest: digestOf([]) }])
    assert.deepEqual(await receipts(planD), [{ ...complete, plan: planD, sources: '0', digest: digestOf([]) }])
    assert.deepEqual([...await listed()].sort(), [...sources].sort())
  })

  await t.test('a list that grows under the same plan is refused, so a receipt never certifies a list it did not see (Critic round 2)', async () => {
    const planH = '1'.repeat(64)
    await claimMigration(owner, planH, silent)
    await postSources(owner, planH, [source(20)], '', silent)
    await assert.rejects(postSources(owner, planH, [source(20), source(21)], '', silent), /source list changed/)
    await releaseMigration(owner, planH, '', silent)
    assert.ok(!(await listed()).includes(source(21)), 'the second list appended nothing')
    assert.deepEqual(await receipts(planH), [{ kind: 'migration-receipt', plan: planH, sources: '1', digest: digestOf([source(20)]), records: none, listed: '1', done: '1' }])
  })

  await t.test('two plans claiming at once: exactly one holds the marker', async () => {
    const results = await Promise.allSettled([claimMigration(board(), planE, silent), claimMigration(board(), planF, silent)])
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1)
    const winner = (await marker()).migrating
    assert.ok(winner === planE || winner === planF)
    await postSources(owner, winner, [], '', silent)
    await releaseMigration(owner, winner, '', silent)
  })

  await t.test('a migrate write refuses any principal but the loopback owner, before it writes', async () => {
    const asLogin: Board = { ...owner, me: async () => ({ ...await owner.me(), principal: `tailscale:user:${login}` }) }
    // Each write starts only once its rejection is awaited: one started early would reject unhandled.
    for (const write of [() => claimMigration(asLogin, planA, silent), () => releaseMigration(asLogin, planA, '', silent), () => postSources(asLogin, planA, sources, '', silent)]) {
      await assert.rejects(write, /devchat-host migrate needs the loopback owner \(the service account\), not tailscale:user:/)
    }
    assert.equal((await marker()).migrating, undefined)
  })

  await t.test('the internal command, as the install runs it: exit codes, stdin, and the host lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'devchat-migrate-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const config = join(dir, 'app.json')
    await writeFile(config, JSON.stringify({ login, host: 'board.example.test', httpsPort: 8443, boardPort: 4100, appPort: 4101, allowlist: [], machines: {} }))
    const cli = fileURLToPath(new URL('../src/host/cli.ts', import.meta.url))
    const lock = join(dir, 'migrate.lock')
    const env = { ...process.env, BOARD_URL: server.url, XDG_CONFIG_HOME: server.configHome }
    const run = (args: string[], input = '') => spawnSync(process.execPath, [cli, 'migrate-board', ...args, '--config', config, '--lock', lock], { input, encoding: 'utf8', env })
    const claimed = run(['claim', '--plan', planG])
    assert.equal(claimed.status, 0, claimed.stderr)
    const refused = run(['claim', '--plan', planA])
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, new RegExp(`error: another plan holds the board: migrating=${planG}`))
    const stdin = (sources: string, records = '') => JSON.stringify({ sources, records })
    const bound = ['--sources-digest', digestOf([source(7)]), '--records-digest', none]
    const bad = run(['sources', '--plan', planG, ...bound], stdin(`${source(7)}\nnot an id\n`))
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /line 2 of the source file is not a Field Guide ID/)
    assert.ok(!(await listed()).includes(source(7)), 'a bad file posts nothing')
    assert.equal(run(['sources', '--plan', planG], stdin(`${source(7)}\n`)).status, 1, 'sources binds a records digest')
    // A stdin cut short is not the files the user's side read: refused before any write, whether it
    // is no longer JSON or holds fewer IDs or records.
    const cut = run(['sources', '--plan', planG, ...bound], stdin(`${source(7)}\n`).slice(0, 40))
    assert.equal(cut.status, 1)
    assert.match(cut.stderr, /JSON/)
    const fewer = run(['sources', '--plan', planG, ...bound], stdin(''))
    assert.equal(fewer.status, 1)
    assert.match(fewer.stderr, new RegExp(`the source IDs on stdin have digest ${digestOf([])}, not ${digestOf([source(7)])}, the list devchat-host read: nothing was written`))
    const otherRecords = `guide/global g-${'7'.repeat(32)} active ${source(7)}\n`
    const unbound = run(['sources', '--plan', planG, ...bound], stdin(`${source(7)}\n`, otherRecords))
    assert.equal(unbound.status, 1)
    assert.match(unbound.stderr, new RegExp(`the records on stdin have digest ${recordsDigest(otherRecords)}, not ${none}, the file devchat-host read: nothing was written`))
    assert.equal(run(['sources', '--plan', planG, '--records-digest', none], stdin(`${source(7)}\n`)).status, 1, 'sources checks its stdin against a digest')
    assert.ok(!(await listed()).includes(source(7)), 'a cut stdin posts nothing')
    assert.equal((await sysThreads(owner)).find(({ labels }) => labels.kind === 'migration-receipt' && labels.plan === planG), undefined, 'a cut stdin posts no receipt')
    const posted = run(['sources', '--plan', planG, ...bound], stdin(`${source(7)}\n`))
    assert.equal(posted.status, 0, posted.stderr)
    assert.match(posted.stdout, /applied: 1 source ID\(s\) added/)
    assert.equal(run(['release', '--plan', planG]).status, 0)
    assert.equal((await marker()).migrating, undefined)

    // While another migrate write holds the host lock, the command waits for it. The plan never
    // completed: a complete plan's claim claims nothing.
    const fresh = '2'.repeat(64)
    let lockedClaim: Promise<unknown[]> = Promise.resolve([])
    await withHostLock(lock, async () => {
      const waiting = spawn(process.execPath, [cli, 'migrate-board', 'claim', '--plan', fresh, '--config', config, '--lock', lock], { env, stdio: 'ignore' })
      t.after(() => waiting.kill())
      lockedClaim = once(waiting, 'exit')
      await new Promise((resolve) => setTimeout(resolve, 1000))
      assert.equal(waiting.exitCode, null, 'the claim ran while the lock was held')
      assert.equal((await marker()).migrating, undefined)
    })
    assert.deepEqual(await lockedClaim, [0, null])
    assert.equal((await marker()).migrating, fresh)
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
  const sourcesA = locked(() => postSources(pausing, planA, sources.slice(0, 1), '', silent)).then(() => events.push('A sources done'), (error: Error) => events.push(`A sources refused: ${error.message}`))
  await reachedReply
  const takeover = locked(() => releaseMigration(owner, planA, '', silent)).then(() => locked(() => claimMigration(owner, planB, silent))).then(() => events.push('B claimed'))
  await new Promise((resolve) => setTimeout(resolve, 200))
  resume()
  await Promise.all([sourcesA, takeover])
  // Two replies: the source in the source list, and the same source under plan A's receipt.
  assert.deepEqual(events, ['A reply while migrating=not B', 'A reply while migrating=not B', 'A sources done', 'B claimed'])
})

/** A separate Node process that takes the host lock through withHostLock, prints `locked`, and keeps it. */
async function lockHolder(t: TestContext, lock: string) {
  const migrate = fileURLToPath(new URL('../src/host/migrate.ts', import.meta.url))
  const writer = spawn(process.execPath, ['--input-type=module', '-e',
    `const { withHostLock } = await import(${JSON.stringify(migrate)}); await withHostLock(${JSON.stringify(lock)}, async () => { console.log('locked'); await new Promise(() => { setInterval(() => {}, 1000) }) })`,
  ], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => writer.kill('SIGKILL'))
  await once(writer.stdout, 'data')
  return writer
}
/** Whether another process could take the lock now, without waiting. */
const lockIsFree = (lock: string) => spawnSync('flock', ['--nonblock', lock, 'true']).status === 0

test('the writer owns the host lock: killing any other process leaves it held, and killing the writer frees it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-lock-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lock = join(dir, 'migrate.lock')
  const writer = await lockHolder(t, lock)
  assert.equal(lockIsFree(lock), false)
  // Every process the writer started, such as a lock helper, is killed: the lock stays.
  spawnSync('pkill', ['-KILL', '-P', String(writer.pid)])
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(writer.exitCode, null, 'the writer still runs')
  assert.equal(lockIsFree(lock), false, 'killing a process other than the writer freed the lock')
  writer.kill('SIGKILL')
  await once(writer, 'exit')
  assert.equal(lockIsFree(lock), true, 'the lock outlived its writer')
})

test('sources finds the source list by its root labels across every page, never a thread whose reply carries them', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', silent)
  const owner = board()
  const tailnet = server.tailnet.request
  // The client's paged read of a thread's replies, as the tailnet login (pinned in guide.json).
  const replyTexts = async (rootId: string) => {
    const texts: string[] = []
    for (let after = rootId; ;) {
      const response = await tailnet(`/messages/${rootId}?after=${after}`)
      assert.equal(response.status, 200, response.body)
      const { replies } = z.object({ replies: z.array(z.object({ id: z.string(), text: z.string() })) }).parse(JSON.parse(response.body))
      if (replies.length === 0) return texts
      texts.push(...replies.map(({ text }) => text))
      after = replies.at(-1)?.id ?? after
    }
  }
  // An older service-account thread whose reply carries the source list's label.
  const decoy = await owner.post('sys', { text: 'another thread' })
  await owner.reply(decoy.id, { text: 'a reply', labels: { kind: 'migration-sources' } })
  await claimMigration(owner, planA, silent)
  const many = Array.from({ length: 120 }, (_, n) => source(1000 + n))
  await postSources(owner, planA, many.slice(0, 60), '', silent)
  await releaseMigration(owner, planA, '', silent)
  const [list] = (await owner.threads({ channel: 'sys', label: { kind: 'migration-sources' } })).threads
    .map(({ message }) => message).filter(({ labels }) => labels.kind === 'migration-sources')
  assert.ok(list)
  // A second, newer root with the same labels, and enough newer threads to push both off the first page.
  await owner.post('sys', { text: 'a newer list', labels: { kind: 'migration-sources' } })
  for (let n = 0; n < 110; n += 1) {
    const thread = await owner.post('sys', { text: `newer thread ${n}` })
    await owner.reply(thread.id, { text: 'a reply', labels: { kind: 'migration-sources' } })
  }
  await claimMigration(owner, planB, silent)
  await postSources(owner, planB, many, '', silent)
  assert.deepEqual(await replyTexts(list.id), many, 'every source lands in the oldest list root')
  assert.deepEqual(await replyTexts(decoy.id), ['a reply'], 'the decoy thread gained nothing')
})

/** A fresh board with the service account set up, as `devchat-host migrate` writes it. */
async function migrateBoard(t: TestContext) {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', silent)
  return board()
}

/** Every root in sys and the replies of each, as the service account reads them. */
async function sysThreads(owner: Board) {
  const { threads } = await owner.threads({ channel: 'sys', limit: 500 })
  return Promise.all(threads.map(async ({ message }) => ({ labels: message.labels, replies: (await owner.thread(message.id)).replies.map(({ text }) => text) })))
}

/**
 * A board whose reads lag its writes: no root in a channel, no reply in a thread. So a writer reads
 * as if an earlier writer's posts were still landing when it read.
 */
function lagging(handle: Board): Board {
  return {
    ...handle,
    threads: async (query) => ({ ...await handle.threads(query), threads: [], older: null }),
    thread: async (id, query) => ({ ...await handle.thread(id, query), replies: [] }),
  }
}

test("a writer that reads before an earlier writer's posts land posts each of them once (Critic round 3)", async (t) => {
  const owner = await migrateBoard(t)
  await claimMigration(owner, planA, silent)
  // The earlier writer posted the receipt, the list, and two sources, then died.
  await assert.rejects(postSources(interrupted(owner, 2), planA, sources, '', silent), /interrupted/)
  await postSources(lagging(owner), planA, sources, '', silent)
  const sys = (await sysThreads(owner)).filter(({ labels }) => labels.kind !== undefined)
  assert.deepEqual(sys.map(({ labels }) => labels.kind).sort(), ['migration-receipt', 'migration-sources'], 'one receipt, one source list')
  assert.deepEqual(sys.find(({ labels }) => labels.kind === 'migration-sources')?.replies.sort(), [...sources].sort(), 'each source once')
  assert.equal(sys.find(({ labels }) => labels.kind === 'migration-receipt')?.labels.listed, '1')
})

test('a post that holds a migrate client ID elsewhere is never adopted: the write is refused and names it (Critic round 3)', async (t) => {
  const kinds = async (owner: Board) => (await sysThreads(owner)).flatMap(({ labels }) => (labels.kind === undefined ? [] : [labels.kind]))
  await t.test('the receipt ID', async (t) => {
    const owner = await migrateBoard(t)
    await claimMigration(owner, planA, silent)
    await owner.post('dream', { id: `migration-receipt:${planA}`, text: 'another post' })
    await assert.rejects(postSources(owner, planA, sources, '', silent),
      new RegExp(`client ID migration-receipt:${planA} is held by another post, not plan ${planA}'s receipt in sys`))
    assert.deepEqual(await kinds(owner), [], 'nothing posted')
  })
  // Board replays a post under a held ID when its channel and text match, whatever its labels: the
  // replayed post is checked the same way, so a stray with the same text is never adopted either.
  await t.test('the source list ID, held by a sys post with the same text and other labels', async (t) => {
    const owner = await migrateBoard(t)
    await claimMigration(owner, planA, silent)
    const stray = await owner.post('sys', { id: `migration-sources:${planA}`, text: 'devchat migration source list', labels: { kind: 'note' } })
    await assert.rejects(postSources(owner, planA, sources, '', silent),
      new RegExp(`client ID migration-sources:${planA} is held by another post, not the source list in sys`))
    assert.deepEqual((await owner.thread(stray.id)).replies, [], 'nothing posted under the stray')
  })
  await t.test('the receipt ID, held by a sys post with the same text and other labels', async (t) => {
    const owner = await migrateBoard(t)
    await claimMigration(owner, planA, silent)
    await owner.post('sys', { id: `migration-receipt:${planA}`, text: 'devchat migration receipt', labels: { kind: 'note' } })
    await assert.rejects(postSources(owner, planA, sources, '', silent),
      new RegExp(`client ID migration-receipt:${planA} is held by another post, not plan ${planA}'s receipt in sys`))
  })
  await t.test("a source's ID", async (t) => {
    const owner = await migrateBoard(t)
    await claimMigration(owner, planA, silent)
    await owner.post('dream', { id: `migration:${planA}:${source(3)}`, text: source(3) })
    await assert.rejects(postSources(owner, planA, sources, '', silent),
      new RegExp(`client ID migration:${planA}:${source(3)} is held by another post, not a reply in the source list`))
    const sys = await sysThreads(owner)
    assert.equal(sys.find(({ labels }) => labels.kind === 'migration-receipt')?.labels.listed, undefined, 'the list is not complete')
  })
  // Deleting a post does not free its ID: Board replays the deleted post, which is never adopted.
  await t.test('the receipt ID, held by a deleted receipt', async (t) => {
    const owner = await migrateBoard(t)
    await claimMigration(owner, planA, silent)
    const receipt = await owner.post('sys', { id: `migration-receipt:${planA}`, text: 'devchat migration receipt',
      labels: { kind: 'migration-receipt', plan: planA, sources: '5', digest: digestOf(sources) } })
    await owner.delete(receipt.id)
    await assert.rejects(postSources(owner, planA, sources, '', silent),
      new RegExp(`client ID migration-receipt:${planA} is held by another post, not plan ${planA}'s receipt in sys$`), 'the refusal offers no fix, since deleting a post does not free its ID')
  })
})

test("the tailnet login cannot post first under a plan's client IDs: Board keys them to the service account (Neon review)", async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', silent)
  const owner = board()
  const tailnetPost = (channel: string, id: string) => server.tailnet.request('/messages', { method: 'POST', body: { channel, id, text: 'a squatter' } })
  await claimMigration(owner, planA, silent)
  // The login reads migrating=<plan> on the marker, and may post in dream and guide/*. The plain
  // client IDs it can post are not the IDs the service account's posts land under.
  for (const [channel, id] of [['dream', `migration-receipt:${planA}`], ['guide/global', `migration-sources:${planA}`], ['dream', `migration:${planA}:${source(1)}`]] as const) {
    const squat = await tailnetPost(channel, id)
    assert.equal(squat.status, 201, `${id}: ${squat.body}`)
  }
  await postSources(owner, planA, sources, '', silent)
  await releaseMigration(owner, planA, '', silent)
  assert.equal((await owner.posted('board')).labels.migrating, undefined)
  // Each post lands under key:<service account>:…, which Board refuses from any other principal.
  const roots = await Promise.all([{ kind: 'migration-receipt', plan: planA }, { kind: 'migration-sources' }].map(async (label) =>
    (await owner.threads({ channel: 'sys', label })).threads.map(({ message }) => message).find(({ labels }) => labels.kind === label.kind)))
  const { principal } = await owner.me()
  for (const root of roots) {
    assert.ok(root, 'the root landed')
    assert.ok(root.thread.startsWith(`key:${principal}:`), root.thread)
    const squat = await tailnetPost('dream', root.thread)
    assert.equal(squat.status, 400, squat.body)
    assert.match(squat.body, /key:… IDs derive from a client's key/)
  }
  assert.equal(roots[0]?.labels.done, '1')
})

test('release with migrating unset requires a receipt with listed=1 as well as done=1 (Critic round 3)', async (t) => {
  const owner = await migrateBoard(t)
  await owner.post('sys', { text: 'devchat migration receipt', labels: { kind: 'migration-receipt', plan: planA, sources: '0', digest: digestOf([]), done: '1' } })
  await assert.rejects(releaseMigration(owner, planA, '', silent), new RegExp(`plan ${planA} is not complete`))
})

test('claim does not claim a plan whose receipt is complete, and abandon lets go without completing it (M2 Critic round 1)', async (t) => {
  const owner = await migrateBoard(t)
  const migrating = async () => (await owner.posted('board')).labels.migrating
  const receipt = async () => (await sysThreads(owner)).find(({ labels }) => labels.kind === 'migration-receipt' && labels.plan === planA)?.labels
  await claimMigration(owner, planA, silent)
  await postSources(owner, planA, [sources[0]!], '', silent)
  const abandoned: string[] = []
  await abandonMigration(owner, planA, (line) => abandoned.push(line))
  assert.deepEqual(abandoned, [`applied: migrating unset on the board marker; plan ${planA} stays incomplete`])
  assert.equal(await migrating(), undefined)
  assert.equal((await receipt())?.done, undefined, 'abandon leaves the receipt incomplete')
  await claimMigration(owner, planA, silent)
  assert.equal(await migrating(), planA, 'an abandoned plan can claim the board again')
  await releaseMigration(owner, planA, '', silent)
  assert.equal((await receipt())?.done, '1')
  const claimed: string[] = []
  await claimMigration(owner, planA, (line) => claimed.push(line))
  assert.deepEqual(claimed, [`unchanged: plan ${planA} is complete; the board marker is not claimed`])
  assert.equal(await migrating(), undefined, 'a complete plan is not claimed again')
  await claimMigration(owner, planB, silent)
  await assert.rejects(abandonMigration(owner, planA, silent), new RegExp(`another plan holds the board: migrating=${planB}`))
  await abandonMigration(owner, planB, silent)
  const again: string[] = []
  await abandonMigration(owner, planB, (line) => again.push(line))
  assert.deepEqual(again, ['unchanged: migrating is unset'])
})

test('release sets done only once each planned record stands as planned; without them it stays claimed (M2 Critic round 1b)', async (t) => {
  const owner = await migrateBoard(t)
  const rid = `g-${'7'.repeat(32)}`
  const recordsFile = `guide/global ${rid} active ${sources[0]}\n`
  const receipt = async () => (await sysThreads(owner)).find(({ labels }) => labels.kind === 'migration-receipt' && labels.plan === planA)?.labels
  await claimMigration(owner, planA, silent)
  await postSources(owner, planA, [], recordsFile, silent)
  await assert.rejects(releaseMigration(owner, planA, recordsFile, silent),
    new RegExp(`plan ${planA} is not complete: 1 of its 1 record\\(s\\) do not stand on the board, such as ${rid} \\(active\\) in guide/global\\. migrating stays set: run devchat migrate apply again to post them`))
  assert.equal((await owner.posted('board')).labels.migrating, planA, 'the board stays claimed')
  assert.equal((await receipt())?.done, undefined)
  const labels = { rid, state: 'candidate', subject: 'pr-review', origin: 'inferred', created: '2026-11-01', 'mig.1': sources[0]! }
  const posted = await owner.post('guide/global', { id: rid, text: 'Run the tests before you open a pull request.', labels })
  await assert.rejects(releaseMigration(owner, planA, recordsFile, silent),
    new RegExp(`stand on the board in another state or without their sources, such as ${rid} in guide/global \\(planned active, mapping ${sources[0]}\\)\\. A rerun cannot change that: let go with devchat-host migrate abandon --plan ${planA}, then plan its sources again`), 'another state is not the planned one')
  await owner.label(posted.id, { set: { state: 'active', act: '1' } })
  const lines: string[] = []
  await releaseMigration(owner, planA, recordsFile, (line) => lines.push(line))
  assert.deepEqual(lines.slice(0, 2), ['unchanged: 1 planned record(s) stand on the board', `applied: receipt for plan ${planA} complete`])
  assert.equal((await receipt())?.done, '1')
  assert.equal((await owner.posted('board')).labels.migrating, undefined)
})

test('sources binds the records file to the receipt: release refuses any other file, an empty or cut one included, and stays claimed (M2 Critic round 2, Must 1)', async (t) => {
  const owner = await migrateBoard(t)
  const rid = `g-${'7'.repeat(32)}`
  const recordsFile = `guide/global ${rid} active ${sources[0]}\n`
  await claimMigration(owner, planA, silent)
  await postSources(owner, planA, [], recordsFile, silent)
  const receipt = async () => (await sysThreads(owner)).find(({ labels }) => labels.kind === 'migration-receipt' && labels.plan === planA)?.labels
  assert.equal((await receipt())?.records, recordsDigest(recordsFile))
  await assert.rejects(postSources(owner, planA, [], '', silent), new RegExp(`plan ${planA}'s records changed: its receipt binds records ${recordsDigest(recordsFile)}, this file ${none}\\. Nothing was written: run devchat migrate apply again, which resumes with the records file the receipt binds`), 'a rerun cannot bind fewer records')
  // An empty file, as a release by hand without the records, or a stdin that hit EOF, brings.
  for (const other of ['', `guide/global ${rid} active ${sources[0]}`, `guide/global ${rid} active ${sources[0]}\n`.replace('active', 'candidate')]) {
    await assert.rejects(releaseMigration(owner, planA, other, silent),
      new RegExp(`plan ${planA}'s receipt binds records ${recordsDigest(recordsFile)}, and this file is ${recordsDigest(other)}: release takes the records file apply wrote`))
  }
  assert.equal((await owner.posted('board')).labels.migrating, planA, 'the board stays claimed')
  assert.equal((await receipt())?.done, undefined)
})

test('release finds a record by the app\'s lookup: a younger root, or an older root that is not a valid record, is not the record (M2 Critic round 2, Must 2)', async (t) => {
  const owner = await migrateBoard(t)
  const rid = `g-${'8'.repeat(32)}`
  const recordsFile = `guide/global ${rid} active ${sources[0]}\n`
  await claimMigration(owner, planA, silent)
  await postSources(owner, planA, [], recordsFile, silent)
  const labels = { rid, subject: 'pr-review', origin: 'inferred', created: '2026-11-01' }
  // The oldest root with the rid is the record: it is a candidate, so a younger active root does not count.
  await owner.post('guide/global', { text: 'Run the tests before you open a pull request.', labels: { ...labels, state: 'candidate', 'mig.1': sources[0]! } })
  await owner.post('guide/global', { text: 'Run the tests before you open a pull request.', labels: { ...labels, state: 'active', act: '1', 'mig.1': sources[0]! } })
  await assert.rejects(releaseMigration(owner, planA, recordsFile, silent), /stand on the board in another state or without their sources/)
  await abandonMigration(owner, planA, silent)
  // A root that is not a valid record (no subject) is never the record, however old.
  const otherRid = `g-${'9'.repeat(32)}`
  const second = `guide/global ${otherRid} active ${sources[1]}\n`
  await claimMigration(owner, planB, silent)
  await postSources(owner, planB, [], second, silent)
  await owner.post('guide/global', { text: 'Run the tests before you open a pull request.', labels: { rid: otherRid, state: 'active', act: '1', origin: 'inferred', created: '2026-11-01', 'mig.1': sources[1]! } })
  await assert.rejects(releaseMigration(owner, planB, second, silent), /1 of its 1 record\(s\) do not stand on the board/)
  // A valid active root without the plan's source is not the planned record either.
  await owner.post('guide/global', { text: 'Run the tests before you open a pull request.', labels: { ...labels, rid: otherRid, state: 'active', act: '1' } })
  await assert.rejects(releaseMigration(owner, planB, second, silent), new RegExp(`such as ${otherRid} in guide/global \\(planned active, mapping ${sources[1]}\\)`))
})

test('parsePlannedRecords takes one <guide channel> <g-rid> <active|candidate> <source>... per line and refuses the whole file on any other line', () => {
  const rid = `g-${'7'.repeat(32)}`
  assert.deepEqual(parsePlannedRecords(`guide/global ${rid} active ${sources[0]}\nguide/gh/example-owner/tools ${rid} candidate ${sources[1]} ${sources[2]}\n`), [
    { channel: 'guide/global', rid, state: 'active', sources: [sources[0]] },
    { channel: 'guide/gh/example-owner/tools', rid, state: 'candidate', sources: [sources[1], sources[2]] },
  ])
  assert.deepEqual(parsePlannedRecords(''), [])
  for (const bad of [`guide/global ${rid} retired ${sources[0]}`, `todos ${rid} active ${sources[0]}`, `guide/global g-1 active ${sources[0]}`,
    `guide/global ${rid} active`, `guide/global ${rid} active extra`, `guide/global  ${rid} active ${sources[0]}`, `guide/global ${rid} active ${sources[0]} `]) {
    assert.throws(() => parsePlannedRecords(`guide/global ${rid} active ${sources[0]}\n${bad}\n`), (error: Error) => error.message.startsWith('line 2 of the record file'))
  }
})

test('devchat-host migrate release refuses, before sudo, without the plan\'s records, and abandon takes none', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-release-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../src/host/cli.ts', import.meta.url))
  const run = (args: string[]) => spawnSync(process.execPath, [cli, 'migrate', ...args, '--dry-run'], { encoding: 'utf8' })
  const bare = run(['release', '--plan', planA])
  assert.equal(bare.status, 1)
  assert.match(bare.stderr, /--file goes with sources and release, and only with them: devchat migrate apply runs both; to let go of the board, run migrate abandon/)
  assert.doesNotMatch(bare.stdout, /will run these steps as root/, 'nothing reaches sudo')
  const file = join(dir, 'records')
  await writeFile(file, `guide/global g-${'7'.repeat(32)} active ${sources[0]}\n`)
  const withFile = run(['release', '--plan', planA, '--file', file])
  assert.equal(withFile.status, 0, withFile.stderr)
  assert.match(withFile.stdout, /^1 planned record\(s\) in /m)
  await writeFile(file, 'not a record\n')
  const bad = run(['release', '--plan', planA, '--file', file])
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /line 1 of the record file is not/)
  assert.equal(run(['abandon', '--plan', planA, '--file', file]).status, 1, 'abandon takes no file')
  assert.equal(run(['abandon', '--plan', planA]).status, 0)
})

test('devchat-host migrate sources binds the records file\'s digest in the root script, capabilities answers without sudo, and usage names each step\'s files (M2 Critic round 2)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-sources-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../src/host/cli.ts', import.meta.url))
  const host = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
  const ids = join(dir, 'ids')
  const records = join(dir, 'records')
  await writeFile(ids, `${sources[0]}\n`)
  const text = `guide/global g-${'7'.repeat(32)} active ${sources[1]}\n`
  await writeFile(records, text)
  const bound = host(['migrate', 'sources', '--plan', planA, '--file', ids, '--records', records, '--dry-run'])
  assert.equal(bound.status, 0, bound.stderr)
  assert.match(bound.stdout, /^1 planned record\(s\) in /m)
  assert.ok(bound.stdout.includes(`migrate-board sources --config /etc/devchat/app.json --plan ${planA} --sources-digest ${digestOf([sources[0]!])} --records-digest ${recordsDigest(text)})`), 'the root script passes the list\'s digest and binds the records file\'s')
  const unbound = host(['migrate', 'sources', '--plan', planA, '--file', ids, '--dry-run'])
  assert.equal(unbound.status, 1)
  assert.match(unbound.stderr, /--records goes with sources, and only with it/)
  assert.doesNotMatch(unbound.stdout, /will run these steps as root/, 'nothing reaches sudo')
  assert.equal(host(['migrate', 'release', '--plan', planA, '--file', records, '--records', records, '--dry-run']).status, 1, 'release takes the records as its --file')
  assert.throws(() => migrateSteps({ action: 'sources', plan: planA }), /takes the source list's and the records file's digests/)
  assert.throws(() => migrateSteps({ action: 'sources', plan: planA, digests: { sources: planA, records: `${planA}; rm -rf /` } }), /takes the source list's and the records file's digests/)
  assert.throws(() => migrateSteps({ action: 'release', plan: planA, digests: { sources: planA, records: planA } }), /takes the source list's and the records file's digests/)
  const capabilities = host(['migrate', 'capabilities'])
  assert.equal(capabilities.status, 0, capabilities.stderr)
  assert.equal(capabilities.stdout, 'migrate 3\n')
  const usage = host(['--help']).stdout
  assert.match(usage, /release --plan <sha256> --file <records>/)
  assert.match(usage, /abandon --plan <sha256>/)
  assert.match(usage, /sources --plan <sha256> --file <ids> --records <records>/)
})

test('sources publishes the plan\'s own source IDs and records lines under its receipt; the tailnet rebuilds both digests from them, as guide.json pins it (M3 round 1)', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', silent)
  const owner = board()
  const { example } = z.object({ migration: z.object({ receipt: z.object({ parts: z.object({ example: z.object({
    sources: z.array(z.string()), digest: z.string(), records: z.array(z.string()), recordsDigest: z.string(),
  }) }) }) }) }).parse(JSON.parse(readFileSync(new URL('../fixtures/guide.json', import.meta.url), 'utf8'))).migration.receipt.parts
  const recordsFile = example.records.map((line) => `${line}\n`).join('')
  const reply = z.object({ id: z.string(), text: z.string(), labels: z.record(z.string(), z.string()), deleted: z.boolean().optional(), by: z.object({ principal: z.string() }) })
  // The client's read, as the tailnet login: the receipt's replies page by page, its own author's only.
  const parts = async (plan: string) => {
    const response = await server.tailnet.request(`/threads?channel=sys&label=${encodeURIComponent('kind=migration-receipt')}&label=${encodeURIComponent(`plan=${plan}`)}`)
    const root = z.object({ threads: z.array(z.object({ message: z.object({ id: z.string(), labels: z.record(z.string(), z.string()), by: z.object({ principal: z.string() }) }) })) })
      .parse(JSON.parse(response.body)).threads[0]!.message
    const replies: z.infer<typeof reply>[] = []
    for (let after = root.id; ;) {
      const page = z.object({ replies: z.array(reply) }).parse(JSON.parse((await server.tailnet.request(`/messages/${root.id}?after=${after}`)).body))
      if (page.replies.length === 0) break
      replies.push(...page.replies)
      after = page.replies.at(-1)!.id
    }
    const own = replies.filter((message) => message.by.principal === root.by.principal && !message.deleted)
    const lines = own.filter(({ labels }) => labels.part === 'record').sort((a, b) => Number(a.labels.line) - Number(b.labels.line)).map(({ text }) => `${text}\n`).join('')
    return { labels: root.labels, sources: sourceListDigest(own.filter(({ labels }) => labels.part === 'source').map(({ text }) => text)), records: recordsDigest(lines) }
  }

  await claimMigration(owner, planA, silent)
  // A records file must end in a newline, and each line must fit in one post: refused before any write.
  await assert.rejects(postSources(owner, planA, example.sources, recordsFile.slice(0, -1), silent), /must end with a newline/)
  const long = `guide/global g-${'7'.repeat(32)} active ${Array.from({ length: 140 }, (_, n) => source(n + 1)).join(' ')}\n`
  await assert.rejects(postSources(owner, planA, example.sources, long, silent), /line 1 of the record file is longer than a board post \(10000 characters\): nothing was written/)
  assert.deepEqual((await sysThreads(owner)).filter(({ labels }) => labels.kind !== undefined), [], 'a refused file writes nothing')
  // Interrupted after the source list and one part: the receipt is not listed, and a rerun posts the rest once.
  await assert.rejects(postSources(interrupted(owner, example.sources.length + 1), planA, example.sources, recordsFile, silent), /interrupted/)
  assert.equal((await parts(planA)).labels.listed, undefined, 'listed=1 waits for every part')
  const lines: string[] = []
  await postSources(owner, planA, example.sources, recordsFile, (line) => lines.push(line))
  assert.ok(lines.includes(`applied: 4 part(s) under plan ${planA}'s receipt (3 source ID(s), 2 record line(s) in all)`), lines.join('\n'))
  const read = await parts(planA)
  assert.equal(read.labels.listed, '1')
  assert.deepEqual({ sources: read.sources, records: read.records }, { sources: example.digest, records: example.recordsDigest }, 'the parts rebuild the fixture\'s digests')
  assert.deepEqual({ sources: read.labels.digest, records: read.labels.records }, { sources: example.digest, records: example.recordsDigest }, 'and the receipt binds the same')
  const receiptThread = (await sysThreads(owner)).find(({ labels }) => labels.kind === 'migration-receipt')
  assert.equal(receiptThread?.replies.length, example.sources.length + example.records.length, 'each part once')
})
