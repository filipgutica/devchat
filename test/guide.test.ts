import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { board } from '@vercel/board'
import { z } from 'zod'
import { setupBoard } from '../src/host/grants.ts'
import { migrationReceipt, parsePlannedRecords, receiptParts, recordsDigest, sourceList, sourceListDigest } from '../src/host/migrate.ts'
import { guardReason } from '../src/server/guard.ts'
import {
  captureRecord, captureTextRefusal, fingerprintScope, guideChannelFor, guideFingerprint, guideLifecycle, guideRid,
  guideRepoRefusal, migratedRid, observationId, observationPost, observationSource, pinChange, promotedState, recapture, uiEdit, type ObservationSource,
} from '../src/shared/guide.ts'
import {
  fitsGuideText, guideChannel, guideRecordLabels, guideStates, guideTextMax, intentSchema, migrationBundle, observationLabels, rid as ridSchema,
} from '../src/shared/layout.ts'
import { startBoardServer } from '../src/testing/index.ts'

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'))
const labels = z.record(z.string(), z.string())
const change = z.strictObject({ set: labels.optional(), unset: z.array(z.string()).optional(), if: z.record(z.string(), z.string().nullable()).optional() })
const source: z.ZodType<ObservationSource> = z.union([
  z.strictObject({ kind: z.literal('session'), harness: z.string(), sessionId: z.string() }),
  z.strictObject({ kind: z.literal('manual'), label: z.string() }),
])
const post = z.strictObject({ channel: z.string().optional(), id: z.string(), text: z.string(), labels })
const state = z.enum(guideStates)
const lifecycleName = z.enum(['promote', 'retire', 'undo', 'supersede'])
/** The steps that need nothing but the record's labels. */
const oneRecordStep = z.enum(['promote', 'retire', 'undo'])

