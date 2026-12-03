// devchat migrate collect and plan (R3.4a): the store reader, the bundle, the work path, items,
// plan checks, the resolved plan, and its hash, against fixtures/guide.json, synthetic Field Guide
// stores, and a store Field Guide's real CLI built (recorded in field-guide/migrate.json). No test
// opens a network connection.
// Run alone with `node --test test/plugin/migrate.test.mjs`.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { migrationBundle } from '../../src/shared/layout.ts'
import { migratedRid } from '../../plugin/skills/devchat/scripts/devchat-guide.mjs'
import {
  bundleProblem, fieldGuidePlugins, itemsOf, planHash, planProblem, readFieldGuideStore, receiptPartsOf, resolvePlan, sourceListDigest,
} from '../../plugin/skills/devchat/scripts/devchat-migrate.mjs'
import { storeCaptures, storeTriggers } from './field-guide/cases.mjs'
import { guardReason } from '../../plugin/skills/devchat/scripts/devchat.mjs'
import { bundleRecord, fid, idOf, sha256, shared, storeFingerprintOf, tools, writeStore } from './fg-store.mjs'

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const fixture = (name) => readJson(fileURLToPath(new URL(`../../fixtures/${name}`, import.meta.url)))
const guide = fixture('guide.json')
const guardFixture = fixture('guard.json')
const launcher = fileURLToPath(new URL('../../plugin/skills/devchat/scripts/devchat.sh', import.meta.url))
const preload = pathToFileURL(fileURLToPath(new URL('no-network.mjs', import.meta.url))).href
const root = mkdtempSync(join(tmpdir(), 'devchat-migrate-'))
after(() => rmSync(root, { recursive: true, force: true }))

const term = 'zzcorpterm'
// Assertions on values that may hold the term print only their label on failure.
const quietTrue = (value, label) => assert.ok(value, label)
const lacksTerm = (text, label) => quietTrue(!text.toLowerCase().includes(term), label)

// One machine: a home with a config, a state directory, and a network log.
let machines = 0
const machine = ({ name, config = {} }) => {
  machines += 1
  const home = join(root, `m${machines}-${name}`)
  mkdirSync(join(home, 'config', 'devchat'), { recursive: true })
  writeFileSync(join(home, 'config', 'devchat', 'config.json'), JSON.stringify({ machine: name, githubLogin: 'example-owner', ...config }))
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_STATE_HOME: join(home, 'state'),
    DEVCHAT_NODE: process.execPath,
    DEVCHAT_TEST_NETWORK_LOG: join(home, 'network.log'),
    NODE_OPTIONS: `--import=${preload}`,
  }
  const migrateDir = join(home, 'state', 'devchat', 'migrate')
  const configFile = join(home, 'config', 'devchat', 'config.json')
  return {
    name,
    home,
    env,
    migrateDir,
    configure: (changes) => writeFileSync(configFile, JSON.stringify({ ...readJson(configFile), ...changes })),
    terms: join(home, 'config', 'devchat', 'terms.txt'),
    run: (args, input = '') => spawnSync('/bin/sh', [launcher, ...args], { cwd: home, input, encoding: 'utf8', env }),
    files: () => (existsSync(migrateDir) ? readdirSync(migrateDir, { recursive: true }).filter((name) => name.endsWith('.json') || name.endsWith('.txt')) : []),
    networkCalls: () => (existsSync(env.DEVCHAT_TEST_NETWORK_LOG) ? readFileSync(env.DEVCHAT_TEST_NETWORK_LOG, 'utf8') : ''),
  }
}
const ok = (result) => {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const collect = ({ node, store, args = [], input }) => ok(node.run(['migrate', 'collect', '--guide-root', store, ...args], input))
const bundleOn = (node, late = false) => readJson(join(node.migrateDir, `bundle-${node.name}${late ? '-late' : ''}.json`))
// Copies each machine's bundle into the host's `bundles/`.
const moveBundles = (host, nodes) => {
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  for (const node of nodes) writeFileSync(join(host.migrateDir, 'bundles', `${node.name}.json`), JSON.stringify(bundleOn(node)))
}
const writePlan = (host, plan) => {
  const path = join(host.home, `plan-${sha256(JSON.stringify(plan)).slice(0, 8)}.json`)
  writeFileSync(path, JSON.stringify(plan))
  return path
}
const frozenPlans = (host) => (existsSync(join(host.migrateDir, 'plans')) ? readdirSync(join(host.migrateDir, 'plans')) : [])

test('M0: the bundle check takes every valid bundle and refuses every invalid one', () => {
  for (const { name, bundle } of guide.bundles.valid) assert.equal(bundleProblem(bundle), null, name)
  for (const { name, bundle } of guide.bundles.invalid) assert.notEqual(bundleProblem(bundle), null, name)
})

test('M0: migratedRid gives each migration.rids channel and rid, and an edit keeps it', () => {
  for (const { name, planned, channel, rid } of guide.migration.rids) {
    const result = migratedRid(planned)
    assert.deepEqual(channel === null ? result.channel : result, channel === null ? undefined : { channel, rid }, name)
    if (channel === null) assert.match(result.refused, /stays local/u, name)
  }
})

test('M0: sourceListDigest gives each migration.receipt.digests value', () => {
  for (const { name, ids, digest } of guide.migration.receipt.digests) assert.equal(sourceListDigest(ids), digest, name)
})

test('M0: a store built with the real Field Guide CLI reads as the synthetic one', () => {
  // The store Field Guide's CLI built for these captures, recorded by field-guide/record.mjs.
  const { store: { captures, triggers, ids, files } } = JSON.parse(readFileSync(fileURLToPath(new URL('field-guide/migrate.json', import.meta.url)), 'utf8'))
  assert.deepEqual([captures, triggers], [storeCaptures, storeTriggers], 'the recording was made from these captures; rerun field-guide/record.mjs')
  const real = join(root, 'fg-real')
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(real, path, '..'), { recursive: true })
    writeFileSync(join(real, path), text)
  }
  const fromCli = readFieldGuideStore(real).records.sort((left, right) => ids.indexOf(left.id) - ids.indexOf(right.id))
  const today = fromCli[0].created
  const synthetic = readFieldGuideStore(writeStore(join(root, 'fg-synthetic'), [
    { text: captures[0].learning, status: fromCli[0].state, explicit: true, created: today, triggers: ['handoff', 'pr-merged'] },
    { scope: 'project', identity: 'remote:github.com/Example-Owner/Tools', text: captures[1].learning, status: fromCli[1].state, created: today },
  ])).records
  assert.deepEqual(fromCli.map(({ id }) => id), ids)
  assert.deepEqual(fromCli, synthetic)
  assert.equal(fromCli[0].origin, 'explicit')
})


