// devchat's guidance contract against fixtures/guide.json, case by case, and against Field Guide
// itself: those cases compare devchat's port with what Field Guide's real CLI decided on the same
// captures, recorded in field-guide/guide.json by field-guide/record.mjs.
// Run alone with `node --test test/plugin/guide.test.mjs`.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { guardReason } from '../../plugin/skills/devchat/scripts/devchat.mjs'
import {
  applyChange, captureRecord, captureTextRefusal, changeHeld, fingerprintOf, globalChannel, guidanceSwitched, guideChannelFor, guideLifecycle, guideRepoRefusal,
  isObservationLabels, isGuideRecordLabels, localRidOf, observationId, observationPost, observationSource, pinChange, promotedState, rankGuidance, recapture, ridOf,
} from '../../plugin/skills/devchat/scripts/devchat-guide.mjs'
import { mixedCaseSteps, promotionCases, rankingCaptures, rankingQueries } from './field-guide/cases.mjs'

const guide = JSON.parse(readFileSync(fileURLToPath(new URL('../../fixtures/guide.json', import.meta.url)), 'utf8'))

const root = mkdtempSync(join(tmpdir(), 'devchat-guide-'))
after(() => rmSync(root, { recursive: true, force: true }))

// What Field Guide's CLI decided for each case, recorded by field-guide/record.mjs.
const recorded = JSON.parse(readFileSync(fileURLToPath(new URL('field-guide/guide.json', import.meta.url)), 'utf8'))

/** Field Guide's decisions for a promotion case, from the recording made with these same steps. */
const fieldGuideRun = ({ steps, result }, current) => {
  assert.deepEqual(steps, current, 'the recording was made from these steps; rerun field-guide/record.mjs')
  return result
}

const channelOf = ({ scope = 'project', repo }) => guideChannelFor(scope === 'shared' ? undefined : `example/${repo}`)

/**
 * devchat's decisions for the same sequence: a record per fingerprint, one observation per source
 * (a manual note counts nothing), and `promotedState` after each capture. A source already
 * observed replays its observation's post, so it changes nothing, as Field Guide's
 * `duplicate-evidence` does.
 */
const devchatRun = (steps) => {
  const records = new Map()
  return steps.map(({ repo = 'one', learning, source, manual = false, explicit = false, generic, relationship, scope }) => {
    const channel = channelOf({ scope, repo })
    const fingerprint = fingerprintOf({ channel, subject: 'testing', text: learning })
    // The generic label is set when the root is posted, as captureRecord does, and never later.
    const entry = records.get(fingerprint) ?? { state: null, generic: Boolean(generic), observations: new Map() }
    records.set(fingerprint, entry)
    if (entry.observations.has(source)) return { fingerprint, state: entry.state }
    const labels = observationPost({ rid: 'g-0', signal: 'support', text: 'support', source: manual ? { kind: 'manual', label: source } : { kind: 'session', harness: 'codex', sessionId: source }, ctx: `example/${repo}` }).labels
    entry.observations.set(source, labels)
    entry.state = promotedState({ current: entry.state, explicit, relationship, channel, generic: entry.generic, observations: [...entry.observations.values()] })
    return { fingerprint, state: entry.state }
  })
}

for (const [name, steps] of Object.entries(promotionCases)) {
  test(`promotion matches Field Guide: ${name}`, () => {
    assert.deepEqual(devchatRun(steps), fieldGuideRun(recorded.promotion[name], steps))
  })
}

test('ranking matches Field Guide: subject, linked subject, then query overlap', () => {
  const { captures, guidance, retrievals } = recorded.ranking
  assert.deepEqual(captures, rankingCaptures, 'the recording was made from these captures; rerun field-guide/record.mjs')
  assert.deepEqual(new Set(Object.keys(recorded.promotion)), new Set(Object.keys(promotionCases)), 'one recording per promotion case')
  const ridOfId = (id) => `g-${id.replace(/^guidance:v1:/u, '').slice(0, 32)}`
  const records = guidance.map((guidance) => ({
    rid: ridOfId(guidance.id),
    channel: guidance.scope.kind === 'shared' ? globalChannel : 'guide/gh/example/one',
    text: guidance.learning,
    labels: { state: guidance.status, subject: guidance.subjectKey, created: guidance.updatedAt, ...(guidance.linkedSubjects ? { linked: guidance.linkedSubjects.join(',') } : {}) },
  }))
  assert.deepEqual(retrievals.map(({ subject, query }) => [subject, query]), rankingQueries)
  for (const { subject, query, ids } of retrievals) {
    const expected = ids.map(ridOfId)
    assert.deepEqual(rankGuidance({ records, repo: 'example/one', subject, query }).map(({ rid }) => rid), expected, `${subject} ${query ?? ''}`)
  }
})

test('a mixed-case origin hashes its lowercased identity, so its fingerprint differs from its Field Guide ID', () => {
  const [{ fingerprint }] = fieldGuideRun(recorded.mixedCase, mixedCaseSteps)
  const hash = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
  assert.equal(fingerprint, hash([1, 'project:remote:github.com/Example/Mixed', 'testing', 'verify keyboard behavior']), 'Field Guide keeps the case')
  const channel = guideChannelFor('Example/Mixed')
  assert.equal(channel, 'guide/gh/example/mixed')
  assert.equal(fingerprintOf({ channel, subject: 'testing', text: ' Verify   keyboard behavior! ' }), hash([1, 'project:remote:github.com/example/mixed', 'testing', 'verify keyboard behavior']))
})

// guide.json, case by case.

