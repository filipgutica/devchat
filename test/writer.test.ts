import { seedLegacyTodo } from '../src/testing/legacy-todo.ts'
import { groupOf } from '../src/shared/items.ts'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { test, type TestContext } from 'node:test'
import { board, BoardError, type Board, type MessageView } from '@vercel/board'
import { z } from 'zod'
import { setupBoard } from '../src/host/grants.ts'
import { appInfo } from '../src/host/verify.ts'
import { createApp } from '../src/server/app.ts'
import { foldState, foldVersion, isStateLabel } from '../src/server/fold.ts'
import { createStateWriter } from '../src/server/writer.ts'
import { appMarker, boardMarker, intentSchema, refusalReasons, type Intent, type UserPostWrite } from '../src/shared/layout.ts'
import { createMemoryBoard, deliveryRecord, startBoardServer } from '../src/testing/index.ts'
import { sha256, withoutDigest } from './digest.ts'
import { foldFixture } from './fold-fixture.ts'

type Labels = Record<string, string>
type WriteCall = { method: 'post' | 'reply' | 'label'; id: string | undefined }

/**
 * A real `vb serve` with devchat's grants and board marker, a state writer for it, and the agent's
 * and user's sides: agents post intents in `inbox` as the tailnet login; `userReply` stands in for
 * the UI route (D4), which writes `by=user` posts as the owner.
 */
async function startHost(t: TestContext, { machines = {}, allowlist = ['Example'] }: { machines?: Labels; allowlist?: string[] } = {}) {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', () => {})
  const dir = await mkdtemp(join(tmpdir(), 'devchat-writer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'app-state.json')
  const settings = { allowlist, machines }
  const owner = board()

  /** A writer, as a fresh app process would run it; `crash` decides, after each write, whether the process dies there. */
  const writer = (crash?: (call: WriteCall) => boolean) => createStateWriter({
    settings,
    stateFile,
    ...(crash ? { openBoard: () => crashing(board(), crash) } : {}),
  })
  const submit = async (intent: object | string, id?: string) => {
    const text = typeof intent === 'string' ? intent : JSON.stringify(intent)
    const clientId = id ?? (typeof intent === 'object' && 'rid' in intent ? String(intent.rid) : undefined)
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: 'inbox', text, ...(clientId ? { id: clientId } : {}) } })
    assert.equal(response.status, 201, response.body)
    return (JSON.parse(response.body) as { message: { id: string } }).message.id
  }
  /** The app's canonical post for `rid` without its `digest`, or null. */
  const canonical = async (rid: string) => {
    try {
      return withoutDigest(await owner.posted(`app:${rid}`))
    } catch (error) {
      if (error instanceof BoardError && error.code === 'post_not_found') return null
      throw error
    }
  }
  const rootLabels = async (rid: string) => withoutDigest(await owner.posted(`app:${rid}`)).labels
  /** A user's root, as the UI route writes it. */
  const userRoot = async (channel: string, labels: Labels, text: string) => {
    await owner.post(channel, { id: `app:${labels.rid}`, text, labels: { by: 'user', ...labels } })
  }
  const userReply = async (root: string, labels: Labels, text = 'From the user.') => {
    const target = await owner.posted(`app:${root}`)
    await owner.reply(target.id, { id: `app:${labels.rid}`, text, labels: { by: 'user', kind: 'answer', ...labels } })
  }
  const messages = async (channel: string) => {
    const all: MessageView[] = []
    for (let page = await owner.channel(channel).messages({ after: '0' }); page.messages.length > 0;
      page = await owner.channel(channel).messages({ after: page.cursor })) all.push(...page.messages)
    return all
  }
  const applied = async () => (await owner.posted(appMarker.id)).labels.applied
  return { server, owner, stateFile, writer, submit, canonical, rootLabels, userRoot, userReply, messages, applied }
}

/** Board whose canonical post or reply with client ID `id` fails with `error` before it is written. */
function failing(handle: Board, id: string, error: BoardError): Board {
  const fail = (input: string | { id?: string }) => typeof input !== 'string' && input.id === id
  return {
    ...handle,
    post: (channel, input) => (fail(input) ? Promise.reject(error) : handle.post(channel, input)),
    reply: (target, input) => (fail(input) ? Promise.reject(error) : handle.reply(target, input)),
  }
}

/** Board with every `post`, `reply`, and `label` counted; `crash` true after a write throws, as a process dying right after it. */
function crashing(handle: Board, crash: (call: WriteCall) => boolean): Board {
  const after = async <T>(call: WriteCall, write: Promise<T>) => {
    const result = await write
    if (crash(call)) throw new Error(`crash after ${call.method} ${call.id ?? ''}`)
    return result
  }
  return {
    ...handle,
    post: (channel, input) => after({ method: 'post', id: typeof input === 'string' ? undefined : input.id }, handle.post(channel, input)),
    reply: (id, input) => after({ method: 'reply', id: typeof input === 'string' ? undefined : input.id }, handle.reply(id, input)),
    label: (id, change) => after({ method: 'label', id }, handle.label(id, change)),
  }
}

const base = { v: 1, by: 'laptop-claude' } as const
const work = (rid: string, extra: object = {}) => ({ ...base, rid, kind: 'work', channel: 'work', text: `Goal ${rid}.`, repo: 'example/project', ...extra })

/** The intent an agent sends for a fixture post: the fixture is the canonical post it yields. */
function intentFor(channel: 'todos' | 'work' | 'msg', { text, labels }: { text: string; labels: Labels }, root: string): Intent {
  const { rid, by, re, kind, block, repo, dest, item } = labels
  assert.ok(rid && by)
  const pr = Object.entries(labels).find(([key]) => key.startsWith('pr.'))?.[1]
  const reply = { v: 1 as const, rid, by, root, ...(re ? { re } : {}) }
  switch (kind) {
    case undefined:
    case 'summary':
      if (channel === 'msg') return { v: 1, rid, by, kind: 'msg', channel, text, ...(repo ? { repo } : {}), ...(kind ? { summary: 1 } : {}) }
      return channel === 'work'
        ? { v: 1, rid, by, kind: item === '1' ? 'item' : 'work', channel, text, ...(repo ? { repo } : {}) }
        : { v: 1, rid, by, kind: 'todo', channel, text, ...(repo ? { repo } : {}) }
    case 'start': return { v: 1, rid, by, root, kind }
    case 'queue': return { v: 1, rid, by, root, kind, text: '', ...(dest ? { dest } : {}) }
    case 'note': return { ...reply, kind, text, ...(pr ? { pr } : {}) }
    case 'ask': return { ...reply, kind, text, ...(block === '1' ? { block: 1 } : {}) }
    case 'done': case 'drop': return { ...reply, kind, text: '' }
    default: throw new Error(`no intent yields kind=${kind}`)
  }
}

/** The UI write the user makes for a fixture post: the fixture is the canonical post it yields. */
function userWriteFor(channel: 'todos' | 'work' | 'msg', { text, labels }: { text: string; labels: Labels }, root: string): UserPostWrite {
  const { rid, kind, re, react, repo } = labels
  assert.ok(rid)
  if (rid === root) return { kind: labels.item === '1' ? 'item' : ({ todos: 'todo', work: 'work', msg: 'msg' } as const)[channel], rid, text, ...(repo ? { repo } : {}) }
  if (react === 'up' || react === 'down') return { kind: 'react', rid, root, re: re ?? root, react }
  if (kind === 'answer') return { kind, rid, root, text, ...(re ? { re } : {}) }
  if (kind === 'comment') return { kind, rid, root, text }
  if (kind === 'edit' && labels.base) return { kind, rid, root, text, base: labels.base }
  if (kind === 'done' || kind === 'start' || kind === 'reopen') return { kind, rid, root }
  throw new Error(`no UI write yields kind=${kind}`)
}

for (const { name, channel, steps } of foldFixture) {
  test(`state writer: ${name}, each post through ingest (fixtures/fold.json: every §2 row, the pending guard, a user reply sets ask=answered and turn, a reply reopens, an ask without block on a blocked item sets status=open)`, async (t) => {
    const host = await startHost(t)
    const writer = host.writer()
    const rootRid = steps[0]?.post.labels.rid
    assert.ok(rootRid)
    for (const [index, { post, rootLabels, group, refused }] of steps.entries()) {
      if (post.labels.kind === 'launch') {
        const { rid, machine, project, model, env, repo, fwd, title } = post.labels
        assert.ok(rid && machine && project && model && env && repo && fwd && title)
        const result = await writer.launch({ kind: 'launch', rid, item: rootRid, machine, project, model }, async () => ({ env, repo }))
        assert.ok(!('refused' in result))
        const request = await host.owner.posted('app:' + rid)
        await host.owner.label(request.id, { set: { fwd, title } })
      } else if (post.labels.by === 'user') {
        const result = await writer.writeUser(userWriteFor(channel, post, rootRid))
        if (refused) {
          assert.deepEqual(result, { refused })
          assert.equal(await host.canonical(post.labels.rid!), null)
          assert.deepEqual(await host.rootLabels(rootRid), rootLabels)
          continue
        }
        assert.ok(!('refused' in result), `step ${index + 1} refused: ${JSON.stringify(result)}`)
      } else {
        const intent = intentFor(channel, post, rootRid)
        if (intent.kind === 'todo') await seedLegacyTodo({ board: host.owner, todo: intent })
        else await host.submit(intent)
      }
      await writer.pass()
      assert.deepEqual(await host.rootLabels(rootRid), rootLabels, `after step ${index + 1} (${post.labels.kind ?? 'root'}`
        + ` by ${post.labels.by}${post.labels.block ? ', block' : ''}${post.labels.re ? `, re=${post.labels.re}` : ''}): ${post.text}`)
      if (group) assert.equal(groupOf(await host.rootLabels(rootRid)), group)
      // Every post is stored as the fixture has it, also one the pending guard keeps from changing the root.
      const stored = (await host.canonical(post.labels.rid ?? ''))?.labels ?? {}
      assert.deepEqual(index === 0 ? Object.fromEntries(Object.entries(stored).filter(([key]) => !isStateLabel(key))) : stored, post.labels)
      // The app's own posts carry the digest of the text it wrote, the user's through the UI route too.
      assert.equal((await host.owner.posted(`app:${post.labels.rid}`)).labels.digest, sha256(post.text))
    }
    assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.refused), [])
  })
}