test('collect: a personal machine bundles shared and allowlisted project records and holds the rest by class', () => {
  const node = machine({ name: 'laptop', config: { allowlist: ['example-owner'] } })
  const store = writeStore(join(root, 'store-personal'), [
    shared('Run the tests before you open a pull request.', { triggers: ['pr-created'], confirmed: true }),
    shared('Read /home/someone/notes first.'),
    tools('example-owner/tools', 'Name the migration in the release notes.'),
    tools('other-owner/tools', 'Tag the release.'),
    tools('example-owner/site.docs', 'Build the docs.'),
    { scope: 'project', identity: 'remote:gitlab.com/example-owner/tools', subject: 'testing', text: 'Run the linter.' },
    { scope: 'project', identity: 'common-dir:/tmp/x', subject: 'testing', text: 'Run the build.' },
  ])
  const output = collect({ node, store })
  assert.match(output, /^Bundling as a personal machine/u)
  assert.match(output, /bundled 2, held:guard 1, held:no-channel 1, held:not-github 2, held:off-allowlist 1/u)
  assert.match(output, /1 record\(s\) confirmed on this machine/u)
  const bundle = bundleOn(node)
  assert.equal(bundleProblem(bundle), null)
  assert.deepEqual(bundle.records.map(({ text, repo }) => [text, repo]), [
    ['Run the tests before you open a pull request.', undefined],
    ['Name the migration in the release notes.', 'example-owner/tools'],
  ])
  assert.deepEqual(bundle.records[0].triggers, ['pr-created'])
  assert.deepEqual(bundle.index, bundle.records.map(({ id, fingerprint }) => ({ id, fingerprint })))
  const manifest = readJson(join(node.migrateDir, 'collected.json'))
  assert.equal(manifest.records.length, 7)
  assert.equal(manifest.digest, bundle.digest)
  const rerun = node.run(['migrate', 'collect', '--guide-root', store])
  assert.equal(rerun.status, 1)
  assert.match(rerun.stderr, /collect --late/u)
  assert.equal(node.networkCalls(), '')
})

test('collect --late: bundles only new records, keeps an earlier late batch, records each change for replay, and writes nothing when nothing changed', () => {
  const node = machine({ name: 'desk' })
  const store = join(root, 'store-late')
  const kept = shared('Run the tests before you open a pull request.')
  const retired = shared('Squash before you merge.')
  writeStore(store, [kept, retired])
  collect({ node, store })
  assert.match(collect({ node, store, args: ['--late'] }), /have not changed/u)
  writeStore(store, [kept, { ...retired, status: 'withdrawn' }, shared('Link the issue in the pull request.')])
  collect({ node, store, args: ['--late'] })
  assert.deepEqual(bundleOn(node, true).records.map(({ text }) => text), ['Link the issue in the pull request.'])
  const manifest = readJson(join(node.migrateDir, 'collected.json'))
  assert.deepEqual(manifest.replay, [{ id: idOf(retired), from: 'active', to: 'withdrawn' }])
  assert.equal(manifest.records.filter(({ late }) => late).length, 1)
  assert.equal(manifest.digest, bundleOn(node, true).digest)
  assert.match(collect({ node, store, args: ['--late'] }), /have not changed/u)
  writeStore(store, [kept, { ...retired, status: 'withdrawn' }, shared('Link the issue in the pull request.', { status: 'withdrawn' }), shared('Name the reviewer.')])
  collect({ node, store, args: ['--late'] })
  assert.deepEqual(bundleOn(node, true).records.map(({ text, state }) => [text, state]), [['Link the issue in the pull request.', 'withdrawn'], ['Name the reviewer.', 'active']])
})

// M8's store: one record the host holds, one the host holds that holds the term (the last check
// drops it), one absent and clean, one absent with a URL, one absent with the term, and one
// project record.
const indexedWithTerm = shared(`Check with ${term} before you merge.`)
const workStore = (dir) => writeStore(dir, [
  shared('Run the tests before you open a pull request.'),
  indexedWithTerm,
  shared('Review the handoff before closing the thread.'),
  shared('See https://example.com/x for the steps.'),
  shared(`Ask the ${term} team before a release.`),
  tools('example-owner/tools', 'Name the migration in the release notes.'),
])
const hostIndex = (() => {
  const host = machine({ name: 'host-index' })
  const store = writeStore(join(root, 'store-host-index'), [shared('Run the tests before you open a pull request.'), indexedWithTerm])
  collect({ node: host, store })
  return join(host.migrateDir, 'bundle-host-index.json')
})()
const workMachine = ({ name, terms = true, config = {} }) => {
  const node = machine({ name, config: { lanes: 'on', ...config } })
  if (terms) {
    writeFileSync(node.terms, `${term}\n`)
    chmodSync(node.terms, 0o600)
  }
  return node
}
// Every file the machine wrote and every byte it printed lack the term.
const leaksNothing = (node, outputs) => {
  for (const [index, text] of outputs.entries()) lacksTerm(text, `output ${index + 1}`)
  for (const name of node.files()) lacksTerm(readFileSync(join(node.migrateDir, name), 'utf8'), name)
}