/** `fixtures/guide.json`, the guidance contract shared with filip-stack (docs/layout.md). */
const migratedRecord = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('shared'), subject: z.string(), text: z.string() }),
  z.strictObject({ scope: z.literal('project'), repo: z.string(), subject: z.string(), text: z.string() }),
])
const recaptureLabels = z.strictObject({ rid: z.string(), state, act: z.string().optional(), origin: z.enum(['explicit', 'inferred']).optional(), 'superseded-by': z.string().optional() })
const recaptureResult = z.discriminatedUnion('outcome', [
  // An observation, then, for an explicit capture of a candidate, its explicit activation.
  z.strictObject({ outcome: z.literal('observe'), activate: change.nullable() }),
  z.strictObject({ outcome: z.literal('reactivate'), change }),
  z.strictObject({ outcome: z.literal('refused'), message: z.string() }),
])
const fixture = z.strictObject({
  limits: z.strictObject({ text: z.number(), unit: z.literal('UTF-16 code units') }),
  contract: z.strictObject({ minimum: z.number(), note: z.string() }),
  fingerprints: z.array(z.strictObject({
    name: z.string(), repo: z.string().nullable(), subject: z.string(), text: z.string(),
    channel: z.string(), scope: z.string(), fingerprint: z.string(), rid: z.string(),
  })),
  capture: z.strictObject({
    record: z.strictObject({
      input: z.strictObject({
        channel: z.string(), subject: z.string(), text: z.string(), state: z.enum(['candidate', 'active']),
        origin: z.enum(['explicit', 'inferred']), generic: z.boolean(), created: z.string(), triggers: z.array(z.string()),
      }),
      post,
      observation: z.strictObject({
        input: z.strictObject({ rid: z.string(), signal: z.literal('support'), text: z.string(), source, ctx: observationLabels.shape.ctx }),
        post,
      }),
    }),
    // A case Board refuses as malformed holds its text as UTF-16 code units, so any JSON parser reads the fixture.
    text: z.array(z.union([
      z.strictObject({ name: z.string(), text: z.string(), refused: z.string().nullable() }),
      z.strictObject({ name: z.string(), codeUnits: z.array(z.number().int().min(0).max(0xffff)), refused: z.string().nullable() }),
    ])),
    recapture: z.array(z.strictObject({
      name: z.string(),
      labels: recaptureLabels,
      explicit: z.boolean(),
      result: recaptureResult,
    })),
    edits: z.array(z.strictObject({
      name: z.string(),
      // The UI request: its ui- ID, and the edited record's act when the user began the edit.
      request: z.strictObject({ id: z.string(), act: z.string().nullable() }),
      edited: z.strictObject({ channel: z.string(), labels }),
      text: z.string(),
      created: z.string(),
      // The record that already has the edit's rid: its stored text and labels.
      existing: z.strictObject({ text: z.string(), labels }).nullable(),
      result: z.discriminatedUnion('outcome', [
        z.strictObject({ outcome: z.literal('edit'), rid: z.string(), post: post.nullable(), activate: change.nullable(), supersede: change }),
        z.strictObject({ outcome: z.literal('unchanged'), rid: z.string() }),
        z.strictObject({ outcome: z.literal('conflict'), message: z.string() }),
        z.strictObject({ outcome: z.literal('refused'), message: z.string() }),
      ]),
      after: z.strictObject({ edited: labels, target: labels }).optional(),
      recapture: recaptureResult.optional(),
    })),
  }),
  promotion: z.array(z.strictObject({
    name: z.string(), current: z.enum(['candidate', 'active']).nullable(), explicit: z.boolean(),
    relationship: z.enum(['reinforces', 'refines', 'contradicts']).nullable(), channel: z.string(), generic: z.boolean(),
    observations: z.array(observationLabels), state: z.enum(['candidate', 'active']),
  })),
  sources: z.array(z.strictObject({ name: z.string(), source, src: z.string(), counts: z.enum(['0', '1']) })),
  observations: z.array(z.strictObject({ name: z.string(), rid: z.string(), signal: z.enum(['support', 'miss']), src: z.string(), id: z.string() })),
  lifecycle: z.strictObject({
    sequences: z.array(z.strictObject({
      name: z.string(),
      record: post,
      steps: z.array(z.strictObject({
        name: z.string(), transition: z.union([lifecycleName, z.enum(['pin', 'unpin'])]), replacement: z.string().optional(),
        before: labels, change, after: labels,
      })),
    })),
    races: z.array(z.strictObject({
      name: z.string(), record: post,
      first: z.strictObject({ transition: oneRecordStep, change }), stale: z.strictObject({ transition: oneRecordStep, change }), after: labels,
    })),
    refused: z.array(z.strictObject({ name: z.string(), transition: lifecycleName, labels: z.strictObject({ state, act: z.string().optional() }) })),
  }),
  lanes: z.strictObject({
    record: z.strictObject({ channel: z.literal('guide/global'), labels: z.array(z.string()), example: post }),
    observation: z.strictObject({ labels: z.array(z.string()), ctx: z.literal('work'), example: post }),
    used: z.strictObject({ label: z.literal('used.<machine>'), value: z.literal('YYYY-MM-DD'), example: change }),
    miss: z.strictObject({ text: z.literal('miss'), labels: z.array(z.string()), example: post }),
    todo: z.strictObject({ fields: z.array(z.string()), example: z.record(z.string(), z.unknown()) }),
  }),
  recordLabels: z.strictObject({
    valid: z.array(z.strictObject({ name: z.string(), labels })),
    invalid: z.array(z.strictObject({ name: z.string(), labels })),
  }),
  bundles: z.strictObject({
    valid: z.array(z.strictObject({ name: z.string(), bundle: z.unknown() })),
    invalid: z.array(z.strictObject({ name: z.string(), bundle: z.unknown() })),
  }),
  channels: z.array(z.strictObject({ name: z.string(), repo: z.string().nullable(), channel: z.string().nullable(), refused: z.string().nullable() })),
  migration: z.strictObject({
    sourceList: z.strictObject({ channel: z.literal('sys'), query: z.array(z.string()), read: z.string(), replies: z.string() }),
    receipt: z.strictObject({
      channel: z.literal('sys'), query: z.array(z.string()), labels, read: z.string(), digest: z.string(),
      digests: z.array(z.strictObject({ name: z.string(), ids: z.array(z.string()), digest: z.string() })), example: labels,
      parts: z.strictObject({
        replies: z.string(), read: z.string(),
        labels: z.strictObject({ source: z.strictObject({ part: z.string() }), record: z.strictObject({ part: z.string(), line: z.literal('<n>') }) }),
        example: z.strictObject({ sources: z.array(z.string()), digest: z.string(), records: z.array(z.string()), recordsDigest: z.string() }),
      }),
    }),
    rids: z.array(z.strictObject({
      name: z.string(),
      kind: z.enum(['kept', 'merged', 'rewritten']),
      sources: z.array(z.intersection(z.object({ id: z.string() }), migratedRecord)).min(1),
      planned: migratedRecord,
      edited: z.string().nullable(), channel: z.string().nullable(), rid: z.string().nullable(),
    })),
    // A plan whose outputs share a rid is refused, by filip-stack's migrate plan and migrate apply.
    collisions: z.strictObject({
      rule: z.string(),
      cases: z.array(z.strictObject({
        name: z.string(), outputs: z.array(z.strictObject({ line: z.number().int().positive(), planned: migratedRecord })).length(2),
        rid: z.string(), message: z.string(),
      })).min(1),
    }),
  }),
}).parse(read('guide.json'))