test("guide.json channels: a repo's lowercased channel, or the reason it has none", () => {
  for (const { name, repo, channel, refused } of guide.channels) {
    assert.equal(guideChannelFor(repo ?? undefined), channel, name)
    if (repo !== null) assert.equal(guideRepoRefusal(repo), refused, name)
  }
})

test('guide.json fingerprints and rids', () => {
  for (const { name, subject, text, channel, fingerprint, rid } of guide.fingerprints) {
    assert.equal(fingerprintOf({ channel, subject, text }), fingerprint, name)
    assert.equal(ridOf({ channel, subject, text }), rid, name)
    assert.equal(localRidOf({ repo: channel === globalChannel ? null : channel.slice('guide/gh/'.length), subject, text }), rid, `${name}: a local record gets the same rid`)
  }
  assert.equal(localRidOf({ repo: 'Example/Project.Docs', subject: 'testing', text: 'Keep it.' }), localRidOf({ repo: 'example/project.docs', subject: 'testing', text: 'Keep it.' }), 'case never splits a scope')
})

test('guide.json sources and observation IDs', () => {
  for (const { name, source, src, counts } of guide.sources) assert.deepEqual(observationSource(source), { src, counts }, name)
  for (const { name, rid, signal, src, id } of guide.observations) assert.equal(observationId({ rid, signal, src }), id, name)
})

test('guide.json capture record: the root and its first observation', () => {
  const { record } = guide.capture
  assert.deepEqual(captureRecord(record.input), record.post)
  assert.equal(isGuideRecordLabels(record.post.labels), true)
  assert.deepEqual(observationPost(record.observation.input), record.observation.post)
  assert.equal(isObservationLabels(record.observation.post.labels), true)
  assert.equal(isObservationLabels({ ...record.observation.post.labels, ctx: 'Example/Project' }), false, 'ctx is lowercase')
  assert.equal(isObservationLabels({ ...record.observation.post.labels, extra: '1' }), false, 'no other labels')
})

test('guide.json capture text refusals, with the general guard', () => {
  for (const { name, text, codeUnits, refused } of guide.capture.text) {
    assert.equal(captureTextRefusal(text ?? String.fromCharCode(...codeUnits), guardReason), refused, name)
  }
})

test('guide.json recapture by state', () => {
  for (const { name, labels, explicit, result } of guide.capture.recapture) assert.deepEqual(recapture({ labels, explicit }), result, name)
  assert.equal(recapture({ labels: { rid: 'g-0', state: 'gone' }, explicit: true }).outcome, 'refused', 'an unknown state')
})

test('guide.json promotion', () => {
  for (const { name, state, ...input } of guide.promotion) assert.equal(promotedState(input), state, name)
})

const transitionChange = ({ transition, before, replacement }) => {
  if (transition === 'pin' || transition === 'unpin') return pinChange(transition === 'pin')
  return guideLifecycle[transition](before, replacement)
}
const holds = (labels, condition = {}) => Object.entries(condition).every(([key, value]) => (labels[key] ?? null) === value)

test("guide.json lifecycle: each step's write, its result, and the races and refusals", () => {
  for (const { name, steps } of guide.lifecycle.sequences) {
    for (const step of steps) {
      const change = transitionChange(step)
      assert.deepEqual(change, step.change, `${name}: ${step.name}`)
      assert.equal(holds(step.before, change.if), true, `${name}: ${step.name} holds on what it read`)
      assert.deepEqual(applyChange(step.before, change), step.after, `${name}: ${step.name}`)
      assert.equal(changeHeld(step.after, change), true, `${name}: ${step.name} is held after it lands`)
      assert.equal(isGuideRecordLabels(step.after), true, `${name}: ${step.name}`)
    }
  }
  for (const { name, record, first, stale, after } of guide.lifecycle.races) {
    assert.deepEqual(guideLifecycle[first.transition](record.labels), first.change, name)
    assert.deepEqual(guideLifecycle[stale.transition](record.labels), stale.change, name)
    const landed = applyChange(record.labels, first.change)
    assert.deepEqual(landed, after, name)
    assert.equal(holds(landed, stale.change.if), false, `${name}: the stale write answers 409`)
    assert.equal(changeHeld(landed, stale.change), false, `${name}: and it did not land`)
  }
  for (const { name, transition, labels } of guide.lifecycle.refused) assert.equal(guideLifecycle[transition](labels, 'g-0'), null, name)
})

test('guide.json record labels', () => {
  for (const { name, labels } of guide.recordLabels.valid) assert.equal(isGuideRecordLabels(labels), true, name)
  for (const { name, labels } of guide.recordLabels.invalid) assert.equal(isGuideRecordLabels(labels), false, name)
})

test('the switch flag reads as switched only when it is exactly the flag migrate local writes', () => {
  const stateDir = mkdtempSync(join(root, 'state-'))
  const write = (value) => writeFileSync(join(stateDir, 'switch.json'), typeof value === 'string' ? value : JSON.stringify(value))
  const flag = { schema: 1, guidance: 'devchat', at: '2026-12-02T00:00:00Z', plan: 'a'.repeat(64) }
  assert.equal(guidanceSwitched(stateDir), false, 'absent')
  write(flag)
  assert.equal(guidanceSwitched(stateDir), true)
  for (const changed of [{ ...flag, guidance: 'field-guide' }, { ...flag, schema: 2 }, { ...flag, extra: 1 }, [flag], 'not json']) {
    write(changed)
    assert.equal(guidanceSwitched(stateDir), false, JSON.stringify(changed))
  }
  rmSync(join(stateDir, 'switch.json'))
  mkdirSync(join(stateDir, 'switch.json'))
  assert.equal(guidanceSwitched(stateDir), false, 'a directory')
})