test('M8: on a work machine a record absent from the host index is bundled only after the guards, the term list, and an approval', () => {
  const texts = (node) => bundleOn(node).records.map(({ text }) => text)
  const store = workStore(join(root, 'store-work'))

  const unanswered = workMachine({ name: 'work-a' })
  const first = unanswered.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex])
  assert.equal(first.status, 0, 'the collect without an answer succeeds')
  quietTrue(/^1 {2}\{.*"text":"Review the handoff before closing the thread\."/mu.test(first.stdout) && !/^2 {2}\{/mu.test(first.stdout), 'only the clean record is offered')
  quietTrue(isDeepStrictEqual(texts(unanswered), ['Run the tests before you open a pull request.']), 'no answer bundles only the indexed record')
  quietTrue(first.stdout.includes('bundled 1, held:work 5'), 'the rest is held, the indexed record with the term too')
  leaksNothing(unanswered, [first.stdout, first.stderr])

  const answered = workMachine({ name: 'work-b' })
  const second = answered.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex], '1\n')
  quietTrue(second.status === 0 && texts(answered).length === 2, 'line 1 approved bundles the first two')
  leaksNothing(answered, [second.stdout, second.stderr])

  const agent = workMachine({ name: 'work-c' })
  const wrong = agent.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex, '--lines', '1', '--yes', '000000000000'])
  quietTrue(wrong.status === 1 && agent.files().length === 0, 'a wrong digest writes nothing')
  const digest = /^candidate digest: ([0-9a-f]{12})$/mu.exec(wrong.stdout)[1]
  const approved = agent.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex, '--lines', '1', '--yes', digest])
  quietTrue(approved.status === 0 && texts(agent).length === 2, 'the agent path bundles the approved line')
  leaksNothing(agent, [wrong.stdout, wrong.stderr, approved.stdout, approved.stderr])

  const closed = workMachine({ name: 'work-d', terms: false })
  const third = closed.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex], 'all\n')
  // Without a term list only the guards check the records the host already holds.
  quietTrue(third.status === 0 && isDeepStrictEqual(texts(closed).sort(), ['Run the tests before you open a pull request.', indexedWithTerm.text].sort()), 'no term list bundles only the indexed records')
  quietTrue(third.stdout.includes('with no term list'), 'the missing list is named')

  const named = workMachine({ name: `work-${term}` })
  const refused = named.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex])
  quietTrue(refused.status === 1 && named.files().length === 0, 'a machine name with the term refuses and writes nothing')
  leaksNothing(named, [refused.stdout, refused.stderr])

  const bare = workMachine({ name: 'work-e' })
  const noIndex = bare.run(['migrate', 'collect', '--guide-root', store])
  quietTrue(noIndex.status === 1 && noIndex.stderr.includes('--index') && bare.files().length === 0, 'a work machine without --index refuses')
  for (const node of [unanswered, answered, agent, closed, named, bare]) assert.equal(node.networkCalls(), '')
})

test('M8: the guard.json workLane cases decide which absent records a work machine may bundle', () => {
  const node = workMachine({ name: 'work-guard' })
  const store = writeStore(join(root, 'store-work-guard'), guardFixture.map(({ text }, index) => ({ scope: 'shared', subject: `case-${index}`, text })))
  ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex], 'all\n'))
  const bundled = new Set(bundleOn(node).records.map(({ subject }) => subject))
  for (const [index, { name, workLane }] of guardFixture.entries()) assert.equal(bundled.has(`case-${index}`), workLane, name)
})

// Pure plan fixtures: one bundle per machine, records as the bundle holds them.
const planOf = (outputs) => ({ schema: 1, outputs })
const check = ({ plan, items }) => planProblem({ plan, items, guardReason })

test('M1: identical copies dedupe to one item with every source, and wording variants group', () => {
  const host = machine({ name: 'host', config: { allowlist: ['example-owner'] } })
  const laptop = machine({ name: 'laptop', config: { allowlist: ['example-owner'] } })
  collect({ node: host, store: writeStore(join(root, 'store-m1-host'), [
    shared('Run the tests before you open a pull request.'),
    tools('example-owner/tools', 'Name the migration in the release notes.'),
  ]) })
  collect({ node: laptop, store: writeStore(join(root, 'store-m1-laptop'), [
    shared('  run the TESTS before you open a pull request! '),
    tools('Example-Owner/Tools', 'Name the migration in the release notes.', { status: 'candidate', explicit: true, created: '2026-10-01' }),
  ]) })
  moveBundles(host, [host, laptop])
  const output = ok(host.run(['migrate', 'plan', '--items', '--machines', 'host,laptop']))
  assert.equal(output.match(/^item /gmu).length, 2)
  const items = itemsOf([bundleOn(host), bundleOn(laptop)])
  const project = items.find(({ scope }) => scope === 'project')
  assert.equal(project.sources.length, 2, 'two repo identities, one item')
  assert.deepEqual([project.state, project.origin, project.created], ['active', 'explicit', '2026-10-01'])
  assert.deepEqual(project.variants, [{ text: 'Name the migration in the release notes.', machines: ['host', 'laptop'] }])
  const global = items.find(({ scope }) => scope === 'shared')
  assert.deepEqual(global.variants.map(({ machines: held }) => held), [['host'], ['laptop']])
  assert.equal(global.text, 'Run the tests before you open a pull request.', "the host's wording is kept")
  assert.equal(host.networkCalls(), '')
})