/** A capture text case's text, built from its code units when the fixture holds them. */
const captureText = (c: (typeof fixture.capture.text)[number]) => ('text' in c ? c.text : String.fromCharCode(...c.codeUnits))

const applyChange = (before: Record<string, string>, { set = {}, unset = [] }: z.infer<typeof change>) =>
  Object.fromEntries(Object.entries({ ...before, ...set }).filter(([key]) => !unset.includes(key)))

for (const c of fixture.channels) {
  test(`guide.json channel: ${c.name}`, () => {
    assert.equal(guideChannelFor(c.repo ?? undefined), c.channel)
    assert.equal(c.repo === null ? null : guideRepoRefusal(c.repo), c.refused)
    if (c.channel !== null) assert.ok(guideChannel.safeParse(c.channel).success, c.channel)
    if (c.repo !== null && c.refused !== null) assert.equal(guideChannel.safeParse(`guide/gh/${c.repo.toLowerCase()}`).success, false)
  })
}

test('guide.json channels: a real Board takes every channel the fixture gives and refuses each refused repo as a channel', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', () => {})
  for (const { name, repo, channel } of fixture.channels) {
    const target = channel ?? `guide/gh/${(repo ?? '').toLowerCase()}`
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: target, text: 'A learning.' } })
    assert.equal(response.status, channel === null ? 400 : 201, `${name}: ${response.body}`)
  }
})

for (const c of fixture.fingerprints) {
  test(`guide.json fingerprint: ${c.name}`, () => {
    assert.equal(guideChannelFor(c.repo ?? undefined), c.channel)
    assert.ok(guideChannel.safeParse(c.channel).success, c.channel)
    assert.equal(fingerprintScope(c.channel), c.scope)
    assert.equal(guideFingerprint(c), c.fingerprint)
    assert.equal(guideRid(c.fingerprint), c.rid)
    // A rid is a Board client ID and a label value: the rid pattern, at most 196 characters, no `@`.
    assert.ok(ridSchema.safeParse(c.rid).success && !c.rid.includes('@'), c.rid)
  })
}

test('guide.json capture: the record root and its first observation', () => {
  const { input, post: root, observation } = fixture.capture.record
  assert.deepEqual(captureRecord(input), root)
  assert.deepEqual(guideRecordLabels.parse(root.labels), root.labels)
  assert.equal(root.id, guideRid(guideFingerprint(input)))
  assert.deepEqual(observationPost(observation.input), observation.post)
  assert.deepEqual(observationLabels.parse(observation.post.labels), observation.post.labels)
})

test('guide.json limits: 400 UTF-16 code units, the shared length check', () => {
  assert.equal(fixture.limits.text, guideTextMax)
  assert.equal(fitsGuideText('😀'.repeat(200)), true)
  assert.equal(fitsGuideText(`${'😀'.repeat(200)}a`), false)
})

for (const c of fixture.capture.text) {
  const text = captureText(c)
  test(`guide.json capture text: ${c.name}`, () => assert.equal(captureTextRefusal(text, guardReason), c.refused))
}

test('every fixture is strict JSON: no lone surrogate escape, which parsers such as jq refuse', () => {
  for (const name of readdirSync(new URL('../fixtures/', import.meta.url)).filter((file) => file.endsWith('.json'))) {
    const raw = readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
    const lone = raw.match(/\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F][0-9a-fA-F]{2})|(?<!\\u[dD][89abAB][0-9a-fA-F]{2})\\u[dD][c-fC-F][0-9a-fA-F]{2}/)
    assert.equal(lone, null, `${name}: ${lone?.[0]}`)
  }
})