test('Ingest: kind=answer, by=user, a state field, a non-allowlisted repo, a missing root, a message root or queue from a worker, a malformed ack, and a reaction get refused=<reason> and write nothing', async (t) => {
  const host = await startHost(t)
  const writer = host.writer()
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'A note.' })
  // A user message root, as the UI route (D4) writes it.
  await host.owner.post('msg', { id: 'app:msg-1', text: 'For the coordinator.', labels: { rid: 'msg-1', by: 'user' } })
  await writer.pass()
  const before = { work: (await host.messages('work')).length, todos: (await host.messages('todos')).length, msg: (await host.messages('msg')).length }

  const refusals: [string, object | string][] = [
    ['invalid', { ...base, rid: 'r-answer', kind: 'answer', root: 'work-1', text: 'Yes.' }],
    ['invalid', { ...base, rid: 'r-user', kind: 'note', root: 'work-1', text: 'Hi.', by: 'user' }],
    ['invalid', { ...work('r-status'), status: 'done' }],
    ['invalid', { ...base, rid: 'r-env', kind: 'todo', channel: 'todos', text: 'X.', env: 'e1' }],
    ['repo', work('r-repo', { repo: 'someone-else/project' })],
    ['repo', work('r-repo-shape', { repo: 'example/project/nested' })],
    ['root', { ...base, rid: 'r-missing', kind: 'note', root: 'work-404', text: 'Hi.' }],
    ['root', { ...base, rid: 'r-reply-target', kind: 'note', root: 'note-1', text: 'Hi.' }],
    ['profile', { ...base, rid: 'r-msg', kind: 'msg', channel: 'msg', text: 'Hi.' }],
    ['profile', { ...base, rid: 'r-queue', kind: 'queue', root: 'msg-1', text: '' }],
    ['invalid', { ...base, rid: 'r-ack', kind: 'ack', root: 'work-1', text: '' }],
    ['invalid', { ...base, rid: 'r-react', kind: 'react', root: 'work-1', re: 'note-1', react: 'up', text: '' }],
    ['pr', { ...base, rid: 'r-pr', kind: 'note', root: 'work-1', text: 'PR.', pr: 'https://example.com/issues/3' }],
    ['profile', { ...base, rid: 'r-profile', kind: 'note', root: 'msg-1', text: 'Picked up.' }],
    ['json', 'not json'],
    ['invalid', `{"v":1,"rid":"r-nul","kind":"todo","channel":"todos","text":"a\\u0000b","by":"laptop-claude"}`],
    ['invalid', `{"v":1,"rid":"r-surrogate","kind":"todo","channel":"todos","text":"a\\ud800b","by":"laptop-claude"}`],
    ['invalid', { ...base, rid: 'r-pr-newline', kind: 'note', root: 'work-1', text: 'PR.', pr: 'https://example.com/pu\nll/1' }],
  ]
  const ids = new Map<string, string>()
  for (const [index, [, intent]] of refusals.entries()) ids.set(String(index), await host.submit(intent, `refused-${index}`))
  // An intent is a root: a reply in inbox is refused too.
  const inboxRoot = ids.get('0')
  assert.ok(inboxRoot)
  const reply = await host.server.tailnet.request(`/messages`, { method: 'POST', body: { re: inboxRoot, text: JSON.stringify(work('r-inbox-reply')) } })
  assert.equal(reply.status, 201, reply.body)
  await writer.pass()

  const inbox = await host.messages('inbox')
  const refusedOf = (id: string | undefined) => inbox.find((message) => message.id === id)?.labels.refused
  for (const [index, [reason, intent]] of refusals.entries()) {
    assert.equal(refusedOf(ids.get(String(index))), reason, JSON.stringify(intent))
    if (typeof intent === 'object' && 'rid' in intent) assert.equal(await host.canonical(String(intent.rid)), null)
  }
  assert.equal(refusedOf((JSON.parse(reply.body) as { message: { id: string } }).message.id), 'reply')
  assert.equal(await host.canonical('r-inbox-reply'), null)
  assert.deepEqual({ work: (await host.messages('work')).length, todos: (await host.messages('todos')).length, msg: (await host.messages('msg')).length }, before)
  assert.equal(await host.applied(), inbox.at(-1)?.id)
})

test('Ingest: an agent resolve without re is refused while a reply is pending, and nothing is written', async (t) => {
  const host = await startHost(t)
  const writer = host.writer()
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Proceed?', block: 1 })
  await writer.pass()
  await host.userReply('work-1', { rid: 'answer-1', re: 'ask-1' })
  assert.equal((await host.rootLabels('work-1')).ask, 'open', 'the committed answer has not been projected')
  const without = await host.submit({ ...base, rid: 'done-1', kind: 'done', root: 'work-1', text: '' })
  const stale = await host.submit({ ...base, rid: 'drop-1', kind: 'drop', root: 'work-1', text: '', re: 'ask-1' })
  await writer.pass()

  const inbox = await host.messages('inbox')
  assert.equal(inbox.find(({ id }) => id === without)?.labels.refused, 'pending')
  assert.equal(inbox.find(({ id }) => id === stale)?.labels.refused, 'pending')
  assert.equal(await host.canonical('done-1'), null)
  assert.equal(await host.canonical('drop-1'), null)
  assert.deepEqual(await host.rootLabels('work-1'),
    { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'blocked', ask: 'answered', turn: 'answer-1' })

  await host.submit({ ...base, rid: 'done-2', kind: 'done', root: 'work-1', text: '', re: 'answer-1' })
  await writer.pass()
  assert.deepEqual(await host.rootLabels('work-1'), { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'done' })
})

test('Ingest checks all submitted strings before promoting a direct inbox intent', async (t) => {
  const host = await startHost(t)
  const guarded = [
    work('work-guarded-text', { text: 'Use api_key=example.' }),
    work('work-guarded-profile', { by: '/home/example/notes' }),
    { ...base, rid: 'ack-guarded-thread', kind: 'ack', by: 'coordinator',
      delivery: 'delivery-missing', nonce: '0'.repeat(32), thread: '/home/example/notes' },
  ]
  for (const intent of guarded) await host.submit(intent)
  await host.writer().pass()
  const raw = (await host.messages('inbox')).filter(({ labels }) => labels.applied === undefined)
  assert.deepEqual(raw.map(({ text, labels }) => [JSON.parse(text), labels.refused]), guarded.map((intent) => [intent, 'guard']))
  assert.deepEqual(await host.messages('work'), [])
})

test('Ingest checks every structured repo reference in new writes and accepts a bare issue in the filing repo', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-local-issue', { issue: '#12' }))
  const candidates: [string, { rid: string } & Record<string, unknown>][] = [
    ['repo', work('work-foreign-issue', { issue: 'elsewhere/project#12' })],
    ['repo', work('work-foreign-url', { issue: 'https://github.com/elsewhere/project/issues/12' })],
    ['invalid', work('work-invalid-issue', { issue: 'https://example.com/example/project/issues/12' })],
    ['repo', { ...base, kind: 'note', rid: 'note-foreign-pr', root: 'work-local-issue', text: 'Review.', pr: 'https://github.com/elsewhere/project/pull/1' }],
    ['pr', { ...base, kind: 'note', rid: 'note-not-github', root: 'work-local-issue', text: 'Review.', pr: 'https://example.com/example/project/pull/1' }],
  ]
  const ids = new Map<string, string>()
  for (const [, intent] of candidates) ids.set(intent.rid, await host.submit(intent))
  await host.writer().pass()
  const all = await host.messages('inbox')
  for (const [reason, intent] of candidates) {
    assert.equal(all.find(({ id }) => id === ids.get(intent.rid))?.labels.refused, reason, intent.rid)
    assert.equal(await host.canonical(intent.rid), null)
  }
  assert.equal((await host.rootLabels('work-local-issue')).issue, '#12')
})

