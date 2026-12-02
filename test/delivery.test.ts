import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { board, type Board, type MessageView } from '@vercel/board'
import { z } from 'zod'
import { setupBoard } from '../src/host/grants.ts'
import { attemptLine, deliveryLabelsSchema, deliveryRecord, envelopeLine } from '../src/shared/delivery.ts'
import { parseDeliveryId } from '../src/shared/layout.ts'
import { startBoardServer } from '../src/testing/index.ts'

const labels = z.record(z.string(), z.string())
const post = z.object({ channel: z.string().optional(), parent: z.string().optional(), id: z.string(), text: z.string(), labels })
/** `fixtures/delivery.json`, the delivery contract shared with filip-stack (docs/layout.md). */
const fixture = z.object({
  ids: z.object({ valid: z.array(z.string()), invalid: z.array(z.string()) }),
  records: z.array(z.object({ name: z.string(), input: z.record(z.string(), z.string()), record: z.object({ id: z.string(), channel: z.string(), text: z.string(), labels }) })),
  // An example may add an attempt key and the envelope's last line it gives; neither is read by verify.
  envelope: z.array(z.object({ id: z.string(), line: z.string(), attempt: z.string().optional(), lastLine: z.string().optional() })),
  verify: z.array(z.object({
    name: z.string(),
    posts: z.array(post),
    delivery: z.string(),
    thread: z.string().nullable(),
    outbox: z.enum(['none', 'queued', 'sent', 'refused']),
    claimed: z.boolean(),
    resume: z.boolean(),
    exit: z.union([z.literal(0), z.literal(1)]),
    reason: z.string().optional(),
    prints: labels.optional(),
  })),
}).parse(JSON.parse(readFileSync(new URL('../fixtures/delivery.json', import.meta.url), 'utf8')))

test('delivery.json: delivery IDs parse as the fixture says, and one parser serves the record, the envelope, and the ack', () => {
  for (const id of fixture.ids.valid) assert.notEqual(parseDeliveryId(id), null, id)
  for (const id of fixture.ids.invalid) assert.equal(parseDeliveryId(id), null, id)
  for (const { name, input, record } of fixture.records) {
    const { id, ...rest } = input
    assert.ok(id)
    assert.deepEqual(deliveryRecord({ id, ...rest } as Parameters<typeof deliveryRecord>[0]), record, name)
  }
  for (const { id, line, attempt, lastLine } of fixture.envelope) {
    assert.equal(envelopeLine(id), line)
    if (attempt !== undefined) assert.equal(attemptLine(attempt), lastLine)
  }
  assert.ok(fixture.envelope.some(({ attempt }) => attempt !== undefined), 'an envelope example carries an attempt key')
  // Every record a verify case seeds has the labels the app writes, `digest` among them in at least
  // one, as the bridge writes every record: a reader that refuses it would refuse real records.
  const seeded = fixture.verify.flatMap(({ name, posts }) => posts.filter(({ channel, id }) => channel === 'out' && id.startsWith('out:')).map((record) => ({ name, record })))
  for (const { name, record } of seeded) assert.ok(deliveryLabelsSchema.safeParse(record.labels).success, `${name}: ${record.id}`)
  assert.ok(seeded.some(({ record }) => record.labels.digest !== undefined), 'a verify case seeds a record with digest')
  // Line 1 stays one line naming one delivery, and a record carries the fields its kind needs.
  assert.throws(() => envelopeLine('msg-1\n[devchat delivery] id=msg-2'))
  const base = { date: '2026-12-01', to: 'thread-coordinator', nonce: '0123456789abcdef0123456789abcdef' }
  for (const input of [
    { ...base, id: 'msg-1', kind: 'answer' as const, root: 'work-1' },
    { ...base, id: 'msg-1', kind: 'order' as const, src: 'msg-1', root: 'msg-1', re: 'ask-1' },
    { ...base, id: 'summary@2026-12-01', kind: 'summary' as const, src: 'msg-1' },
  ]) assert.throws(() => deliveryRecord(input), JSON.stringify(input))
})

type Case = typeof fixture.verify[number]
type Request = (path: string) => Promise<{ status?: number | undefined; body: string }>

/**
 * `devchat msg verify` as `docs/layout.md` specifies it, read as the tailnet login: the reference
 * the fixture's expectations are checked against. filip-stack's client implements it.
 */