test('M2: plan --from refuses a plan that drops or repeats a source or sets a state, and writes no frozen plan', () => {
  const host = machine({ name: 'host', config: { allowlist: ['example-owner'] } })
  const store = writeStore(join(root, 'store-m2'), [
    shared('Run the tests before you open a pull request.'),
    shared('Run the linter before you open a pull request.', { status: 'candidate', triggers: ['pr-created'] }),
  ])
  collect({ node: host, store })
  moveBundles(host, [host])
  ok(host.run(['migrate', 'plan', '--items', '--machines', 'host']))
  const [active, candidate] = [idOf(shared('Run the tests before you open a pull request.')), idOf(shared('Run the linter before you open a pull request.'))]
  const refusals = [
    [planOf([{ action: 'keep', sources: [active] }]), `source ${candidate} is named by no output`],
    [planOf([{ action: 'keep', sources: [active] }, { action: 'keep', sources: [candidate] }, { action: 'retire', sources: [active] }]), 'is named twice, on lines 1 and 3'],
    [planOf([{ action: 'keep', sources: [active], state: 'candidate' }, { action: 'keep', sources: [candidate] }]), "line 1: an output's state comes from its sources"],
  ]
  for (const [plan, message] of refusals) {
    const result = host.run(['migrate', 'plan', '--from', writePlan(host, plan)])
    assert.equal(result.status, 1, message)
    assert.ok(result.stderr.includes(message), result.stderr)
  }
  assert.deepEqual(frozenPlans(host), [])
  const merged = planOf([{ action: 'merge', sources: [active, candidate], subject: 'pr-review', text: 'Run the tests and the linter before you open a pull request.' }])
  ok(host.run(['migrate', 'plan', '--from', writePlan(host, merged)]))
  const [frozenFile] = frozenPlans(host).filter((name) => !name.endsWith('.txt'))
  const frozen = readJson(join(host.migrateDir, 'plans', frozenFile))
  assert.equal(frozen.records.length, 1)
  assert.deepEqual(frozen.records[0].labels, {
    rid: frozen.records[0].rid, state: 'active', act: '1', subject: 'pr-review', origin: 'inferred', created: '2026-11-01', 'trigger.pr-created': '1', ...Object.fromEntries([active, candidate].sort().map((id, index) => [`mig.${index + 1}`, id])),
  })
  const { hash, ...hashed } = frozen
  assert.equal(frozenFile, `${hash}.json`)
  assert.equal(planHash(hashed), hash)
})

test('M2: plan checks refuse partial items, retired items outside retire, long keeps, cross-channel merges, refused text, and an unanswered ask', () => {
  const items = itemsOf([{ machine: 'host', records: [
    bundleRecord({ id: fid(1), text: 'Run the tests before you open a pull request.' }),
    bundleRecord({ id: fid(2), text: 'run the tests before you open a pull request' }),
    bundleRecord({ id: fid(3), text: 'Squash before you merge.', state: 'withdrawn' }),
    bundleRecord({ id: fid(4), text: 'x'.repeat(401) }),
    bundleRecord({ id: fid(5), scope: 'project', repo: 'example-owner/tools', text: 'Tag the release.' }),
  ] }])
  const rest = [{ action: 'retire', sources: [fid(3)] }, { action: 'retire', sources: [fid(4)] }, { action: 'keep', sources: [fid(5)] }]
  const cases = [
    [[{ action: 'keep', sources: [fid(1)] }, { action: 'keep', sources: [fid(2)] }, ...rest], 'line 1: names part of item'],
    [[{ action: 'keep', sources: [fid(1), fid(2)] }, { action: 'keep', sources: [fid(3)] }, ...rest.slice(1)], 'line 2: item'],
    [[{ action: 'keep', sources: [fid(1), fid(2)] }, rest[0], { action: 'keep', sources: [fid(4)] }, rest[2]], 'line 3: a keep takes one item'],
    [[{ action: 'merge', sources: [fid(1), fid(2), fid(5)], subject: 'pr-review', text: 'Tag it.' }, ...rest.slice(0, 2)], 'more than one channel'],
    [[{ action: 'rewrite', sources: [fid(1), fid(2)], text: 'Read /home/someone/notes.' }, ...rest], 'the text is refused: absolute home-directory path'],
    [[{ action: 'ask', a: [fid(1), fid(2)], b: [fid(5)] }, ...rest.slice(0, 2)], 'the ask has no answer'],
    [[{ action: 'keep', sources: [fid(1), fid(2)], reject: true }, ...rest], 'a keep takes only action, sources, edit'],
    [[{ action: 'keep', sources: [fid(1), fid(2), fid(9)] }, ...rest], `source ${fid(9)} is in no bundle`],
  ]
  for (const [outputs, message] of cases) {
    const problem = check({ plan: planOf(outputs), items })
    assert.ok(problem?.includes(message), `${message}: ${problem}`)
  }
  assert.equal(check({ plan: planOf([{ action: 'keep', sources: [fid(1), fid(2)] }, ...rest]), items }), null)
})

test('M3: a rewrite or merge takes the migration.rids rid of its planned text and the edited text', () => {
  for (const { name, kind, sources, planned, edited, rid, channel } of guide.migration.rids.filter(({ kind: k, channel: c }) => k !== 'kept' && c !== null)) {
    const items = itemsOf([{ machine: 'host', records: sources.map(({ id, scope, repo, subject, text }) => bundleRecord({ id, scope, repo, subject, text })) }])
    const output = { action: kind === 'merged' ? 'merge' : 'rewrite', sources: sources.map(({ id }) => id), ...(kind === 'merged' ? { subject: planned.subject } : {}), text: planned.text, edit: edited }
    const plan = planOf([output])
    assert.equal(check({ plan, items }), null, name)
    const [record] = resolvePlan({ plan, items }).records
    assert.deepEqual([record.channel, record.rid, record.text], [channel, rid, edited], name)
  }
  const [kept] = guide.migration.rids.filter(({ kind, edited }) => kind === 'kept' && edited !== null)
  const items = itemsOf([{ machine: 'host', records: kept.sources.map((source) => bundleRecord(source)) }])
  const [record] = resolvePlan({ plan: planOf([{ action: 'keep', sources: [kept.sources[0].id], edit: kept.edited }]), items }).records
  assert.deepEqual([record.rid, record.text], [kept.rid, kept.edited])
})