test('MCP: a restarted writer applies a receipt committed before the pass exactly once', async (t) => {
  const host = await startHost(t, { machines: { laptop: 'env-laptop' } })
  const intent = intentSchema.parse(work('work-durable', { machine: 'laptop', thread: 'thread-1' }))
  const attempt = { intent, machine: 'laptop' }
  await assert.rejects(host.writer(({ method, id }) => method === 'post' && id === 'mcp:work-durable').post(attempt), /crash/)
  assert.equal(await host.canonical(intent.rid), null)
  const restarted = host.writer()
  await restarted.pass()
  assert.deepEqual((await restarted.post(attempt)), {
    rid: intent.rid, applied: true, inbox: (await host.owner.posted('mcp:work-durable')).id,
  })
  assert.equal((await host.rootLabels(intent.rid)).mv, '1')
  assert.equal((await host.rootLabels(intent.rid)).thread, 'thread-1')
  assert.equal((await host.messages('work')).length, 1)
})

test('MCP: a canonical reply with a resolved mention replays after the receipt survives a restart', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-mention'))
  await host.writer().pass()
  const root = await host.owner.posted('app:work-mention')
  const intent = intentSchema.parse({ ...base, rid: 'ask-mention', root: 'work-mention', kind: 'ask', text: 'Ask @user to confirm.', block: 1 })
  assert.equal(intent.kind, 'ask')
  const canonical = await host.owner.reply(root.id, { id: 'app:ask-mention', text: intent.text, labels: {
    rid: intent.rid, by: intent.by, kind: 'ask', block: '1', digest: sha256(intent.text),
  } })
  assert.notEqual(canonical.text, intent.text, 'Board resolved the mention')
  assert.equal((await host.rootLabels('work-mention')).status, 'open')
  const attempt = { intent, machine: 'laptop' }
  await assert.rejects(host.writer(({ method, id }) => method === 'post' && id === 'mcp:ask-mention').post(attempt), /crash/)
  const receipt = await host.owner.posted('mcp:ask-mention')
  assert.deepEqual(await host.writer().post(attempt), { rid: intent.rid, inbox: receipt.id, applied: true })
  assert.equal((await host.rootLabels('work-mention')).status, 'blocked')
  assert.deepEqual((await host.owner.thread(root.id)).replies.map(({ id }) => id), [canonical.id])
})

test('MCP: a pending receipt resumes after the ingress guard on restart', async (t) => {
  // The guard checks client submissions. A trusted name supplied by the host can match a guard pattern.
  const machine = 'sk-' + 'x'.repeat(20)
  const host = await startHost(t, { machines: { [machine]: 'env-laptop' } })
  const intent = intentSchema.parse(work('work-guard-checked'))
  const attempt = { intent, machine }
  await assert.rejects(host.writer(({ method, id }) => method === 'post' && id === 'mcp:work-guard-checked').post(attempt), /crash/)
  const receipt = await host.owner.posted('mcp:work-guard-checked')
  assert.deepEqual(await host.writer().post(attempt), { rid: intent.rid, inbox: receipt.id, applied: true })
  assert.equal((await host.rootLabels(intent.rid)).mv, '1')
})

test('MCP: a pending receipt is checked against the allowlist when the restarted writer ingests it', async (t) => {
  const allowlist = ['example']
  const host = await startHost(t, { allowlist })
  const intent = intentSchema.parse(work('work-pending-policy'))
  const attempt = { intent, machine: 'laptop' }
  await assert.rejects(host.writer(({ method, id }) => method === 'post' && id === 'mcp:work-pending-policy').post(attempt), /crash/)
  allowlist.pop()
  const restarted = host.writer()
  const denied = await restarted.post(attempt)
  assert.deepEqual(denied, { rid: intent.rid, inbox: (await host.owner.posted('mcp:work-pending-policy')).id, refused: 'repo' })
  assert.equal(await host.canonical(intent.rid), null)
})

test('Ingest reads inbox in log order across pages, and applied names the last inbox post handled', async (t) => {
  const host = await startHost(t)
  const writer = host.writer()
  await writer.pass()
  // A root and its replies in one batch, after more than one page of messages.
  for (let index = 0; index < 55; index += 1) {
    await host.submit({ ...base, rid: `filler-${index}`, kind: 'msg', channel: 'msg', by: 'coordinator', text: `Filler ${index}.` })
  }
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Proceed?', block: 1 })
  const last = await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Proceeding.', pr: 'https://github.com/example/project/pull/7' })
  await writer.pass()

  assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.refused), [])
  assert.equal((await host.messages('msg')).length, 55)
  assert.deepEqual(await host.rootLabels('work-1'),
    { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'open', 'pr.7': 'https://github.com/example/project/pull/7' })
  assert.equal(await host.applied(), last)
})

test('Ingest: an intent ingested twice posts once, also from a replay of the whole inbox', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  const note = { ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Once.' }
  await host.submit(note)
  await host.writer().pass()
  // The same intent again under another client ID, then a replay from an older cursor.
  await host.submit(note, 'note-1-again')
  await host.writer().pass()
  await host.owner.label((await host.owner.posted(appMarker.id)).id, { unset: ['applied'] })
  await rm(host.stateFile)
  await host.writer().pass()

  const work1 = await host.owner.posted('app:work-1')
  assert.equal((await host.owner.thread(work1.id)).replies.length, 1)
  assert.equal((await host.messages('work')).length, 2)
  assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.refused), [])
})

test('Ingest: a resolve applied before a crash, with a user reply written before applied moved, is not refused on replay', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Proceed?' })
  await host.writer().pass()
  await host.userReply('work-1', { rid: 'answer-1', re: 'ask-1' })
  const resolve = await host.submit({ ...base, rid: 'done-1', kind: 'done', root: 'work-1', text: '', re: 'answer-1' })
  await assert.rejects(host.writer(({ method, id }) => method === 'reply' && id === 'app:done-1').pass(), /crash/)
  await host.userReply('work-1', { rid: 'answer-2' })

  await host.writer().pass()
  const inbox = await host.messages('inbox')
  assert.equal(inbox.find(({ id }) => id === resolve)?.labels.refused, undefined)
  assert.equal(await host.applied(), resolve)
  assert.deepEqual(await host.rootLabels('work-1'),
    { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'open', ask: 'answered', turn: 'answer-2' })
})

test('Ingest: an intent whose text has an @handle replays after a crash, though Board stored the mention resolved; another text with its rid is refused', async (t) => {
  const host = await startHost(t)
  // The tailnet login's first post makes it a Board actor with the handle `user`, after Board read
  // that post's text: the intent keeps `@user`, and the canonical post stores the resolved mention.
  const text = 'Review with @user.'
  const todo = await host.submit({ ...base, rid: 'todo-1', kind: 'item', channel: 'work', text })
  await assert.rejects(host.writer(({ method, id }) => method === 'post' && id === 'app:todo-1').pass(), /crash/)
  const stored = await host.owner.posted('app:todo-1')
  assert.notEqual(stored.text, text, 'Board resolved the mention')
  assert.equal(stored.labels.digest, sha256(text))

  const other = await host.submit({ ...base, rid: 'todo-1', kind: 'item', channel: 'work', text: 'Review with @user later.' }, 'todo-1-again')
  await host.writer().pass()
  const inbox = await host.messages('inbox')
  assert.deepEqual([todo, other].map((id) => inbox.find((message) => message.id === id)?.labels.refused ?? null), [null, 'rid'])
  assert.equal(await host.applied(), other)
  assert.equal((await host.rootLabels('todo-1')).status, 'open')
  assert.equal((await host.messages('work')).length, 1)
})

test('Ingest: a canonical post without digest never matches, so its intent is refused as rid (devchat#6)', async (t) => {
  const host = await startHost(t)
  const intent = work('work-1')
  await host.owner.post('work', { id: 'app:work-1', text: intent.text, labels: { rid: 'work-1', by: intent.by, repo: intent.repo } })
  const id = await host.submit(intent)
  await host.writer().pass()
  assert.equal((await host.messages('inbox')).find((message) => message.id === id)?.labels.refused, 'rid')
})

test('Ingest: no intent sets the digest label', async (t) => {
  const host = await startHost(t)
  const forged = await host.submit({ ...work('work-1'), digest: sha256('Another text.') })
  await host.writer().pass()
  assert.equal((await host.messages('inbox')).find(({ id }) => id === forged)?.labels.refused, 'invalid')
  assert.equal(await host.canonical('work-1'), null)
})