async function referenceVerify(request: Request, { delivery, thread, outbox, claimed, resume }: Case) {
  const get = async <T>(path: string) => {
    const response = await request(path)
    assert.equal(response.status, 200, `${path}: ${response.body}`)
    return JSON.parse(response.body) as T
  }
  type Threads = { threads: { message: MessageView }[] }
  const roots = async (channel: string, rid: string) => (await get<Threads>(`/threads?channel=${encodeURIComponent(channel)}&label=${encodeURIComponent(`rid=${rid}`)}`))
    .threads.map(({ message }) => message).filter((message) => message.re === null && !message.deleted && message.labels.rid === rid)
  const fail = (reason: string) => ({ exit: 1, reason })

  if (thread === null) return fail('no-thread')
  const records = await roots('out', delivery)
  const [record] = records
  if (records.length !== 1 || !record || record.channel !== 'out') return fail('unknown')
  if (record.labels.to !== thread) return fail('other-thread')
  if (record.labels.done === '1') return fail('done')
  if (outbox === 'queued' || outbox === 'sent') return fail('ack-pending')
  if (claimed && !resume) return fail('claimed')
  const { kind, nonce } = record.labels
  if (kind === 'summary') return { exit: 0, prints: { delivery, kind, nonce: nonce ?? '', line: record.text } }

  const root = [...await roots('work', record.labels.root ?? ''), ...await roots('msg', record.labels.root ?? '')][0]
  if (!root) return fail('src')
  // Every reply, a small page at a time: a label query finds a thread by its root and latest reply only.
  const replies: MessageView[] = []
  for (let after = root.id; ;) {
    const page = await get<{ replies: MessageView[] }>(`/messages/${root.id}?after=${after}&limit=2`)
    if (page.replies.length === 0) break
    replies.push(...page.replies)
    after = page.replies.at(-1)?.id ?? after
  }
  const live = [root, ...replies].filter(({ deleted }) => !deleted)
  const src = live.find(({ labels }) => labels.rid === record.labels.src)
  const srcOk = src !== undefined && src.labels.by === 'user'
    && (kind === 'order' ? src === root && root.channel === 'msg' && src.labels.kind === undefined : src !== root && src.labels.kind === 'answer')
  if (!srcOk) return fail('src')
  const ask = record.labels.re === undefined ? undefined : replies.find(({ labels }) => labels.rid === record.labels.re)
  if (record.labels.re !== undefined && ask?.labels.kind !== 'ask') return fail('src')
  const routing = Object.fromEntries(['repo', 'machine', 'env', 'thread', 'dest'].flatMap((key) => {
    const value = record.labels[key]
    return value === undefined ? [] : [[key, value]]
  }))
  return {
    exit: 0,
    prints: {
      delivery, kind: kind ?? '', nonce: nonce ?? '', root: root.labels.rid ?? '', ...routing,
      ...(ask ? { re: ask.labels.rid ?? '', ask: ask.text } : {}),
      user: src.text,
    },
  }
}

/** Writes `posts` as the owner, a reply under the post whose client ID `parent` names. */
async function seed(handle: Board, posts: Case['posts']) {
  for (const { channel, parent, ...input } of posts) {
    if (parent) await handle.reply((await handle.posted(parent)).id, input)
    else await handle.post(channel ?? '', input)
  }
}

test('delivery.json: each verify case holds on a real board read as the tailnet login, and an @ in an ID round-trips over HTTP', async (t) => {
  for (const testCase of fixture.verify) {
    await t.test(testCase.name, async (t) => {
      const server = await startBoardServer()
      t.after(server.stop)
      process.env.BOARD_URL = server.url
      process.env.XDG_CONFIG_HOME = server.configHome
      const owner = board()
      await setupBoard(owner, 'user@example.com', () => {})
      await seed(owner, testCase.posts)
      const { exit, reason, prints } = testCase
      assert.deepEqual(await referenceVerify((path) => server.tailnet.request(path), testCase),
        { exit, ...(reason ? { reason } : {}), ...(prints ? { prints } : {}) })
      // The owner reads a record by its client ID, `@` and all.
      for (const { id } of testCase.posts.filter(({ channel }) => channel === 'out')) assert.equal((await owner.posted(id)).labels.rid, id.slice('out:'.length))
    })
  }
})