test('M4: two outputs that plan one rid are refused at plan --from with the migration.collisions message', () => {
  const [collision] = guide.migration.collisions.cases
  const host = machine({ name: 'host' })
  const texts = ['Merge after review.', 'Rebase before review.', 'Write the summary first.', 'Link the issue.', 'Name the reviewer.', 'Tag the release.', 'Close stale branches.']
  collect({ node: host, store: writeStore(join(root, 'store-m4'), texts.map((text) => shared(text))) })
  moveBundles(host, [host])
  ok(host.run(['migrate', 'plan', '--items', '--machines', 'host']))
  const outputs = texts.map((text) => ({ action: 'keep', sources: [idOf(shared(text))] }))
  for (const { line, planned } of collision.outputs) outputs[line - 1] = { action: 'rewrite', sources: outputs[line - 1].sources, text: planned.text }
  const result = host.run(['migrate', 'plan', '--from', writePlan(host, planOf(outputs))])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, `devchat: ${collision.message}. Nothing was planned.\n`)
  assert.deepEqual(frozenPlans(host), [])
})

test('plan --from: previews a plan over a cap with OVER, lists retired and rejected sources, and gives a new hash per decision', () => {
  const host = machine({ name: 'host', config: { caps: { global: { active: 2 } } } })
  const texts = ['Merge after review.', 'Rebase before review.', 'Write the summary first.', 'Link the issue.']
  const long = 'y'.repeat(401)
  collect({ node: host, store: writeStore(join(root, 'store-caps'), [...texts.map((text) => shared(text)), shared(long), shared('Squash first.', { status: 'withdrawn' })]) })
  moveBundles(host, [host])
  ok(host.run(['migrate', 'plan', '--items', '--machines', 'host']))
  const [a, b, c, d] = texts.map((text) => idOf(shared(text)))
  const outputs = [
    { action: 'keep', sources: [a] }, { action: 'keep', sources: [b] }, { action: 'keep', sources: [c] },
    { action: 'merge', sources: [d, idOf(shared(long))], subject: 'pr-review', text: 'Link the issue and keep it short.', reject: true },
    { action: 'retire', sources: [idOf(shared('Squash first.', { status: 'withdrawn' }))] },
  ]
  const preview = ok(host.run(['migrate', 'plan', '--from', writePlan(host, planOf(outputs))]))
  assert.match(preview, /^guide\/global {2}active 4\/2 {2}OVER$/mu)
  assert.match(preview, /^4 {2}merge \(rejected\) {2}g-[0-9a-f]{32} {2}guide\/global {2}active {2}pr-review {2}Link the issue\.$/mu)
  assert.match(preview, new RegExp(`^4  list  ${idOf(shared(long))}$`, 'mu'))
  assert.match(preview, /^5 {2}retire {2}posts no record$/mu)
  const firstHash = /^plan ([0-9a-f]{64})$/mu.exec(preview)[1]
  assert.equal(readFileSync(join(host.migrateDir, 'plans', `${firstHash}.preview.txt`), 'utf8').split('\n').at(-2), `plan ${firstHash}`)
  outputs[0].edit = 'Merge only after a review.'
  const edited = ok(host.run(['migrate', 'plan', '--from', writePlan(host, planOf(outputs))]))
  assert.notEqual(/^plan ([0-9a-f]{64})$/mu.exec(edited)[1], firstHash)
  assert.equal(frozenPlans(host).length, 4)
  const hashOf = (decisions) => /^plan ([0-9a-f]{64})$/mu.exec(ok(host.run(['migrate', 'plan', '--from', writePlan(host, planOf(decisions))])))[1]
  // A rewrite that keeps the item's wording posts what its reject posts: the decision still differs.
  const rewrite = [{ action: 'rewrite', sources: [a], text: 'Merge after review.' }, ...outputs.slice(1)]
  const rewritten = hashOf(rewrite)
  rewrite[0].reject = true
  assert.notEqual(hashOf(rewrite), rewritten, 'a reject is a new decision')
  const asked = (side) => hashOf([{ action: 'ask', a: [a], b: [b], side }, ...outputs.slice(2)])
  assert.notEqual(asked('a'), asked('b'), 'each answer to an ask is a new decision')
  writeFileSync(join(host.migrateDir, 'bundles', 'host.json'), JSON.stringify({ ...bundleOn(host), records: bundleOn(host).records.slice(1), index: bundleOn(host).index.slice(1) }))
  const stale = host.run(['migrate', 'plan', '--from', writePlan(host, planOf(outputs))])
  assert.equal(stale.status, 1)
  assert.match(stale.stderr, /the bundles changed since plan --items/u)
})

test('plan --items: refuses a missing, extra, or guard-refused bundle', () => {
  const host = machine({ name: 'host' })
  collect({ node: host, store: writeStore(join(root, 'store-items'), [shared('Merge after review.')]) })
  moveBundles(host, [host])
  const missing = host.run(['migrate', 'plan', '--items', '--machines', 'host,laptop'])
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /holds 0 bundles of laptop/u)
  const extra = host.run(['migrate', 'plan', '--items', '--machines', 'laptop'])
  assert.match(extra.stderr, /a machine --machines does not name/u)
  const bundle = bundleOn(host)
  bundle.records[0].text = 'Read /home/someone/notes.'
  writeFileSync(join(host.migrateDir, 'bundles', 'host.json'), JSON.stringify(bundle))
  const refused = host.run(['migrate', 'plan', '--items', '--machines', 'host'])
  assert.equal(refused.status, 1)
  assert.equal(refused.stderr, `devchat: host.json: record ${bundle.records[0].id} holds text the guard refuses. Nothing was planned.\n`)
})