test('Ingest: a replay folds the thread of an intent already written before applied passes it', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.writer().pass()
  await host.submit({ ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Proceed?', block: 1 })
  // The canonical post is written, its fold is not; then the replay dies right after moving applied.
  await assert.rejects(host.writer(({ method, id }) => method === 'reply' && id === 'app:ask-1').pass(), /crash/)
  const marker = (await host.owner.posted(appMarker.id)).id
  await assert.rejects(host.writer(({ method, id }) => method === 'label' && id === marker).pass(), /crash/)
  await assertAppliedCoversOnlyFolded(host)
  assert.equal((await host.rootLabels('work-1')).status, 'blocked')
})

test('Ingest: a 400 from Board on a canonical post refuses that intent as invalid, and a 409 duplicate_id as rid, and moves on; a 5xx stops the pass and retries it', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.writer().pass()
  const refused = await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Refused by Board.' })
  await host.submit({ ...base, rid: 'note-2', kind: 'note', root: 'work-1', text: 'Applied.' })
  const badRequest = new BoardError('invalid_request', 'stubbed refusal', 400)
  await createStateWriter({ settings: { allowlist: ['example'], machines: {} }, stateFile: host.stateFile,
    openBoard: () => failing(board(), 'app:note-1', badRequest) }).pass()
  const inbox = await host.messages('inbox')
  assert.equal(inbox.find(({ id }) => id === refused)?.labels.refused, 'invalid')
  assert.equal(await host.canonical('note-1'), null)
  assert.ok(await host.canonical('note-2'))
  assert.equal(await host.applied(), inbox.at(-1)?.id)

  // A client ID another author holds: the app's lookup finds nothing, and Board answers 409.
  const duplicate = new BoardError('duplicate_id', 'stubbed collision', 409)
  const takenRoot = await host.submit(work('work-taken'))
  const takenReply = await host.submit({ ...base, rid: 'note-taken', kind: 'note', root: 'work-1', text: 'Taken.' })
  await createStateWriter({ settings: { allowlist: ['example'], machines: {} }, stateFile: host.stateFile,
    openBoard: () => failing(failing(board(), 'app:work-taken', duplicate), 'app:note-taken', duplicate) }).pass()
  const taken = await host.messages('inbox')
  assert.deepEqual([takenRoot, takenReply].map((id) => taken.find((message) => message.id === id)?.labels.refused), ['rid', 'rid'])
  assert.equal(await host.applied(), takenReply)

  const retried = await host.submit({ ...base, rid: 'note-3', kind: 'note', root: 'work-1', text: 'Board is down.' })
  const before = await host.applied()
  await assert.rejects(createStateWriter({ settings: { allowlist: ['example'], machines: {} }, stateFile: host.stateFile,
    openBoard: () => failing(board(), 'app:note-3', new BoardError('unavailable', 'stubbed outage', 503)) }).pass(), /stubbed outage/)
  assert.equal((await host.messages('inbox')).find(({ id }) => id === retried)?.labels.refused, undefined)
  assert.equal(await host.applied(), before)
  await host.writer().pass()
  assert.ok(await host.canonical('note-3'))
  assert.equal(await host.applied(), retried)
})

test('Ingest: a reused rid that names an app post of another kind or channel, such as a sched root, is refused and changes nothing', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.writer().pass()
  // A stopped schedule, as the UI route writes it from release 4.
  const schedLabels = { rid: 'sched-1', by: 'user', status: 'stopped', every: 'P1D' }
  await host.owner.post('sched', { id: 'app:sched-1', text: 'Every morning.', labels: schedLabels })
  const asNote = await host.submit({ ...base, rid: 'sched-1', kind: 'note', root: 'work-1', text: 'Reuses the rid.' })
  const asTodo = await host.submit({ ...base, rid: 'sched-1', kind: 'todo', channel: 'todos', text: 'Reuses it too.' }, 'sched-1-todo')
  await host.writer().pass()

  const inbox = await host.messages('inbox')
  assert.equal(inbox.find(({ id }) => id === asNote)?.labels.refused, 'rid')
  assert.equal(inbox.find(({ id }) => id === asTodo)?.labels.refused, 'rid')
  const sched = await host.owner.posted('app:sched-1')
  assert.deepEqual(sched.labels, schedLabels)
  assert.equal((await host.owner.thread(sched.id)).replies.length, 0)
  assert.equal((await host.owner.thread((await host.owner.posted('app:work-1')).id)).replies.length, 0)
})

test('Ingest: a reused rid on a reply to another root, or with other text, is refused as rid and its post is not lost silently', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-a'))
  await host.submit(work('work-b'))
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-a', text: 'On a.' })
  await host.writer().pass()
  const onB = await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-b', text: 'On a.' }, 'note-1-on-b')
  const otherText = await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-a', text: 'Changed.' }, 'note-1-changed')
  const asAsk = await host.submit({ ...base, rid: 'note-1', kind: 'ask', root: 'work-a', text: 'On a.' }, 'note-1-ask')
  const same = await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-a', text: 'On a.' }, 'note-1-again')
  await host.writer().pass()

  const refusedOf = async (id: string) => (await host.messages('inbox')).find((message) => message.id === id)?.labels.refused
  assert.equal(await refusedOf(onB), 'rid')
  assert.equal(await refusedOf(otherText), 'rid')
  assert.equal(await refusedOf(asAsk), 'rid')
  assert.equal(await refusedOf(same), undefined)
  const replies = async (rid: string) => (await host.owner.thread((await host.owner.posted(`app:${rid}`)).id)).replies.length
  assert.deepEqual([await replies('work-a'), await replies('work-b')], [1, 0])
})

test('Ingest: a reused rid on a root in another channel, or on a deleted canonical post, is refused as rid', async (t) => {
  const host = await startHost(t)
  await seedLegacyTodo({ board: host.owner, todo: { ...base, rid: 'item-1', kind: 'todo', channel: 'todos', text: 'Same text.' } })
  await host.writer().pass()
  const asWork = await host.submit({ ...base, rid: 'item-1', kind: 'work', channel: 'work', text: 'Same text.' }, 'item-1-work')
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Deleted later.' })
  await host.writer().pass()
  await host.owner.delete((await host.owner.posted('app:note-1')).id)
  const replayed = await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Deleted later.' }, 'note-1-again')
  await host.writer().pass()

  const inbox = await host.messages('inbox')
  assert.equal(inbox.find(({ id }) => id === asWork)?.labels.refused, 'rid')
  assert.equal(inbox.find(({ id }) => id === replayed)?.labels.refused, 'rid')
  assert.deepEqual((await host.messages('work')).map(({ labels }) => labels.rid).filter(Boolean), ['work-1'])
  assert.equal(await host.applied(), replayed)
})

test('Ingest: a root deleted on the board stalls nothing: its fold is skipped, a new reply to it is refused as root, and applied moves on', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.writer().pass()
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Lands, then the root goes.' })
  await assert.rejects(host.writer(({ method, id }) => method === 'reply' && id === 'app:note-1').pass(), /crash/)
  await host.owner.delete((await host.owner.posted('app:work-1')).id)
  const late = await host.submit({ ...base, rid: 'note-2', kind: 'note', root: 'work-1', text: 'Too late.' })
  const last = await host.submit({ ...base, rid: 'todo-1', kind: 'msg', channel: 'msg', by: 'coordinator', text: 'Still lands.' })
  await host.writer().pass()

  assert.equal((await host.messages('inbox')).find(({ id }) => id === late)?.labels.refused, 'root')
  assert.equal(await host.canonical('note-2'), null)
  assert.deepEqual(await host.rootLabels('todo-1'), { rid: 'todo-1', by: 'coordinator', status: 'open' })
  assert.equal(await host.applied(), last)
})

/** The board as rids: each conversation post's labels and text, the reply counts, and inbox decisions. */
async function boardState(host: Awaited<ReturnType<typeof startHost>>) {
  const posts: Record<string, { labels: Labels; text: string }> = {}
  for (const channel of ['todos', 'work', 'msg', 'out']) {
    for (const { labels, text } of await host.messages(channel)) {
      // A delivery record shares the rid of the message it delivers.
      const key = channel === 'out' ? `out:${labels.rid}` : labels.rid
      assert.ok(labels.rid && key && !(key in posts), `one post per rid: ${key}`)
      posts[key] = { labels, text }
    }
  }
  const inbox = (await host.messages('inbox')).map(({ text, labels }) => ({ text, refused: labels.refused }))
  return { posts, inbox, applied: await host.applied() }
}

/**
 * Every intent `applied` covers is decided, and each written one's root carries the fold of its
 * thread up to that post at least: later posts, which `applied` does not cover, may not be folded yet.
 */
async function assertAppliedCoversOnlyFolded(host: Awaited<ReturnType<typeof startHost>>) {
  const marker = await host.owner.posted(appMarker.id)
  const inbox = await host.messages('inbox')
  const covered = inbox.slice(0, inbox.findIndex(({ id }) => id === marker.labels.applied) + 1)
  for (const message of covered) {
    if (message.id === marker.id || message.labels.refused) continue
    const intent = JSON.parse(message.text) as { rid: string; kind: string; delivery?: string }
    // An ack writes no post: it sets `done` on its delivery record.
    if (intent.kind === 'ack') {
      assert.equal((await host.owner.posted(`out:${intent.delivery}`)).labels.done, '1', `applied covers an unapplied ack: ${message.text}`)
      continue
    }
    const written = await host.canonical(intent.rid)
    assert.ok(written, `applied covers an undecided intent: ${message.text}`)
    const { message: root, replies } = await host.owner.thread(written.re ?? written.id)
    const state = Object.fromEntries(Object.entries(root.labels).filter(([key]) => isStateLabel(key)))
    const folds = replies.map((_, index) => foldState({ channel: root.channel, root: root.labels, replies: replies.slice(0, index + 1).map(({ labels }) => labels) }))
    const covers = [foldState({ channel: root.channel, root: root.labels, replies: [] }), ...folds].slice(replies.findIndex(({ id }) => id === written.id) + 1)
    assert.ok(covers.some((fold) => isDeepStrictEqual(fold, state)), `root labels lag behind applied: ${message.text}`)
  }
}