for (const c of fixture.capture.recapture) {
  test(`guide.json recapture: ${c.name}`, () => assert.deepEqual(recapture(c), c.result))
}

test('recapture refuses a record in none of the five states, and never restores it as if archived', () => {
  const labels = { rid: 'g-505de6d1b61f42bf7571e0ab1465a99c', state: 'paused', act: '2' } as never
  for (const explicit of [true, false]) {
    assert.deepEqual(recapture({ labels, explicit }), {
      outcome: 'refused', message: 'g-505de6d1b61f42bf7571e0ab1465a99c has state paused, which is not a guidance state, so a capture leaves it as it is',
    })
  }
})

test('guide.json recapture: explicit means explicit on every path, so an explicit capture activates a candidate or an inferred active record', () => {
  const activates = (state: string) => fixture.capture.recapture.filter((c) => c.labels.state === state)
    .map(({ explicit, labels, result }) => [explicit, labels.origin ?? null, result.outcome === 'observe' && result.activate !== null])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  assert.deepEqual(activates('candidate'), [[false, null, false], [true, null, true]])
  assert.deepEqual(activates('active'), [[false, null, false], [true, 'explicit', false], [true, 'inferred', true]])
})

test('guide.json UI edits cover every target state, a stale request, other wording under the rid, and retries', () => {
  const edits = fixture.capture.edits
  const targets = edits.flatMap((c) => (c.result.outcome === 'edit' && c.existing ? [c.existing.labels.state] : []))
  for (const target of ['superseded', 'withdrawn', 'archived', 'candidate', 'active']) assert.ok(targets.includes(target), target)
  assert.ok(edits.some((c) => c.result.outcome === 'unchanged'), 'a retry after both writes')
  assert.ok(edits.some((c) => c.result.outcome === 'edit' && c.existing?.labels.edit === c.request.id), 'a retry after the first write')
  assert.ok(edits.some((c) => c.result.outcome === 'conflict' && c.request.act !== (c.edited.labels.act ?? null)), 'a stale request')
  assert.ok(edits.some((c) => c.result.outcome === 'conflict' && c.existing && c.existing.text !== c.text), 'other wording under the rid')
})

for (const c of fixture.capture.edits) {
  test(`guide.json UI edit: ${c.name}`, () => {
    const result = uiEdit({ request: c.request, edited: c.edited as never, text: c.text, existing: c.existing as never, created: c.created, guard: guardReason })
    assert.deepEqual({ ...result }, c.result)
    if (result.outcome !== 'edit') return
    // The rid of an edit is the rid a capture of the edited text gets, origin=explicit.
    assert.equal(result.rid, guideRid(guideFingerprint({ channel: c.edited.channel, subject: c.edited.labels.subject!, text: c.text })))
    assert.equal(result.post === null, c.existing !== null, 'an edit posts a record only when none has its rid')
    assert.equal(c.request.act, c.edited.labels.act ?? null, 'an edit writes only from the act the user saw')
    assert.equal(result.supersede.set?.['superseded-by'], result.rid)
    assert.equal(result.supersede.set?.edit, c.request.id, 'the supersede records the request')
    const existing = c.existing?.labels
    const target = existing ? (result.activate ? applyChange(existing, result.activate) : existing) : result.post!.labels
    assert.deepEqual({ edited: applyChange(c.edited.labels, result.supersede), target }, c.after)
    // The user acted: the target is active and explicit, and records the request, so a retry does not write it again.
    assert.deepEqual([target.state, target.origin, target.edit], ['active', 'explicit', c.request.id])
    if (existing && existing.edit !== c.request.id) assert.equal(Number(target.act), Number(existing.act ?? '0') + 1, 'act is raised')
    if (existing?.state === 'withdrawn') {
      // The contrast: an agent's capture of a withdrawn record is refused, a UI edit reaching it reactivates it.
      assert.equal(c.recapture?.outcome, 'refused')
      assert.deepEqual(recapture({ labels: existing as never, explicit: true }), c.recapture)
    }
    if (existing?.state === 'archived') {
      // The write of an explicit capture of that archived record, and the request ID.
      const captured = recapture({ labels: existing as never, explicit: true })
      assert.ok(captured.outcome === 'reactivate' && result.activate)
      const { edit, ...set } = result.activate.set ?? {}
      assert.equal(edit, c.request.id)
      assert.deepEqual(captured.change, { ...result.activate, set })
      assert.deepEqual(c.recapture, captured)
    }
  })
}