// Review fixes (R3.4a, round 1). Each test reproduces one finding.

const termFile = (node, content, mode = 0o600) => {
  writeFileSync(node.terms, content)
  chmodSync(node.terms, mode)
}
const bundledTexts = (node) => (existsSync(join(node.migrateDir, `bundle-${node.name}.json`)) ? bundleOn(node).records.map(({ text }) => text) : [])

test('R1: a work collect checks an existing term list with the lanes off, refuses an unsafe one, and rereads it after the approval', async () => {
  const store = workStore(join(root, 'store-r1'))
  const lanesOff = machine({ name: 'r1-off' })
  termFile(lanesOff, `${term}\n`)
  ok(lanesOff.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex]))
  quietTrue(isDeepStrictEqual(bundledTexts(lanesOff), ['Run the tests before you open a pull request.']), 'the lanes off still read the term list')
  leaksNothing(lanesOff, [])

  const readable = workMachine({ name: 'r1-mode' })
  termFile(readable, `${term}\n`, 0o644)
  const unsafe = readable.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex])
  quietTrue(unsafe.status === 1 && unsafe.stderr.includes('chmod 600') && readable.files().length === 0, 'a term list others can read refuses the run')

  const late = workMachine({ name: 'r1-late' })
  termFile(late, 'qqotherterm\n')
  const child = spawn('/bin/sh', [launcher, 'migrate', 'collect', '--guide-root', store, '--index', hostIndex], { cwd: late.home, env: late.env })
  let stdout = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    if (stdout.includes('Bundle which lines?') && !child.stdin.writableEnded) {
      appendFileSync(late.terms, `${term}\n`)
      child.stdin.end('1\n')
    }
  })
  const status = await new Promise((resolve) => child.on('close', resolve))
  quietTrue(status === 0, 'the collect succeeds')
  quietTrue(!bundledTexts(late).includes(indexedWithTerm.text), 'a term listed during the prompt holds the indexed record')
})

test('R4: the work approval shows every field of each candidate in full', () => {
  const node = workMachine({ name: 'r4' })
  const long = 'Keep each review comment short and kind. '.repeat(11).slice(0, 450).trim()
  const store = writeStore(join(root, 'store-r4'), [shared(long, { triggers: ['pr-created'] })])
  const output = ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex]))
  assert.ok(output.includes(JSON.stringify(long)), 'the whole text is shown')
  assert.ok(output.includes('"triggers":["pr-created"]') && output.includes('"origin":"inferred"'), 'the metadata is shown')
  assert.ok(!output.includes('…'))
})

test('R5: a host index entry with no record in the host bundle needs an approval', () => {
  const node = workMachine({ name: 'r5' })
  const clean = shared('Review the handoff before closing the thread.')
  const store = writeStore(join(root, 'store-r5'), [clean])
  const index = join(root, 'r5-index.json')
  writeFileSync(index, JSON.stringify({ schema: 1, machine: 'host', digest: 'c'.repeat(64), records: [], index: [{ id: idOf(clean), fingerprint: storeFingerprintOf(clean) }] }))
  ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', index]))
  assert.deepEqual(bundledTexts(node), [])
})

test('R9: a wrong --yes refusal prints no input', () => {
  const node = workMachine({ name: 'r9' })
  const store = workStore(join(root, 'store-r9'))
  const wrong = node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex, '--lines', '1', '--yes', term])
  quietTrue(wrong.status === 1, 'a wrong digest refuses')
  lacksTerm(wrong.stderr, 'the refusal')
})

test('R2: a late collect after a work collect stays on the work path, so with no board it refuses, even with the lanes off and no term list', () => {
  const node = machine({ name: 'r2' })
  const store = join(root, 'store-r2')
  writeStore(store, [shared('Run the tests before you open a pull request.')])
  collect({ node, store, args: ['--index', hostIndex] })
  writeStore(store, [shared('Run the tests before you open a pull request.'), shared('See https://example.com/z first.')])
  const result = node.run(['migrate', 'collect', '--guide-root', store, '--late'])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'devchat: collect --late on a work machine reads the board: set mode read or readwrite. Nothing was written.\n')
  assert.equal(existsSync(join(node.migrateDir, 'bundle-r2-late.json')), false)
  const indexed = node.run(['migrate', 'collect', '--guide-root', store, '--late', '--index', hostIndex])
  assert.equal(indexed.stderr, 'devchat: collect --late reads the board as its index: run it without --index. Nothing was written.\n')
})

test('R3: a late collect places every late record again, and removes a late bundle left empty', () => {
  const node = machine({ name: 'r3', config: { allowlist: ['example-owner'] } })
  const store = join(root, 'store-r3')
  const base = shared('Run the tests before you open a pull request.')
  const project = tools('example-owner/tools', 'Name the migration in the release notes.')
  writeStore(store, [base])
  collect({ node, store })
  writeStore(store, [base, project])
  collect({ node, store, args: ['--late'] })
  assert.deepEqual(bundleOn(node, true).records.map(({ text }) => text), [project.text])
  node.configure({ allowlist: ['other-owner'] })
  writeStore(store, [base, project, shared('Link the issue.')])
  collect({ node, store, args: ['--late'] })
  assert.deepEqual(bundleOn(node, true).records.map(({ text }) => text), ['Link the issue.'])
  const manifest = readJson(join(node.migrateDir, 'collected.json'))
  assert.equal(manifest.records.find(({ id }) => id === idOf(project)).disposition, 'held:off-allowlist')
  writeStore(store, [base, project])
  collect({ node, store, args: ['--late'] })
  assert.equal(existsSync(join(node.migrateDir, 'bundle-r3-late.json')), false, 'an empty late bundle is removed')
})