const crashMessage = 'ui-00000000-0000-4000-8000-000000000020'

/**
 * Two passes' worth of intents, a user answer and message between them, and the second pass's
 * inbox: release 1 kinds, and the coordinator's summary, queue, and ack with a worker's reply and
 * resolve with text under the queued message.
 */
async function crashWorkload(host: Awaited<ReturnType<typeof startHost>>) {
  await host.submit(work('work-1', { machine: 'laptop', thread: 'thread-1', issue: 'example/project#1' }))
  await host.submit({ ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Proceed?', block: 1 })
  await host.writer().pass()
  await host.userReply('work-1', { rid: 'answer-1', re: 'ask-1' })
  await host.userRoot('msg', { rid: crashMessage, repo: 'example/project' }, 'Run the import.')
  const record = deliveryRecord({ id: crashMessage, kind: 'order', src: crashMessage, root: crashMessage, date: '2026-12-01', to: 'thread-coordinator', nonce: '0123456789abcdef0123456789abcdef' })
  await host.owner.post(record.channel, record)
  const coordinator = { v: 1, by: 'coordinator' } as const
  const note = { ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'A late note.' }
  for (const intent of [
    note,
    { ...base, rid: 'todo-1', kind: 'item', channel: 'work', text: 'Check the queue.', machine: 'desktop' },
    { ...base, rid: 'drop-1', kind: 'drop', root: 'todo-1', text: '' },
    { ...base, rid: 'note-2', kind: 'note', root: 'work-1', text: 'Done with that.', re: 'answer-1', pr: 'https://github.com/example/project/pull/2' },
    work('work-x', { repo: 'other/project' }),
    { ...base, rid: 'ask-2', kind: 'ask', root: 'work-1', text: 'Ship it?', block: 1 },
    { ...base, rid: 'done-1', kind: 'done', root: 'work-1', text: '' },
    { ...coordinator, rid: 'summary-1', kind: 'msg', channel: 'msg', text: 'Morning: one item open.', summary: 1 },
    { ...coordinator, rid: 'ack-1', kind: 'ack', delivery: crashMessage, nonce: record.labels.nonce, thread: 'thread-coordinator' },
    { ...coordinator, rid: 'queue-1', kind: 'queue', root: crashMessage, dest: 'example/project', text: '' },
    { ...base, rid: 'note-3', kind: 'note', root: crashMessage, re: crashMessage, text: 'Picked it up.' },
    { ...base, rid: 'done-2', kind: 'done', root: crashMessage, text: 'Imported 12 rows.' },
  ]) await host.submit(intent)
  await host.submit(note, 'note-1-again')
}

test('State writer: a crash after any post, and a replay from an older cursor, leave the same labels; applied passes an intent only after its root labels are written', async (t) => {
  const reference = await (async () => {
    const host = await startHost(t, { machines: { laptop: 'env-1' } })
    await crashWorkload(host)
    let writes = 0
    await host.writer(() => {
      writes += 1
      return false
    }).pass()
    return { writes, state: await boardState(host) }
  })()
  assert.ok(reference.writes > 10)
  assert.equal(reference.state.inbox.filter(({ refused }) => refused).length, 1)
  assert.equal(reference.state.posts['work-1']?.labels.status, 'done')
  assert.equal(reference.state.posts[crashMessage]?.labels.status, 'done')
  assert.equal(reference.state.posts['done-2']?.text, 'Imported 12 rows.')
  assert.equal(reference.state.posts['summary-1']?.labels.status, 'done')
  assert.equal(reference.state.posts[`out:${crashMessage}`]?.labels.done, '1')

  for (let crashAt = 1; crashAt <= reference.writes; crashAt += 1) {
    await t.test(`crash after write ${crashAt} of ${reference.writes}`, async (t) => {
      const host = await startHost(t, { machines: { laptop: 'env-1' } })
      await crashWorkload(host)
      let writes = 0
      await assert.rejects(host.writer(() => (writes += 1) === crashAt).pass(), /crash/)
      await assertAppliedCoversOnlyFolded(host)
      await host.writer().pass()
      assert.deepEqual(await boardState(host), reference.state)
      // A replay from an older cursor: the whole inbox again, with no fold cursor.
      await host.owner.label((await host.owner.posted(appMarker.id)).id, { unset: ['applied'] })
      await rm(host.stateFile)
      await host.writer().pass()
      assert.deepEqual(await boardState(host), reference.state)
    })
  }
})

test('Routing labels are set once at root creation: env from the machine map, unset for an unmapped machine; no reply changes them', async (t) => {
  const host = await startHost(t, { machines: { laptop: 'env-1' } })
  await host.writer().post({ intent: intentSchema.parse(work('work-1', { thread: 'thread-1', issue: 'example/project#1' })), machine: 'laptop' })
  await seedLegacyTodo({ board: host.owner, todo: { ...base, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Check.', machine: 'desktop', repo: 'EXAMPLE/other' } })
  await seedLegacyTodo({ board: host.owner, todo: { ...base, rid: 'todo-2', kind: 'todo', channel: 'todos', text: 'Proto.', machine: 'constructor' } })
  await host.writer().pass()
  const routing = { rid: 'work-1', by: base.by, repo: 'example/project', machine: 'laptop', env: 'env-1', thread: 'thread-1', issue: 'example/project#1', mv: '1' }
  assert.deepEqual(await host.rootLabels('work-1'), { ...routing, stage: 'started', status: 'open' })
  assert.deepEqual(await host.rootLabels('todo-1'), { rid: 'todo-1', by: base.by, repo: 'EXAMPLE/other', machine: 'desktop', status: 'open' })
  assert.deepEqual(await host.rootLabels('todo-2'), { rid: 'todo-2', by: base.by, machine: 'constructor', status: 'open' })

  for (const intent of [
    { ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Proceed?', block: 1, by: 'desktop-codex' },
    { ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Note.', repo: 'example/elsewhere' },
    { ...base, rid: 'note-2', kind: 'note', root: 'work-1', text: 'Note.', pr: 'https://github.com/example/project/pull/3' },
    { ...base, rid: 'done-1', kind: 'done', root: 'work-1', text: '' },
  ]) await host.submit(intent)
  await host.writer().pass()
  const labels = await host.rootLabels('work-1')
  assert.deepEqual(Object.fromEntries(Object.entries(labels).filter(([key]) => !isStateLabel(key))), routing)
  assert.equal(labels.status, 'done')
  assert.equal((await host.canonical('ask-1'))?.labels.by, 'desktop-codex')
})

test('A resolve sets status=done; the thread is found by its status label and by search, and the resolve post shows who resolved it', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1', { text: 'Rotate the signing key.' }))
  await host.submit({ ...base, rid: 'done-1', kind: 'done', root: 'work-1', text: '', by: 'desktop-claude' })
  await host.writer().pass()
  const root = await host.owner.posted('app:work-1')
  assert.equal(root.labels.status, 'done')
  const open = await host.owner.threads({ channel: 'work', label: { status: 'open' } })
  assert.deepEqual(open.threads, [])
  const done = await host.owner.threads({ channel: 'work', label: { status: 'done' } })
  assert.deepEqual(done.threads.map(({ message }) => message.id), [root.id])
  const found = await host.owner.threads({ channel: 'work', text: 'signing key' })
  assert.deepEqual(found.threads.map(({ message }) => message.id), [root.id])
  const resolve = await host.canonical('done-1')
  assert.deepEqual(resolve && { text: resolve.text, by: resolve.labels.by, kind: resolve.labels.kind }, { text: 'Resolved.', by: 'desktop-claude', kind: 'done' })
})

test('After a changed epoch the app drops its cursors: it ingests inbox from its start and folds every thread again', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.writer().pass()
  assert.deepEqual(JSON.parse(await readFile(host.stateFile, 'utf8')).epoch, '1')
  const root = await host.owner.posted('app:work-1')
  // A label the fold does not give, written behind the writer's back: the cursors skip it.
  await host.owner.label(root.id, { set: { status: 'blocked', turn: 'x' } })
  await host.writer().pass()
  assert.equal((await host.rootLabels('work-1')).status, 'blocked')

  await host.owner.label((await host.owner.posted(boardMarker.id)).id, { set: { epoch: '2' } })
  await host.writer().pass()
  assert.deepEqual(await host.rootLabels('work-1'), { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'open' })
  assert.equal(JSON.parse(await readFile(host.stateFile, 'utf8')).epoch, '2')
})

test('After a new fold version the app folds every thread again once: PR links a release 1 fold lost come back', async (t) => {
  const host = await startHost(t)
  const [first, second] = ['https://github.com/example/project/pull/12', 'https://github.com/example/other/pull/12']
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'First PR.', pr: first })
  await host.submit({ ...base, rid: 'note-2', kind: 'note', root: 'work-1', text: 'Second PR.', pr: second })
  await host.writer().pass()
  const folded = { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'open', 'pr.12': first, 'pr.12.2': second }
  assert.deepEqual(await host.rootLabels('work-1'), folded)

  // The root and app state as release 1 left them: one link per PR number, the last, and no `fold`.
  await host.owner.label((await host.owner.posted('app:work-1')).id, { set: { 'pr.12': second }, unset: ['pr.12.2'] })
  const { fold, ...release1 } = JSON.parse(await readFile(host.stateFile, 'utf8'))
  assert.equal(fold, foldVersion)
  await writeFile(host.stateFile, JSON.stringify(release1))
  await host.writer().pass()
  assert.deepEqual(await host.rootLabels('work-1'), folded)
  assert.equal(JSON.parse(await readFile(host.stateFile, 'utf8')).fold, foldVersion)
})

test('Pending inbox schedules are canceled before each pass and counted in /devchat.json', async (t) => {
  const host = await startHost(t)
  const scheduled = await host.server.tailnet.request('/schedules', {
    method: 'POST', body: { channel: 'inbox', text: JSON.stringify(work('work-later')), in: '1h' },
  })
  assert.equal(scheduled.status, 201, scheduled.body)
  const writer = host.writer()
  await writer.pass()
  assert.deepEqual((await host.owner.schedules({ channel: 'inbox', all: true })).map(({ state }) => state), ['canceled'])
  await writer.pass()

  const app = createApp({ version: '1.2.3', writerStats: writer.stats })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => app.close())
  const response = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/devchat.json`)
  const info: unknown = await response.json()
  assert.deepEqual(info, {
    app: 'devchat', version: '1.2.3', board: { reachable: true }, epoch: 1, inboxSchedulesCanceled: 1, contract: 5, t3: { state: 'off' }, push: { enabled: false },
  })
  // devchat-host verify's strict schema: any field outside it fails the host check.
  assert.deepEqual(appInfo.parse(info), info)
})

const post = z.object({ channel: z.string().optional(), parent: z.string().optional(), id: z.string(), text: z.string(), labels: z.record(z.string(), z.string()) })
/** `fixtures/intents.json`, the intent contract shared with filip-stack (docs/layout.md). */
const intentsFixture = z.object({
  allowlist: z.array(z.string()),
  board: z.array(post),
  cases: z.array(z.object({
    name: z.string(),
    intent: z.record(z.string(), z.unknown()),
    post: z.object({ channel: z.string(), root: z.string().nullable(), text: z.string(), labels: z.record(z.string(), z.string()) }).optional(),
    rootLabels: z.record(z.string(), z.string()).optional(),
    record: z.object({ id: z.string(), labels: z.record(z.string(), z.string()) }).optional(),
    refused: z.enum(refusalReasons).optional(),
    legacy: z.boolean().optional(),
  })),
}).parse(JSON.parse(readFileSync(new URL('../fixtures/intents.json', import.meta.url), 'utf8')))

/** Writes `posts` as the app would have, a reply under the post whose client ID `parent` names. */
async function seed(handle: Board, posts: readonly z.infer<typeof post>[]) {
  for (const { channel, parent, ...input } of posts) {
    if (parent) await handle.reply((await handle.posted(parent)).id, input)
    else await handle.post(channel ?? '', input)
  }
}

for (const { name, intent, post: expected, rootLabels, record, refused, legacy } of intentsFixture.cases) {
  test(`intents.json: ${name}`, async (t) => {
    const memory = createMemoryBoard()
    t.after(memory.close)
    const { handle } = memory
    const dir = await mkdtemp(join(tmpdir(), 'devchat-intents-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const writer = createStateWriter({ settings: { allowlist: intentsFixture.allowlist, machines: {} }, stateFile: join(dir, 'state.json'), openBoard: () => handle })
    await seed(handle, intentsFixture.board)
    if (legacy) {
      const todo = intentSchema.parse(intent)
      assert.equal(todo.kind, 'todo')
      await seedLegacyTodo({ board: handle, todo })
    }
    await writer.pass()
    const rid = String(intent.rid)
    const submitted = await handle.post('inbox', { id: rid, text: JSON.stringify(intent) })
    await writer.pass()
    assert.equal((await handle.posted(rid)).labels.refused, refused, `${submitted.id} refused`)
    const own = async (id: string) => handle.posted(id).catch((error: unknown) => {
      if (error instanceof BoardError && error.code === 'post_not_found') return null
      throw error
    })
    const written = await own(`app:${rid}`)
    if (!expected) assert.equal(written, null, 'no post is written')
    else {
      assert.ok(written)
      const parent = expected.root === null ? null : (await handle.posted(`app:${expected.root}`)).id
      assert.equal(written.re, parent, 'the post is a root, or a reply under the expected root')
      assert.deepEqual({ channel: written.channel, root: expected.root, text: written.text, labels: withoutDigest(written).labels },
        { ...expected, labels: written.re === null ? { ...expected.labels, ...Object.fromEntries(Object.entries(written.labels).filter(([key]) => isStateLabel(key))) } : expected.labels })
      assert.equal(written.labels.digest, sha256(expected.text))
    }
    if (rootLabels) {
      const rootRid = expected?.root ?? rid
      assert.deepEqual(withoutDigest(await handle.posted(`app:${rootRid}`)).labels, rootLabels)
    }
    if (record) assert.deepEqual((await handle.posted(record.id)).labels, record.labels)
  })
}

test('Ack: a replay only sets done again; a worker note on a queued message clears ask once, and a second note changes nothing', async (t) => {
  const memory = createMemoryBoard()
  t.after(memory.close)
  const { handle } = memory
  const dir = await mkdtemp(join(tmpdir(), 'devchat-ack-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const writer = createStateWriter({ settings: { allowlist: intentsFixture.allowlist, machines: {} }, stateFile: join(dir, 'state.json'), openBoard: () => handle })
  await seed(handle, intentsFixture.board)
  await writer.pass()
  const queued = 'ui-00000000-0000-4000-8000-000000000002'
  const delivery = 'ui-00000000-0000-4000-8000-000000000001'
  const ack = { v: 1, rid: 'ack-1', kind: 'ack', delivery, nonce: '0123456789abcdef0123456789abcdef', thread: 'thread-coordinator', by: 'coordinator' }
  await handle.post('inbox', { id: 'ack-1', text: JSON.stringify(ack) })
  await handle.post('inbox', { id: 'ack-1-again', text: JSON.stringify({ ...ack, rid: 'ack-1-again' }) })
  await handle.post('inbox', { id: 'note-1', text: JSON.stringify({ v: 1, rid: 'note-1', kind: 'note', root: queued, re: queued, text: 'Fixed.', by: 'agent' }) })
  await writer.pass()
  const afterFirst = withoutDigest(await handle.posted(`app:${queued}`)).labels
  await handle.post('inbox', { id: 'note-2', text: JSON.stringify({ v: 1, rid: 'note-2', kind: 'note', root: queued, re: queued, text: 'Also this.', by: 'agent' }) })
  await writer.pass()

  for (const id of ['ack-1', 'ack-1-again', 'note-1', 'note-2']) assert.equal((await handle.posted(id)).labels.refused, undefined, id)
  assert.equal((await handle.posted(`out:${delivery}`)).labels.done, '1')
  assert.equal((await handle.thread((await handle.posted(`out:${delivery}`)).id)).replies.length, 0, 'an ack writes no post')
  assert.deepEqual(afterFirst, { rid: queued, by: 'user', repo: 'example/project', status: 'open', dest: 'example/other' })
  assert.deepEqual(withoutDigest(await handle.posted(`app:${queued}`)).labels, afterFirst)
  const receipt = await handle.posted(`out:${delivery}`)
  await handle.label(receipt.id, { unset: ['done'] })
  await handle.post('inbox', { id: 'ack-replay', text: JSON.stringify(ack) })
  await writer.pass()
  assert.equal((await handle.posted(`out:${delivery}`)).labels.done, '1')
})

const ui = (n: number) => `ui-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const approve = 'The user reacted 👍: yes, do your recommendation'

/** A work item with an agent's note and an open question, folded. */
async function askedHost(t: TestContext) {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Started.' })
  await host.submit({ ...base, rid: 'ask-1', kind: 'ask', root: 'work-1', text: 'Ship the draft?' })
  await host.writer().pass()
  return host
}

test('A 👍 on an open ask writes one accepted reaction with the fixed text and re; the same rid replays as accepted after the fold and after a restart; a second tap is kind=react', async (t) => {
  const host = await askedHost(t)
  const tap = { kind: 'react', rid: ui(1), root: 'work-1', re: 'ask-1', react: 'up' } as const
  const first = await host.writer().writeUser(tap)
  assert.deepEqual(first, { rid: ui(1), state: { status: 'open', stage: 'started', ask: 'answered', turn: ui(1) }, replayed: false })
  const accepted = { text: approve, labels: { rid: ui(1), by: 'user', kind: 'answer', react: 'up', re: 'ask-1', local: '1' } }
  assert.deepEqual(await host.canonical(ui(1)).then((post) => post && { text: post.text, labels: post.labels }), accepted)
  assert.equal((await host.canonical('ask-1'))?.labels.react, 'up')

  // After the fold the ask is answered, so a new decision would say react: a retry keeps `answer`.
  const writer = host.writer()
  await writer.pass()
  assert.deepEqual(await writer.writeUser(tap), { ...first, replayed: true })
  assert.deepEqual(await host.writer().writeUser(tap), { ...first, replayed: true })
  assert.deepEqual(await host.canonical(ui(1)).then((post) => post && { text: post.text, labels: post.labels }), accepted)

  const second = await host.writer().writeUser({ ...tap, rid: ui(2) })
  assert.ok(!('refused' in second) && !second.replayed)
  assert.deepEqual((await host.canonical(ui(2)))?.labels, { rid: ui(2), by: 'user', kind: 'react', react: 'up', re: 'ask-1' })
  assert.equal((await host.canonical(ui(2)))?.text, approve)
  assert.equal((await host.rootLabels('work-1')).turn, ui(1))
  // The same rid with another reaction, or as a typed answer with the same text, is another write.
  assert.deepEqual(await host.writer().writeUser({ ...tap, react: 'down' }), { refused: 'conflict' })
  assert.deepEqual(await host.writer().writeUser({ kind: 'answer', rid: ui(1), root: 'work-1', re: 'ask-1', text: approve }), { refused: 'conflict' })
})

test('A 👍 after a replaced ask and a 👍 on another message write kind=react and change no ask; a reply whose re names a replaced ask keeps that re', async (t) => {
  const host = await askedHost(t)
  await host.submit({ ...base, rid: 'ask-2', kind: 'ask', root: 'work-1', text: 'Or wait for review?' })
  await host.writer().pass()
  const asked = { rid: 'work-1', by: base.by, repo: 'example/project', stage: 'started', status: 'open', ask: 'open', turn: 'ask-2' }
  assert.deepEqual(await host.rootLabels('work-1'), asked)

  for (const [n, re, text] of [[3, 'ask-1', approve], [4, 'note-1', '👍'], [5, 'work-1', '👍']] as const) {
    const result = await host.writer().writeUser({ kind: 'react', rid: ui(n), root: 'work-1', re, react: 'up' })
    assert.ok(!('refused' in result), re)
    const post = await host.canonical(ui(n))
    assert.deepEqual(post && { text: post.text, kind: post.labels.kind }, { text, kind: 'react' }, re)
    assert.equal((await host.canonical(re))?.labels.react, 'up', re)
    assert.deepEqual(withoutReact(await host.rootLabels('work-1')), asked, re)
  }

  await host.writer().writeUser({ kind: 'answer', rid: ui(6), root: 'work-1', re: 'ask-1', text: 'Ship it.' })
  assert.equal((await host.canonical(ui(6)))?.labels.re, 'ask-1')
})

const withoutReact = ({ react: _, ...labels }: Labels) => labels

test('A reaction is refused for a missing root, a post outside its thread, and a user\'s own post; a reaction or an agent retry after one writes nothing more', async (t) => {
  const host = await askedHost(t)
  await host.submit(work('work-2'))
  await host.writer().pass()
  const tap = { kind: 'react', rid: ui(7), root: 'work-1', re: 'ask-1', react: 'down' } as const
  assert.deepEqual(await host.writer().writeUser({ ...tap, root: 'work-9' }), { refused: 'root' })
  assert.deepEqual(await host.writer().writeUser({ ...tap, re: 'work-2' }), { refused: 're' })
  assert.deepEqual(await host.writer().writeUser({ ...tap, re: 'ask-9' }), { refused: 're' })
  await host.writer().writeUser({ kind: 'answer', rid: ui(8), root: 'work-1', text: 'A note from me.' })
  assert.deepEqual(await host.writer().writeUser({ ...tap, re: ui(8) }), { refused: 're' })

  // The `react` label on the agent's question is not part of the post it wrote: its retry replays.
  await host.writer().writeUser({ ...tap, rid: ui(9), root: 'work-2', re: 'work-2' })
  await host.writer().writeUser({ kind: 'react', rid: ui(10), root: 'work-1', re: 'note-1', react: 'up' })
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Started.' }, 'retry-note-1')
  await host.submit(work('work-2'), 'retry-work-2')
  await host.writer().pass()
  assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.refused), [])
})

test('After a crash between a later reaction and its react label, the retry shows the newest reaction', async (t) => {
  const host = await askedHost(t)
  await host.writer().writeUser({ kind: 'react', rid: ui(12), root: 'work-1', re: 'note-1', react: 'up' })
  const down = { kind: 'react', rid: ui(13), root: 'work-1', re: 'note-1', react: 'down' } as const
  await assert.rejects(host.writer((call) => call.method === 'reply' && call.id === `app:${ui(13)}`).writeUser(down), /crash/)
  assert.equal((await host.canonical('note-1'))?.labels.react, 'up')
  const retry = await host.writer().writeUser(down)
  assert.ok(!('refused' in retry) && retry.replayed)
  assert.equal((await host.canonical('note-1'))?.labels.react, 'down')
  // A retry of the older tap leaves the newest reaction shown.
  await host.writer().writeUser({ kind: 'react', rid: ui(12), root: 'work-1', re: 'note-1', react: 'up' })
  assert.equal((await host.canonical('note-1'))?.labels.react, 'down')
})

test('A pass after a crash between a reaction and its label shows it without a retry; a deleted reaction falls back to the one before, and none leaves no label', async (t) => {
  const host = await askedHost(t)
  const tap = { kind: 'react', rid: ui(14), root: 'work-1', re: 'ask-1', react: 'up' } as const
  await assert.rejects(host.writer((call) => call.method === 'reply' && call.id === `app:${ui(14)}`).writeUser(tap), /crash/)
  assert.equal((await host.canonical('ask-1'))?.labels.react, undefined)
  await host.writer().pass()
  assert.equal((await host.canonical('ask-1'))?.labels.react, 'up')
  assert.equal((await host.rootLabels('work-1')).turn, ui(14))

  await host.writer().writeUser({ kind: 'react', rid: ui(15), root: 'work-1', re: 'ask-1', react: 'down' })
  assert.equal((await host.canonical('ask-1'))?.labels.react, 'down')
  // A post deleted on the board, as the owner may: the thread's next fold shows what is left.
  await host.owner.delete((await host.owner.posted(`app:${ui(15)}`)).id)
  await host.writer().writeUser(tap)
  assert.equal((await host.canonical('ask-1'))?.labels.react, 'up')
  await host.owner.delete((await host.owner.posted(`app:${ui(14)}`)).id)
  await host.writer().writeUser({ kind: 'answer', rid: ui(16), root: 'work-1', text: 'Never mind.' })
  assert.equal((await host.canonical('ask-1'))?.labels.react, undefined)
})

test('After a crash between a reaction and its react label, the retry replays and sets the label', async (t) => {
  const host = await askedHost(t)
  const tap = { kind: 'react', rid: ui(11), root: 'work-1', re: 'ask-1', react: 'up' } as const
  await assert.rejects(host.writer((call) => call.method === 'reply' && call.id === `app:${ui(11)}`).writeUser(tap), /crash/)
  assert.equal((await host.canonical('ask-1'))?.labels.react, undefined)
  const retry = await host.writer().writeUser(tap)
  assert.ok(!('refused' in retry) && retry.replayed)
  assert.equal((await host.canonical(ui(11)))?.labels.kind, 'answer')
  assert.equal((await host.canonical('ask-1'))?.labels.react, 'up')
})

test('A UI write and an accepted reaction still replay after the bridge marks them with fwd', async (t) => {
  const host = await askedHost(t)
  const writer = host.writer()
  const message = { kind: 'msg', rid: ui(10), text: 'Rerun the import.' } as const
  const tap = { kind: 'react', rid: ui(11), root: 'work-1', re: 'ask-1', react: 'up' } as const
  const first = [await writer.writeUser(message), await writer.writeUser(tap)]
  for (const rid of [ui(10), ui(11)]) await host.owner.label((await host.owner.posted(`app:${rid}`)).id, { set: { fwd: 'thread-1' } })
  assert.deepEqual(await writer.writeUser(message), { ...first[0], replayed: true })
  assert.deepEqual(await writer.writeUser(tap), { ...first[1], replayed: true })
})

test('A work root still replays, as an intent and as a UI write, after push marks it with pushed', async (t) => {
  const host = await startHost(t)
  const writer = host.writer()
  await host.submit(work('work-1'))
  await writer.pass()
  const item = { kind: 'work', rid: ui(12), text: 'Ship the export.', repo: 'example/project' } as const
  const first = await writer.writeUser(item)
  for (const rid of ['work-1', ui(12)]) await host.owner.label((await host.owner.posted(`app:${rid}`)).id, { set: { pushed: 'ask-1' } })
  // The same intent again under another client ID: it replays, and is not refused as rid.
  await host.submit(work('work-1'), 'work-1-again')
  await writer.pass()
  assert.deepEqual((await host.messages('inbox')).filter(({ labels }) => labels.refused), [])
  assert.deepEqual(await writer.writeUser(item), { ...first, replayed: true })
})

test('A mirrored answer is the app\'s note with re, by, and via=t3, and folds as an agent\'s work note --re does; one that a reply already answers, or a root off the allowlist, writes nothing', async (t) => {
  const host = await askedHost(t)
  await host.userReply('work-1', { rid: ui(1), re: 'ask-1' }, 'Yes, ship it.')
  await host.submit(work('work-2', { repo: 'other/project' }))
  await host.writer().pass()
  assert.deepEqual([(await host.rootLabels('work-1')).ask, (await host.rootLabels('work-1')).turn], ['answered', ui(1)])
  const writer = host.writer()
  const mirror = { root: 'work-1', re: ui(1), rid: 't3-1', by: 'laptop-codex', text: 'Shipped the draft.' }
  assert.equal(await writer.mirror(mirror), 'written')
  const note = await host.canonical('t3-1')
  assert.deepEqual(note?.labels, { rid: 't3-1', by: 'laptop-codex', kind: 'note', re: ui(1), via: 't3' })
  assert.equal(note?.text, 'Shipped the draft.')
  assert.equal((await host.owner.posted('app:t3-1')).labels.digest, sha256('Shipped the draft.'))
  // The fold as for a CLI note that answers the turn: the user's answer is no longer pending.
  const labels = await host.rootLabels('work-1')
  assert.equal(labels.status, 'open')
  assert.equal(labels.ask, undefined)
  assert.equal(labels.turn, undefined)
  // A second call, with the same rid or another, finds the answer already there and writes nothing.
  assert.equal(await writer.mirror({ ...mirror, text: 'Shipped the dra' }), 'answered')
  assert.equal(await writer.mirror({ ...mirror, rid: 't3-2' }), 'answered')
  assert.equal(await host.canonical('t3-2'), null)

  // The thread's own CLI answer came first: nothing is mirrored.
  await host.submit({ ...base, rid: 'ask-2', kind: 'ask', root: 'work-1', text: 'And the notes?' })
  await host.writer().pass()
  await host.userReply('work-1', { rid: ui(2), re: 'ask-2' }, 'Yes.')
  await host.submit({ ...base, rid: 'note-cli', kind: 'note', root: 'work-1', re: ui(2), text: 'Wrote them.' })
  await host.writer().pass()
  assert.equal(await writer.mirror({ ...mirror, re: ui(2), rid: 't3-3' }), 'answered')
  assert.equal(await host.canonical('t3-3'), null)

  // Off the allowlist, gone, the user's own profile, or a rid another post holds: refused, nothing written.
  assert.equal(await writer.mirror({ ...mirror, root: 'work-2', rid: 't3-4' }), 'refused')
  assert.equal(await writer.mirror({ ...mirror, root: 'work-9', rid: 't3-5' }), 'refused')
  assert.equal(await writer.mirror({ ...mirror, re: ui(3), rid: 't3-6', by: 'user' }), 'refused')
  assert.equal(await writer.mirror({ ...mirror, re: ui(3), rid: 'note-1' }), 'refused')
  for (const rid of ['t3-4', 't3-5', 't3-6']) assert.equal(await host.canonical(rid), null, rid)
})

test('No intent can carry via: the label is the app\'s own, for an answer it mirrored', async (t) => {
  const host = await startHost(t)
  await host.submit(work('work-1'))
  await host.submit({ ...base, rid: 'note-1', kind: 'note', root: 'work-1', text: 'From T3.', via: 't3' })
  await host.writer().pass()
  assert.equal((await host.messages('inbox')).find(({ labels }) => labels.refused !== undefined)?.labels.refused, 'invalid')
  assert.equal(await host.canonical('note-1'), null)
})

test('start verifies the attachment on receipt recovery and refuses a competing thread despite stale root labels', async (t) => {
  const host = await startHost(t, { machines: { laptop: 'env-laptop', desktop: 'env-desktop' } })
  const item = { ...base, rid: 'item-start', kind: 'item', channel: 'work', text: 'Plan the export.', harness: 'claude' } as const
  await host.writer().post({ intent: item, machine: 'desktop' })
  const before = await host.rootLabels(item.rid)
  const intent = { ...base, rid: 'start-1', kind: 'start', root: item.rid, machine: 'desktop', thread: 'thread-1', harness: 'codex' } as const
  await assert.rejects(host.writer(({ id }) => id === 'mcp:start-1').post({ intent, machine: 'laptop' }), /crash/)
  await assert.rejects(host.writer(({ method, id }) => method === 'reply' && id === 'app:start-1').pass(), /crash/)
  assert.deepEqual(await host.rootLabels(item.rid), before)

  const writer = host.writer()
  assert.ok('applied' in await writer.post({ intent, machine: 'laptop' }))
  const root = await host.owner.posted('app:item-start')
  await host.owner.label(root.id, { set: { stage: 'planned' }, unset: ['att', 'att.thread', 'att.env', 'att.machine', 'att.harness'] })
  const other = { ...intent, rid: 'start-2', thread: 'thread-2' }
  assert.partialDeepStrictEqual(await writer.post({ intent: other, machine: 'laptop' }), { refused: 'attached' })
  await writer.writeUser({ kind: 'answer', rid: ui(62), root: item.rid, text: 'From the committed attachment.' })
  assert.equal((await host.canonical(ui(62)))?.labels.local, undefined)
  assert.ok('applied' in await writer.post({ intent: { ...intent, rid: 'start-same' }, machine: 'laptop' }))
  assert.equal(await host.canonical('start-same'), null)
  assert.deepEqual(await host.rootLabels(item.rid), {
    ...before, stage: 'started', ask: 'answered', turn: ui(62), att: 'start-1', 'att.thread': 'thread-1', 'att.machine': 'laptop', 'att.env': 'env-laptop', 'att.harness': 'codex',
  })
  for (const changes of [{ thread: 'thread-2' }, { harness: 't3' }]) {
    const inbox = await host.submit({ ...intent, machine: 'laptop', ...changes }, 'retry-' + Object.keys(changes)[0])
    await writer.pass()
    assert.equal((await host.messages('inbox')).find(({ id }) => id === inbox)?.labels.refused, 'rid')
  }
})

test('a direct start advances stage but a verified request cannot replay that unverified binding', async (t) => {
  const host = await startHost(t, { machines: { laptop: 'env-laptop' } })
  const writer = host.writer()
  await host.submit({ ...base, rid: 'item-inbox', kind: 'item', channel: 'work', text: 'Plan the import.' })
  const intent = { ...base, rid: 'start-direct', kind: 'start', root: 'item-inbox', machine: 'laptop', thread: 'thread-1', harness: 'codex' } as const
  await host.submit(intent)
  await writer.pass()
  const labels = await host.rootLabels('item-inbox')
  assert.equal(groupOf(labels), 'in-progress')
  assert.equal(labels.att, undefined)
  assert.equal((await host.canonical(intent.rid))?.labels.thread, undefined)
  assert.deepEqual(await writer.post({ intent, machine: 'laptop' }), { rid: intent.rid, refused: 'rid' })
  for (const changes of [{}, { thread: 'different' }, { harness: 't3' }]) {
    const inbox = await host.submit({ ...intent, ...changes }, 'retry-' + (Object.keys(changes)[0] ?? 'same'))
    await writer.pass()
    assert.equal((await host.messages('inbox')).find(({ id }) => id === inbox)?.labels.refused, Object.keys(changes).length ? 'rid' : undefined)
  }
})

test('a start is work-only and waits behind an unresolved Send work start', async (t) => {
  const host = await startHost(t, { machines: { laptop: 'env-laptop' } })
  const writer = host.writer()
  await host.userRoot('msg', { rid: ui(60) }, 'A message.')
  const launch = { kind: 'launch', rid: ui(61), machine: 'laptop', project: 'p1', model: 'codex', text: 'Send work.' } as const
  await writer.launch(launch, async () => ({ env: 'env-laptop', repo: 'example/project' }))
  const start = { ...base, rid: 'start-wrong-root', kind: 'start', root: ui(60), thread: 'thread-1' } as const
  assert.partialDeepStrictEqual(await writer.post({ intent: start, machine: 'laptop' }), { refused: 'root' })
  assert.partialDeepStrictEqual(await writer.post({ intent: { ...start, rid: 'start-reserved', root: launch.rid }, machine: 'laptop' }), { refused: 'starting' })
})

test('Item edits reject stale revisions, replay without replacing newer text, and refold after deletion', async (t) => {
  const host = await startHost(t)
  const writer = host.writer()
  const root = 'ui-editable'
  const first = { kind: 'edit', rid: 'ui-edit-first', root, base: root, text: 'x'.repeat(255) + '🦊\nDetails' } as const
  const next = { ...first, rid: 'ui-edit-next', base: first.rid, text: 'New title' }
  await writer.writeUser({ kind: 'item', rid: root, text: 'Original title' })
  await writer.writeUser(first)
  assert.equal((await host.rootLabels(root)).name, 'x'.repeat(255))
  await writer.writeUser(next)
  assert.deepEqual(await writer.writeUser({ ...next, rid: 'ui-edit-stale' }), { refused: 'stale' })
  assert.equal(await host.canonical('ui-edit-stale'), null)
  const replay = await writer.writeUser(first)
  assert.ok(!('refused' in replay) && replay.replayed)
  assert.equal((await host.rootLabels(root)).name, 'New title')
  await host.owner.delete((await host.owner.posted(`app:${next.rid}`)).id)
  await writer.writeUser(first)
  assert.equal((await host.rootLabels(root)).name, 'x'.repeat(255))
  await host.owner.delete((await host.owner.posted(`app:${first.rid}`)).id)
  await writer.writeUser({ kind: 'comment', rid: 'ui-after-edits', root, text: 'History removed.' })
  assert.equal((await host.rootLabels(root)).name, undefined)
})