for (const c of fixture.promotion) {
  test(`guide.json promotion: ${c.name}`, () => assert.equal(promotedState(c), c.state))
}

for (const c of fixture.sources) {
  test(`guide.json source: ${c.name}`, () => assert.deepEqual(observationSource(c.source), { src: c.src, counts: c.counts }))
}

for (const c of fixture.observations) {
  test(`guide.json observation ID: ${c.name}`, () => assert.equal(observationId(c), c.id))
}

test('guide.json lifecycle: each label write is the one the code gives, and a refused step gives none', () => {
  for (const step of fixture.lifecycle.sequences.flatMap(({ steps }) => steps)) {
    const before = guideRecordLabels.parse(step.before)
    const expected = step.transition === 'pin' ? pinChange(true)
      : step.transition === 'unpin' ? pinChange(false)
        : step.transition === 'supersede' ? guideLifecycle.supersede(before, step.replacement ?? '')
          : guideLifecycle[step.transition](before)
    assert.deepEqual(step.change, expected, step.name)
    assert.deepEqual(applyChange(step.before, step.change), step.after, step.name)
    assert.deepEqual(guideRecordLabels.parse(step.after), step.after, step.name)
  }
  for (const race of fixture.lifecycle.races) {
    const before = guideRecordLabels.parse(race.record.labels)
    assert.deepEqual(race.first.change, guideLifecycle[race.first.transition](before), race.name)
    assert.deepEqual(race.stale.change, guideLifecycle[race.stale.transition](before), `${race.name}: built from the same read`)
    assert.deepEqual(applyChange(race.record.labels, race.first.change), race.after, race.name)
  }
  for (const { name, transition, labels: current } of fixture.lifecycle.refused) {
    const result = transition === 'supersede' ? guideLifecycle.supersede(current, 'g-0') : guideLifecycle[transition](current)
    assert.equal(result, null, name)
  }
})

test('guide.json lifecycle on a real board, as the tailnet login: promote, retire, undo, and supersede each raise act, and a stale write changes nothing', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', () => {})
  const request = server.tailnet.request
  const message = z.object({ message: z.object({ id: z.string(), labels: labels }) })
  const { post: root, observation } = fixture.capture.record

  const created = await request('/messages', { method: 'POST', body: { channel: root.channel, id: root.id, text: root.text, labels: root.labels } })
  assert.equal(created.status, 201, created.body)
  const { id } = message.parse(JSON.parse(created.body)).message
  // The observation's derived ID makes a repeat a replay: one reply, however often it is posted.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reply = await request('/messages', { method: 'POST', body: { re: id, ...observation.post } })
    assert.ok(reply.status === 200 || reply.status === 201, reply.body)
  }
  assert.equal((await board().thread(id)).replies.length, 1)

  for (const sequence of fixture.lifecycle.sequences) {
    // The first sequence's record is the capture above: posting it again replays it.
    const posted = await request('/messages', { method: 'POST', body: { channel: sequence.record.channel, id: sequence.record.id, text: sequence.record.text, labels: sequence.record.labels } })
    assert.ok(posted.status === 200 || posted.status === 201, posted.body)
    const recordId = message.parse(JSON.parse(posted.body)).message.id
    const current = async () => (await board().thread(recordId)).message.labels
    assert.deepEqual(await current(), sequence.record.labels, sequence.name)
    for (const step of sequence.steps) {
      assert.deepEqual(await current(), step.before, step.name)
      const write = await request(`/messages/${recordId}/labels`, { method: 'POST', body: step.change })
      assert.equal(write.status, 200, `${step.name}: ${write.body}`)
      assert.deepEqual(await current(), step.after, step.name)
      if (step.change.if === undefined) {
        assert.equal(step.after.act, step.before.act, `${step.name}: a pin leaves act`)
        continue
      }
      assert.equal(Number(step.after.act), Number(step.before.act ?? '0') + 1, `${step.name}: act is raised by one`)
      // The same write again holds on the state and act it read, which are gone: 409, nothing changes.
      const stale = await request(`/messages/${recordId}/labels`, { method: 'POST', body: step.change })
      assert.equal(stale.status, 409, `${step.name}: ${stale.body}`)
      assert.match(stale.body, /label_conflict/)
      assert.deepEqual(await current(), step.after, step.name)
    }
  }

  // Two writers read the same record: the first write lands, the stale one answers 409 and changes nothing.
  for (const race of fixture.lifecycle.races) {
    const { record: raced } = race
    const posted = await request('/messages', { method: 'POST', body: { channel: raced.channel, id: raced.id, text: raced.text, labels: raced.labels } })
    assert.equal(posted.status, 201, posted.body)
    const racedId = message.parse(JSON.parse(posted.body)).message.id
    assert.equal((await request(`/messages/${racedId}/labels`, { method: 'POST', body: race.first.change })).status, 200, race.name)
    const stale = await request(`/messages/${racedId}/labels`, { method: 'POST', body: race.stale.change })
    assert.equal(stale.status, 409, `${race.name}: ${stale.body}`)
    assert.match(stale.body, /label_conflict/)
    assert.deepEqual((await board().thread(racedId)).message.labels, race.after, race.name)
  }

  // A project channel takes the same writes; its name is the lowercase repo.
  const project = captureRecord({ ...fixture.capture.record.input, channel: guideChannelFor('Example/Project') ?? assert.fail('a project channel') })
  const projectPost = await request('/messages', { method: 'POST', body: { channel: project.channel, id: project.id, text: project.text, labels: project.labels } })
  assert.equal(projectPost.status, 201, projectPost.body)
  const projectId = message.parse(JSON.parse(projectPost.body)).message.id
  assert.equal((await board().thread(projectId)).message.channel, 'guide/gh/example/project')
})