test('R10: the bundle check and collect refuse a machine name the package refuses', () => {
  const [{ bundle }] = guide.bundles.valid
  const cases = [...guide.bundles.valid, ...guide.bundles.invalid, { bundle: { ...bundle, machine: 'lap\ntop' } }, { bundle: { ...bundle, machine: 'lap\ud800top' } }]
  for (const [index, { bundle: each }] of cases.entries()) assert.equal(bundleProblem(each) === null, migrationBundle.safeParse(each).success, `case ${index + 1}`)
  const node = machine({ name: 'r10', config: { machine: 'lap\ud800top' } })
  const result = node.run(['migrate', 'collect', '--guide-root', writeStore(join(root, 'store-r10'), [shared('Run the linter.')])])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /machine name/u)
  assert.deepEqual(node.files(), [])
})

test('R6: plan checks refuse a resolved text a capture would refuse and a subject the guard refuses, by line', () => {
  const items = itemsOf([{ machine: 'host', records: [
    bundleRecord({ id: fid(1), text: 'Check the build [confirmed] first.' }),
    bundleRecord({ id: fid(2), text: 'Run the linter.' }),
    bundleRecord({ id: fid(3), text: 'Run the formatter.' }),
  ] }])
  const marker = check({ plan: planOf([{ action: 'keep', sources: [fid(1)] }, { action: 'keep', sources: [fid(2)] }, { action: 'keep', sources: [fid(3)] }]), items })
  assert.equal(marker, 'line 1: the record is refused: holds the reserved marker [confirmed]')
  const subject = 'sk-abcdefghijklmnopqrstuvwxyz0123'
  const credential = check({ plan: planOf([{ action: 'retire', sources: [fid(1)] }, { action: 'merge', sources: [fid(2), fid(3)], subject, text: 'Run the linter and the formatter.' }]), items })
  assert.equal(credential, 'line 2: the subject is refused: credential token')
})

test('R7: plan --items refuses one source ID that two bundles give different learnings', () => {
  const host = machine({ name: 'host' })
  const laptop = machine({ name: 'laptop' })
  const same = shared('Run the tests before you open a pull request.')
  collect({ node: host, store: writeStore(join(root, 'store-r7-host'), [same]) })
  collect({ node: laptop, store: writeStore(join(root, 'store-r7-laptop'), [shared('Run the linter.')]) })
  moveBundles(host, [host])
  const forged = bundleOn(laptop)
  forged.records[0] = { ...forged.records[0], id: idOf(same), fingerprint: storeFingerprintOf(same) }
  forged.index[0] = { id: idOf(same), fingerprint: storeFingerprintOf(same) }
  writeFileSync(join(host.migrateDir, 'bundles', 'laptop.json'), JSON.stringify(forged))
  const result = host.run(['migrate', 'plan', '--items', '--machines', 'host,laptop'])
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(`source ${idOf(same)} plans different learnings`), result.stderr)
})

test('R9: plan refusals print no input: a source that is no Field Guide ID, and an unknown key', () => {
  const items = itemsOf([{ machine: 'host', records: [bundleRecord({ id: fid(1), text: 'Run the linter.' })] }])
  for (const output of [{ action: 'keep', sources: [''] }, { action: 'keep', sources: [term] }, { action: 'keep', sources: [fid(1)], [term]: 1 }]) {
    const problem = check({ plan: planOf([output]), items })
    quietTrue(typeof problem === 'string' && problem.startsWith('line 1: '), 'a line refusal, not a crash')
    lacksTerm(problem, 'the plan refusal')
  }
})

test('F4: plan --from refuses a record whose labels a guidance record cannot carry, naming its line', () => {
  const record = { ...bundleRecord({ id: fid(901), text: 'Read the diff first.' }), triggers: ['t'.repeat(60)] }
  const items = itemsOf([{ machine: 'host', records: [record] }])
  assert.equal(check({ plan: planOf([{ action: 'keep', sources: [record.id] }]), items }), 'line 1: the record would carry labels a guidance record cannot, such as a trigger key over 64 characters')
})

test('R1-5: a first work collect places an oversized record as release 3 did: held:work', () => {
  const node = workMachine({ name: 'r1-5' })
  const indexed = shared('Run the tests before you open a pull request.')
  const long = shared(`Keep the notes short ${'and plain '.repeat(410)}.`)
  const store = writeStore(join(root, 'store-r1-5'), [indexed, long])
  const output = ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex]))
  const { records } = readJson(join(node.migrateDir, 'collected.json'))
  assert.deepEqual(records.map(({ id, disposition }) => [id, disposition]).sort(), [[idOf(indexed), 'bundled'], [idOf(long), 'held:work']].sort())
  assert.match(output, /bundled 1, held:work 1/u)
})

test('the store reader follows no symbolic link: a memory.md or an annotations.json that is one is not the store', () => {
  const real = writeStore(join(root, 'fg-link-target'), [shared('Keep the store a regular file.')])
  const linked = join(root, 'fg-linked')
  mkdirSync(linked)
  symlinkSync(join(real, 'memory.md'), join(linked, 'memory.md'))
  assert.deepEqual(readFieldGuideStore(linked), { problem: 'memory.md is a symbolic link, and this command reads only a regular file' })
  const annotated = writeStore(join(root, 'fg-linked-annotations'), [shared('Keep the annotations a regular file.')])
  renameSync(join(annotated, 'annotations.json'), join(annotated, 'annotations.real.json'))
  symlinkSync(join(annotated, 'annotations.real.json'), join(annotated, 'annotations.json'))
  assert.deepEqual(readFieldGuideStore(annotated), { problem: "annotations.json is not Field Guide's annotations" })
  assert.equal(readFieldGuideStore(real).records.length, 1, 'the regular store still reads')
})

