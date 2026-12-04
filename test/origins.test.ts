import { seedLegacyTodo } from '../src/testing/legacy-todo.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createOriginFill, launchFallbackTitle, launchTitle, titleLabel } from '../src/server/origins.ts'
import { createStateWriter, withDigest } from '../src/server/writer.ts'
import { boardMarker, type Intent } from '../src/shared/layout.ts'
import { createMemoryBoard, createT3Fake } from '../src/testing/index.ts'

const agent = { v: 1, by: 'laptop-claude' } as const
type OriginIntent = Extract<Intent, { kind: 'todo' | 'work' }>

/** A board in memory with the state writer, a T3 fake, and the origin fill over them; `laptop` maps to `env-laptop`, and `machines` adds more. */
async function startHost(t: TestContext, machines: Record<string, string> = {}) {
  const { handle, close } = createMemoryBoard()
  t.after(close)
  const dir = await mkdtemp(join(tmpdir(), 'devchat-origins-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const map: Record<string, string> = { laptop: 'env-laptop', ...machines }
  await handle.post(boardMarker.channel, { id: boardMarker.id, text: 'devchat board marker', labels: { epoch: '1' } })
  const writer = createStateWriter({ settings: { allowlist: ['example'], machines: map }, stateFile: join(dir, 'app-state.json'), openBoard: () => handle })
  const fake = createT3Fake()
  const fill = createOriginFill({ t3: fake.port, openBoard: () => handle, readsPerRun: 3, machines: map })
  const submit = async (...intents: OriginIntent[]) => {
    for (const intent of intents) {
      assert.ok(intent.machine && Object.hasOwn(map, intent.machine))
      if (intent.kind === 'todo') await seedLegacyTodo({ board: handle, todo: intent, env: map[intent.machine]!, verified: true })
      else {
        const decision = await writer.post({ intent, machine: intent.machine })
        assert.ok('applied' in decision)
      }
    }
  }
  // Seed earlier roots that recorded a thread before its machine appeared in the map.
  const legacy = ({ rid, machine, thread }: { rid: string; machine: string; thread: string }) =>
    handle.post('work', { id: `app:${rid}`, ...withDigest({ text: 'Work to do.', labels: { rid, by: agent.by, machine, thread, status: 'open' } }) })
  const labels = async (rid: string) => (await handle.posted(`app:${rid}`)).labels
  return { handle, writer, fake, fill, submit, legacy, labels }
}

test('A root with env and thread gets its title and T3\'s harness once, read in its env; one with no env or no thread is not read', async (t) => {
  const host = await startHost(t)
  host.fake.addThread({ threadId: 'thread-a', title: 'Fix the export', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  host.fake.addThread({ threadId: 'thread-b', title: 'Plan the hub', providerInstanceId: 'claudeAgent', environmentId: 'env-laptop' })
  host.fake.addThread({ threadId: 'thread-c', title: 'Odd provider', providerInstanceId: 'opencode', environmentId: 'env-laptop' })
  await host.submit(
    // The client claims Claude Code; T3 runs the thread under Codex, and T3 wins.
    { ...agent, rid: 'work-a', kind: 'work', channel: 'work', text: 'A.', repo: 'example/project', machine: 'laptop', harness: 'claude', thread: 'thread-a' },
    { ...agent, rid: 'todo-b', kind: 'todo', channel: 'todos', text: 'B.', machine: 'laptop', thread: 'thread-b' },
    { ...agent, rid: 'work-c', kind: 'work', channel: 'work', text: 'C.', machine: 'laptop', harness: 'codex', thread: 'thread-c' },
    // A CLI session: no thread.
    { ...agent, rid: 'work-e', kind: 'work', channel: 'work', text: 'E.', machine: 'laptop', harness: 'claude' },
  )
  // Off the machine map: no env, so no machine to read the thread on.
  await host.legacy({ rid: 'work-d', machine: 'desktop', thread: 'thread-a' })
  await host.fill.run()
  assert.deepEqual(await host.labels('work-a').then(({ title, harness }) => [title, harness]), ['Fix the export', 'codex'])
  assert.deepEqual(await host.labels('todo-b').then(({ title, harness }) => [title, harness]), ['Plan the hub', 'claude'])
  // A provider devchat does not know reads as T3 Code (plan §2.1).
  assert.deepEqual(await host.labels('work-c').then(({ title, harness }) => [title, harness]), ['Odd provider', 't3'])
  assert.deepEqual(await host.labels('work-d').then(({ title, env }) => [title, env]), [undefined, undefined])
  assert.deepEqual(await host.labels('work-e').then(({ title, harness }) => [title, harness]), [undefined, 'claude'])
  assert.deepEqual(host.fake.targets.map(({ threadId, environmentId }) => [threadId, environmentId]).sort(), [
    ['thread-a', 'env-laptop'], ['thread-b', 'env-laptop'], ['thread-c', 'env-laptop'],
  ])
  // Written once: a later run reads nothing, and a later rename in T3 does not reach the label in H2a.
  host.fake.addThread({ threadId: 'thread-a', title: 'Renamed', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  await host.fill.run()
  assert.equal(host.fake.calls.read, 3)
  assert.equal((await host.labels('work-a')).title, 'Fix the export')
})

test('A root with machine and thread but no env, as one from before the machine map, gets its title read in the env the map names, ignoring case; env stays unwritten', async (t) => {
  const host = await startHost(t)
  host.fake.addThread({ threadId: 'thread-a', title: 'Plan the nightly backup', providerInstanceId: 'claudeAgent', environmentId: 'env-laptop' })
  await host.legacy({ rid: 'work-a', machine: 'LAPTOP', thread: 'thread-a' })
  assert.equal((await host.labels('work-a')).env, undefined)
  await host.fill.run()
  assert.deepEqual(host.fake.targets.map(({ threadId, environmentId }) => [threadId, environmentId]), [['thread-a', 'env-laptop']])
  assert.deepEqual(await host.labels('work-a').then(({ title, harness, env }) => [title, harness, env]), ['Plan the nightly backup', 'claude', undefined])
})

test('A client\'s replay of its work intent after the fill changed harness and set title is still a replay, not a reused rid', async (t) => {
  const host = await startHost(t)
  host.fake.addThread({ threadId: 'thread-a', title: 'Fix the export', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  const work = { ...agent, rid: 'work-a', kind: 'work', channel: 'work', text: 'A.', repo: 'example/project', machine: 'laptop', harness: 'claude', thread: 'thread-a' } as const
  await host.submit(work)
  await host.fill.run()
  assert.equal((await host.labels('work-a')).harness, 'codex')
  await host.handle.post('inbox', { id: 'replay-1', text: JSON.stringify(work) })
  await host.writer.pass()
  assert.equal((await host.handle.posted('replay-1')).labels.refused, undefined)
  assert.deepEqual(await host.labels('work-a').then(({ title, harness }) => [title, harness]), ['Fix the export', 'codex'])
})

test('A thread T3 says is gone is skipped for the process, a timeout is read again, and a lost token ends the run with nothing written', async (t) => {
  const host = await startHost(t)
  host.fake.addThread({ threadId: 'thread-b', title: 'Later', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  await host.submit({ ...agent, rid: 'work-b', kind: 'work', channel: 'work', text: 'B.', machine: 'laptop', thread: 'thread-b' })
  host.fake.failNext({ kind: 'timeout' })
  await host.fill.run()
  assert.equal((await host.labels('work-b')).title, undefined, 'the timeout wrote nothing')
  await host.fill.run()
  assert.equal((await host.labels('work-b')).title, 'Later', 'read again on the next run')
  assert.equal(host.fake.calls.read, 2)

  await host.submit({ ...agent, rid: 'work-a', kind: 'work', channel: 'work', text: 'A.', machine: 'laptop', thread: 'thread-gone' })
  await host.fill.run()
  await host.fill.run()
  assert.equal(host.fake.calls.read, 3, 'T3 said thread-gone is gone: never read again in this process')

  await host.submit({ ...agent, rid: 'work-c', kind: 'work', channel: 'work', text: 'C.', machine: 'laptop', thread: 'thread-b' })
  host.fake.failAll('not-connected')
  await host.fill.run()
  assert.equal((await host.labels('work-c')).title, undefined)
  host.fake.failAll(null)
  await host.fill.run()
  assert.equal((await host.labels('work-c')).title, 'Later')
})

test('Roots whose reads keep failing cannot spend every run\'s reads: the next run reads the roots tried least recently first', async (t) => {
  const host = await startHost(t, { workstation: 'env-workstation' })
  // Todos come first in Board's order, so a run that only kept that order would read them every time.
  for (let n = 0; n < 3; n += 1) host.fake.addThread({ threadId: `thread-${n}`, title: `Item ${n}`, providerInstanceId: 'codex', environmentId: 'env-laptop' })
  host.fake.addThread({ threadId: 'thread-w', title: 'On the workstation', providerInstanceId: 'codex', environmentId: 'env-workstation' })
  await host.submit(
    ...[0, 1, 2].map((n): OriginIntent => ({ ...agent, rid: `todo-${n}`, kind: 'todo', channel: 'todos', text: `${n}.`, machine: 'laptop', thread: `thread-${n}` })),
    { ...agent, rid: 'work-w', kind: 'work', channel: 'work', text: 'W.', machine: 'workstation', thread: 'thread-w' },
  )
  // Answered errors that do not say the thread is gone, so each todo is read again later.
  host.fake.failNext({ kind: 'definite' }, { kind: 'definite' }, { kind: 'definite' })
  await host.fill.run()
  assert.equal((await host.labels('work-w')).title, undefined, 'the first run spent its 3 reads on the todos')
  // This run reads work-w first, then two todos, which fail again.
  host.fake.failNext({ kind: 'ok' }, { kind: 'definite' }, { kind: 'definite' })
  await host.fill.run()
  assert.equal((await host.labels('work-w')).title, 'On the workstation', 'the root never tried is read first')
  await host.fill.run()
  for (let n = 0; n < 3; n += 1) assert.equal((await host.labels(`todo-${n}`)).title, `Item ${n}`, 'read again on a later run')
})

test('A read that times out skips the other roots in its env for the rest of the run, so a machine that is off costs one timeout', async (t) => {
  const host = await startHost(t, { workstation: 'env-workstation' })
  for (let n = 0; n < 3; n += 1) host.fake.addThread({ threadId: `thread-${n}`, title: `Item ${n}`, providerInstanceId: 'codex', environmentId: 'env-laptop' })
  host.fake.addThread({ threadId: 'thread-w', title: 'On the workstation', providerInstanceId: 'codex', environmentId: 'env-workstation' })
  await host.submit(
    ...[0, 1, 2].map((n): OriginIntent => ({ ...agent, rid: `todo-${n}`, kind: 'todo', channel: 'todos', text: `${n}.`, machine: 'laptop', thread: `thread-${n}` })),
    { ...agent, rid: 'work-w', kind: 'work', channel: 'work', text: 'W.', machine: 'workstation', thread: 'thread-w' },
  )
  host.fake.failNext({ kind: 'timeout' })
  await host.fill.run()
  assert.deepEqual(host.fake.targets.map(({ environmentId }) => environmentId), ['env-laptop', 'env-workstation'], 'one laptop read, then the workstation\'s')
  assert.equal((await host.labels('work-w')).title, 'On the workstation')
  await host.fill.run()
  for (let n = 0; n < 3; n += 1) assert.equal((await host.labels(`todo-${n}`)).title, `Item ${n}`, 'read again on the next run')
})

test('One run reads at most readsPerRun roots; the rest wait for the next', async (t) => {
  const host = await startHost(t)
  const intents: OriginIntent[] = []
  for (let n = 0; n < 5; n += 1) {
    host.fake.addThread({ threadId: `thread-${n}`, title: `Item ${n}`, providerInstanceId: 'codex', environmentId: 'env-laptop' })
    intents.push({ ...agent, rid: `work-${n}`, kind: 'work', channel: 'work', text: `${n}.`, machine: 'laptop', thread: `thread-${n}` })
  }
  await host.submit(...intents)
  await host.fill.run()
  assert.equal(host.fake.calls.read, 3)
  await host.fill.run()
  assert.equal(host.fake.calls.read, 5)
  for (let n = 0; n < 5; n += 1) assert.equal((await host.labels(`work-${n}`)).title, `Item ${n}`)
})

test('A title becomes a label value: control characters and runs of space as one space, no lone surrogate, at most 256 units cut between code points; the guard holds one', () => {
  assert.equal(titleLabel('  Fix\tthe\n\nexport \u0000 now  '), 'Fix the export now')
  assert.equal(titleLabel('a\uD800b'), 'ab')
  assert.equal(titleLabel('\u0001\u0002 '), null)
  const long = `${'x'.repeat(255)}😀tail`
  assert.equal(titleLabel(long), 'x'.repeat(255), 'the emoji would pass 256 units, so the cut comes before it')
  assert.equal(titleLabel('y'.repeat(300))?.length, 256)
  assert.equal(titleLabel('Rotate api_key=abc123 today'), null)
  assert.equal(titleLabel('Read /home/someone/notes'), null)
  // The guard holds the whole title, though the cut leaves out what it holds.
  assert.equal(titleLabel(`${'x'.repeat(250)} api_key=abc123`), null)
})

test('A title the guard holds writes neither label, and the root is not read again', async (t) => {
  const host = await startHost(t)
  host.fake.addThread({ threadId: 'thread-a', title: 'Use password: hunter2', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  await host.submit({ ...agent, rid: 'work-a', kind: 'work', channel: 'work', text: 'A.', machine: 'laptop', harness: 'claude', thread: 'thread-a' })
  await host.fill.run()
  await host.fill.run()
  assert.deepEqual(await host.labels('work-a').then(({ title, harness }) => [title, harness]), [undefined, 'claude'])
  assert.equal(host.fake.calls.read, 1)
})

test('Before the fill, the same rid with another harness is a reused rid, not a replay', async (t) => {
  const host = await startHost(t)
  const work = { ...agent, rid: 'work-a', kind: 'work', channel: 'work', text: 'A.', repo: 'example/project', machine: 'laptop', harness: 'claude', thread: 'thread-a' } as const
  await host.submit(work)
  await host.handle.post('inbox', { id: 'reuse-1', text: JSON.stringify({ ...work, harness: 'codex' }) })
  await host.writer.pass()
  assert.equal((await host.handle.posted('reuse-1')).labels.refused, 'rid')
  assert.equal((await host.labels('work-a')).harness, 'claude')
})

test('launchTitle: the first line with text, without its Markdown mark, cut at 80 characters between code points; the fallback when the guard refuses it or nothing is left', () => {
  assert.equal(launchTitle('\n  ## Fix the flaky push test  \nIt fails one run in ten.'), 'Fix the flaky push test')
  assert.equal(launchTitle('- Rotate the key'), 'Rotate the key')
  const long = `${'😀'.repeat(50)}${'a'.repeat(50)}`
  const cut = launchTitle(long)
  assert.equal(Array.from(cut).length, 80)
  assert.ok(cut.endsWith('…'))
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), false, 'no lone surrogate at the cut')
  assert.equal(launchTitle('Use api_key=<secret> to deploy.\nThen check.'), launchFallbackTitle)
  assert.equal(launchTitle('#\n\n'), launchFallbackTitle)
})

test('the origin fill writes the attaching event, then repairs a crash before projection without rereading T3', async (t) => {
  const host = await startHost(t, { desktop: 'env-desktop' })
  const item = { ...agent, kind: 'item', channel: 'work', rid: 'item-a', text: 'Plan the export.', harness: 'claude' } as const
  await host.writer.post({ intent: item, machine: 'desktop' })
  const start = { ...agent, kind: 'start', rid: 'start-a', root: item.rid, thread: 'thread-a', harness: 'claude' } as const
  assert.ok('applied' in await host.writer.post({ intent: start, machine: 'laptop' }))
  const before = await host.labels(item.rid)
  const parent = (await host.handle.posted('app:item-a')).id
  host.fake.addThread({ threadId: 'thread-a', title: 'Fix the export', providerInstanceId: 'codex', environmentId: 'env-laptop' })
  const label: typeof host.handle.label = async (id, change) => {
    if (id === parent) throw new Error('crash before projection')
    return host.handle.label(id, change)
  }
  const fill = createOriginFill({ t3: host.fake.port, openBoard: () => ({ ...host.handle, label }), serialize: host.writer.serialize })
  await assert.rejects(fill.run(), /crash before projection/)
  assert.equal((await host.labels(start.rid)).title, 'Fix the export')
  assert.deepEqual(await host.labels(item.rid), before)
  await host.fill.run()
  assert.equal(host.fake.calls.read, 1)
  assert.deepEqual(await host.labels(item.rid), { ...before, 'att.title': 'Fix the export', 'att.harness': 'codex' })
  assert.ok('applied' in await host.writer.post({ intent: start, machine: 'laptop' }))
})