test('guide.json lanes: each request holds only the fields the fixture names', async () => {
  const { record, observation, used, miss, todo } = fixture.lanes
  const named = (list: readonly string[], key: string) => list.includes(key) || list.some((pattern) => pattern.endsWith('<event>') && key.startsWith(pattern.slice(0, -'<event>'.length)))
  assert.ok(guideChannel.safeParse(record.channel).success)
  assert.equal(record.example.channel, record.channel)
  guideRecordLabels.parse(record.example.labels)
  for (const key of Object.keys(record.example.labels)) assert.ok(named(record.labels, key), key)
  for (const example of [observation.example, miss.example]) {
    assert.deepEqual(Object.keys(observationLabels.parse(example.labels)).sort(), [...observation.labels].sort())
    assert.equal(example.labels.ctx, observation.ctx)
  }
  assert.deepEqual(miss.labels, observation.labels)
  assert.equal(miss.example.text, miss.text)
  assert.deepEqual(Object.keys(used.example.set ?? {}).map((key) => key.replace(/^used\.[^.]+$/, used.label)), [used.label])
  assert.deepEqual(Object.keys(used.example).sort(), ['set'])
  guideRecordLabels.parse({ ...record.example.labels, ...used.example.set })
  // The work-lane todo is the intents.json case the app accepts, with exactly these fields.
  assert.deepEqual(Object.keys(intentSchema.parse(todo.example)).sort(), [...todo.fields].sort())
  const intents = z.object({ cases: z.array(z.object({ intent: z.record(z.string(), z.unknown()), refused: z.string().optional() })) }).parse(read('intents.json'))
  const accepted = intents.cases.find(({ intent, refused }) => intent.work === 1 && refused === undefined)
  assert.deepEqual(accepted?.intent, todo.example)
})