test('M3 round 1, Should 7: a store root that is a link, not a directory, or unreadable, and a store without memory.md beside its other files, are problems, not a crash or an absent store', () => {
  const real = writeStore(join(root, 'fg-root-target'), [shared('Keep the store root a directory.')])
  assert.equal(readFieldGuideStore(join(root, 'fg-root-missing')), null, 'no directory: no store')
  const link = join(root, 'fg-root-link')
  symlinkSync(real, link)
  assert.deepEqual(readFieldGuideStore(link), { problem: `the Field Guide store ${link} is a symbolic link: pass the directory it points to with --guide-root` })
  const file = join(real, 'memory.md')
  assert.deepEqual(readFieldGuideStore(file), { problem: `the Field Guide store ${file} is not a directory` })
  assert.deepEqual(readFieldGuideStore(join(file, 'below')), { problem: `the Field Guide store ${join(file, 'below')} cannot be read (ENOTDIR)` })
  const closed = writeStore(join(root, 'fg-root-closed'), [shared('Keep the store readable.')])
  chmodSync(closed, 0o000)
  try {
    assert.deepEqual(readFieldGuideStore(closed), { problem: 'memory.md is not readable (EACCES), and this command reads only a regular file' })
  } finally {
    chmodSync(closed, 0o755)
  }
  const partial = writeStore(join(root, 'fg-root-partial'), [shared('Keep memory.md beside the rest.')])
  rmSync(join(partial, 'memory.md'))
  assert.deepEqual(readFieldGuideStore(partial), { problem: `the Field Guide store ${partial} is incomplete: it holds ${existsSync(join(partial, 'memory.json')) ? 'memory.json' : 'annotations.json'} but no memory.md` })
})

test('M3 round 1, Must 3 (Neon M3): the harness check takes only entries of the harness\'s own shape, so it never passes on a guess, and names a project setting that turns Field Guide on', () => {
  const entry = { id: 'field-guide@filip-stack', scope: 'user', enabled: false, projectEnabled: false }
  assert.deepEqual(fieldGuidePlugins({ harness: 'claude', answer: [entry] }), { enabled: [], disabled: [{ id: 'field-guide@filip-stack', scope: 'user', installed: false, project: false }] })
  // Any entry, Field Guide's or not, without a string id and a boolean enabled refuses the whole answer.
  for (const bad of [{ ...entry, enabled: 'false' }, { ...entry, enabled: undefined }, { ...entry, id: 7 }, { ...entry, projectEnabled: 'yes' }, { scope: 'user', enabled: true }]) {
    assert.equal(fieldGuidePlugins({ harness: 'claude', answer: [{ id: 'devchat@devchat', enabled: true }, bad] }), null, JSON.stringify(bad))
  }
  assert.equal(fieldGuidePlugins({ harness: 'codex', answer: { installed: [{ pluginId: 'field-guide@filip-stack', enabled: 'true' }] } }), null)
  assert.equal(fieldGuidePlugins({ harness: 'codex', answer: { installed: [{ name: 'field-guide', enabled: false }] } }), null)
  assert.equal(fieldGuidePlugins({ harness: 'codex', answer: { installed: [{ pluginId: 'field-guide@filip-stack', enabled: false, projectEnabled: 'x' }] } })?.disabled.length, 1, 'projectEnabled is Claude Code\'s')
  // Off at its install scope, on in this project's settings: on, and the project scope is named.
  assert.deepEqual(fieldGuidePlugins({ harness: 'claude', answer: [{ ...entry, projectEnabled: true }] }).enabled, [{ id: 'field-guide@filip-stack', scope: 'user', installed: false, project: true }])
})

test('M3 round 1 (Sol Must 2): receiptPartsOf rebuilds guide.json\'s example receipt from its parts, and refuses parts that do not rebuild its digests', () => {
  const { example } = fixture('guide.json').migration.receipt.parts
  const labels = { plan: 'a'.repeat(64), digest: example.digest, records: example.recordsDigest }
  const by = (part, text, line) => ({ text, labels: { part, ...(line ? { line: String(line) } : {}) } })
  const replies = [...example.records.map((text, index) => by('record', text, index + 1)).reverse(), ...example.sources.map((text) => by('source', text))]
  const parts = receiptPartsOf({ labels, replies })
  assert.deepEqual([...parts.sources], example.sources)
  assert.deepEqual(parts.lines.map(({ channel, rid, state, sources }) => `${channel} ${rid} ${state} ${sources.join(' ')}`), example.records)
  assert.equal(receiptPartsOf({ labels, replies: replies.slice(1) }).problem, 'is complete, but its parts do not rebuild its digests', 'a missing line')
  assert.equal(receiptPartsOf({ labels, replies: replies.filter(({ labels: { part } }) => part === 'record') }).problem, 'is complete, but its parts do not rebuild its digests', 'missing sources')
  assert.equal(receiptPartsOf({ labels, replies: [...replies, by('record', example.records[0], 1)] }).problem, 'holds parts that are not one source ID or one numbered records line each')
  assert.equal(receiptPartsOf({ labels: { ...labels, records: undefined }, replies }).problem, 'is complete, but its parts do not rebuild its digests', 'a receipt without its records digest')
  // A records file bound without its final newline rebuilds too.
  const unterminated = sha256(example.records.join('\n'))
  assert.equal(receiptPartsOf({ labels: { ...labels, records: unterminated }, replies }).problem, undefined)
})