test('guide.json UI edits on a real board, as the tailnet login: an edit, an edit back to the older wording, and a replay of each request', async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', () => {})
  const request = server.tailnet.request
  const message = z.object({ message: z.object({ id: z.string(), labels }) })
  const [edit, back] = fixture.capture.edits
  assert.ok(edit?.result.outcome === 'edit' && back?.result.outcome === 'edit' && edit.after && back.after)
  const ids = new Map<string, string>()
  const postRoot = async (channel: string, id: string, text: string, rootLabels: Record<string, string>) => {
    const posted = await request('/messages', { method: 'POST', body: { channel, id, text, labels: rootLabels } })
    assert.equal(posted.status, 201, posted.body)
    ids.set(id, message.parse(JSON.parse(posted.body)).message.id)
  }
  const labelsOf = async (rid: string) => (await board().thread(ids.get(rid)!)).message.labels
  const write = async (rid: string, labelChange: z.infer<typeof change>) => {
    const written = await request(`/messages/${ids.get(rid)}/labels`, { method: 'POST', body: labelChange })
    assert.equal(written.status, 200, written.body)
  }
  // The record the user edits holds the older wording, the text of the edit back.
  await postRoot(edit.edited.channel, edit.edited.labels.rid!, back.text, edit.edited.labels)
  const { post } = edit.result
  assert.ok(post)
  await postRoot(post.channel!, post.id, post.text, post.labels)
  await write(edit.edited.labels.rid!, edit.result.supersede)
  assert.deepEqual({ edited: await labelsOf(edit.edited.labels.rid!), target: await labelsOf(post.id) }, edit.after)
  // The edit back posts nothing: it reactivates the superseded record, then supersedes the edited one.
  assert.equal(back.result.post, null)
  assert.ok(back.result.activate)
  const older = back.existing!.labels.rid!
  await write(older, back.result.activate)
  await write(back.edited.labels.rid!, back.result.supersede)
  assert.deepEqual({ edited: await labelsOf(back.edited.labels.rid!), target: await labelsOf(older) }, back.after)
  // Each write held on the state and act it read: again, it answers 409 and changes nothing.
  for (const [rid, change] of [[older, back.result.activate], [back.edited.labels.rid!, back.result.supersede]] as const) {
    const stale = await request(`/messages/${ids.get(rid)}/labels`, { method: 'POST', body: change })
    assert.equal(stale.status, 409, stale.body)
  }
  // A replay of either request reads the board as it is now: the first is stale, the second is done.
  const live = async (rid: string) => {
    const { message: root } = await board().thread(ids.get(rid)!)
    return { text: root.text, labels: root.labels }
  }
  for (const [replayed, outcome] of [[edit, 'conflict'], [back, 'unchanged']] as const) {
    const edited = await live(replayed.edited.labels.rid!)
    const rid = replayed.result.outcome === 'edit' ? replayed.result.rid : ''
    const result = uiEdit({
      request: replayed.request, edited: { channel: replayed.edited.channel, labels: edited.labels as never }, text: replayed.text,
      existing: await live(rid) as never, created: replayed.created, guard: guardReason,
    })
    assert.equal(result.outcome, outcome, replayed.name)
  }
  assert.deepEqual({ edited: await labelsOf(back.edited.labels.rid!), target: await labelsOf(older) }, back.after, 'a replay writes nothing')
})

test("guide.json record labels at Board's limits: the client's schema and a real Board agree on every example", async (t) => {
  const server = await startBoardServer()
  t.after(server.stop)
  process.env.BOARD_URL = server.url
  process.env.XDG_CONFIG_HOME = server.configHome
  await setupBoard(board(), 'user@example.com', () => {})
  const examples = [...fixture.recordLabels.valid.map((c) => ({ ...c, valid: true })), ...fixture.recordLabels.invalid.map((c) => ({ ...c, valid: false }))]
  for (const [index, { name, labels: candidate, valid }] of examples.entries()) {
    assert.equal(guideRecordLabels.safeParse(candidate).success, valid, name)
    // Only the Board-level limits decide a post: a value or key Board refuses must be one the schema refuses.
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: 'guide/global', id: `limit-${index}`, text: 'A learning.', labels: candidate } })
    if (valid) assert.equal(response.status, 201, `${name}: ${response.body}`)
    else if (response.status !== 201) assert.equal(response.status, 400, `${name}: ${response.body}`)
  }
  for (const c of fixture.capture.text) {
    const { name, refused } = c
    const text = captureText(c)
    const response = await server.tailnet.request('/messages', { method: 'POST', body: { channel: 'guide/global', text } })
    if (response.status !== 201) assert.notEqual(refused, null, `${name}: Board refuses it (${response.status}), so capture must too`)
  }
})

test('guide.json record labels and bundles: valid examples parse, invalid ones are refused', () => {
  for (const { name, labels: valid } of fixture.recordLabels.valid) assert.deepEqual(guideRecordLabels.parse(valid), valid, name)
  for (const { name, labels: invalid } of fixture.recordLabels.invalid) assert.equal(guideRecordLabels.safeParse(invalid).success, false, name)
  for (const { name, bundle } of fixture.bundles.valid) assert.deepEqual(migrationBundle.parse(bundle), bundle, name)
  for (const { name, bundle } of fixture.bundles.invalid) assert.equal(migrationBundle.safeParse(bundle).success, false, name)
})

test('guide.json migrated rids cover kept, merged, and rewritten records, each with a preview edit', () => {
  for (const kind of ['kept', 'merged', 'rewritten'] as const) {
    assert.ok(fixture.migration.rids.some((c) => c.kind === kind && c.rid !== null && c.edited !== null), kind)
  }
})

for (const c of fixture.migration.rids) {
  test(`guide.json migrated rid: ${c.name}`, () => {
    const mapped = migratedRid(c.planned)
    assert.deepEqual(mapped, c.channel === null || c.rid === null
      ? { refused: c.planned.scope === 'project' ? guideRepoRefusal(c.planned.repo) : null }
      : { channel: c.channel, rid: c.rid })
    if (c.kind === 'kept') {
      assert.equal(c.sources.length, 1)
      const { id: _id, ...source } = c.sources[0]!
      assert.deepEqual(source, c.planned, 'a kept record is its source')
    }
    if (c.kind === 'merged') assert.ok(c.sources.length >= 2, 'a merge has two sources or more')
    if (c.channel === null || c.rid === null) return
    const captured = (text: string) => guideRid(guideFingerprint({ channel: c.channel!, subject: c.planned.subject, text }))
    // A fresh capture of the planned text finds the migrated record. An edit in the preview keeps the
    // rid, so a capture of the edited text is another record. A merged or rewritten record's sources
    // stay linked through mig.<n> and the source list, not through its rid.
    assert.equal(captured(c.planned.text), c.rid)
    if (c.edited !== null) assert.notEqual(captured(c.edited), c.rid)
    if (c.kind !== 'kept') for (const { text } of c.sources) assert.notEqual(captured(text), c.rid, text)
  })
}

test('guide.json migrated rid collisions: two planned outputs with one rid, and the refusal that names both lines', () => {
  const { rule, cases } = fixture.migration.collisions
  assert.match(rule, /migrate plan/)
  assert.match(rule, /migrate apply/)
  for (const c of cases) {
    const rids = c.outputs.map(({ planned }) => migratedRid(planned))
    for (const mapped of rids) assert.deepEqual(mapped, { channel: (rids[0] as { channel: string }).channel, rid: c.rid }, c.name)
    assert.notEqual(c.outputs[0]?.planned.text, c.outputs[1]?.planned.text, 'the texts differ, the learning does not')
    for (const { line } of c.outputs) assert.match(c.message, new RegExp(`\\b${line}\\b`), c.name)
    assert.match(c.message, new RegExp(c.rid))
    assert.match(c.message, /merge them in the preview/)
  }
})

test('guide.json migration: the source list and receipt labels are the ones devchat-host migrate writes', () => {
  const { sourceList: list, receipt } = fixture.migration
  assert.deepEqual(list.query, Object.entries(sourceList.labels).map(([key, value]) => `${key}=${value}`))
  assert.deepEqual(receipt.query, [`kind=${migrationReceipt.kind}`, 'plan=<sha256>'])
  assert.deepEqual(Object.keys(receipt.example).sort(), Object.keys(receipt.labels).sort())
  assert.equal(receipt.example.kind, migrationReceipt.kind)
  for (const { name, ids, digest } of receipt.digests) assert.equal(sourceListDigest(ids), digest, name)
  assert.equal(receipt.digests[0]?.digest, createHash('sha256').update('').digest('hex'), 'an empty list hashes the empty string')
  assert.equal(receipt.example.records, recordsDigest(''), 'a plan that posts no record binds the empty records file')
  // The receipt parts: their labels, and the example's lines rebuild its records file's digest.
  assert.deepEqual(receipt.parts.labels, { source: { part: receiptParts.source }, record: { part: receiptParts.record, line: '<n>' } })
  const { example } = receipt.parts
  assert.equal(sourceListDigest(example.sources), example.digest)
  const recordsFile = example.records.map((line) => `${line}\n`).join('')
  assert.equal(recordsDigest(recordsFile), example.recordsDigest)
  assert.equal(parsePlannedRecords(recordsFile).length, example.records.length, 'each example line is a records line')
  // test/host-migrate.test.ts reads a real board with these queries and rebuilds both digests from the parts.
})

test('guide.json contract: guidance writes need the contract the app reports', async () => {
  const { appInfo } = await import('../src/host/verify.ts')
  assert.equal(fixture.contract.minimum, 3)
  // test/app.test.ts proves the app reports contract 3; devchat-host verify accepts it.
  assert.equal(appInfo.shape.contract.safeParse(fixture.contract.minimum).success, true)
})
