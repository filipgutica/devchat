// devchat migrate apply and the board side of migrate collect --late (R3.4b), against a real board
// from src/testing behind the tailnet proxy. A `devchat-host` stub on PATH runs the
// package's own `migrate-board` as the board's owner, without sudo, as the root script runs it as
// the service account. CLI runs spawn asynchronously, because the proxy answers from this process.
// Run alone with `node --test test/plugin/migrate-board.test.mjs`.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startBoardServer } from '../../src/testing/index.ts'
import { localRidOf, migratedRid, recordLabels } from '../../plugin/skills/devchat/scripts/devchat-guide.mjs'
import { lateHash, planHash, sourceListDigest } from '../../plugin/skills/devchat/scripts/devchat-migrate.mjs'
import { hostRun, ownerRequest, postAsHost, releaseApp, startTailnetProxy } from './board-harness.mjs'
import { bundleRecord, fid, idOf, sha256, shared, tools, writeStore } from './fg-store.mjs'
import { drillRepo, drillStore, drillSubmissions, drillWithdrawal } from './field-guide/cases.mjs'

const execFileAsync = promisify(execFile)
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const pluginRoot = join(repoRoot, 'plugin')
const launcher = join(pluginRoot, 'skills/devchat/scripts/devchat.sh')
const hostCli = join(repoRoot, 'src/host/cli.ts')
const root = mkdtempSync(join(tmpdir(), 'devchat-migrate-board-'))
after(() => rmSync(root, { recursive: true, force: true }))
const term = 'zzcorpterm'

let board
let proxy
let marker
// The app beside the board at this plugin's release: apply needs devchat-host at least that new.
const pluginRelease = readJson(join(pluginRoot, '.claude-plugin/plugin.json')).version
const contractApp = { ...releaseApp, version: pluginRelease, contract: 3 }
const stubDir = join(root, 'stub')
const stubBin = join(root, 'bin')

before(async () => {
  mkdirSync(join(root, 'board'))
  board = await startBoardServer({ directory: join(root, 'board') })
  proxy = await startTailnetProxy(board.url)
  marker = postAsHost({ on: board, channel: 'sys', id: 'board', text: 'devchat board marker', labels: { epoch: '1' } })
  mkdirSync(stubDir, { recursive: true })
  mkdirSync(stubBin, { recursive: true })
  // The stub answers `migrate capabilities` with the package's own answer, unlogged. It logs each
  // other call and fails a step once while `fail-<step>` exists; else it runs the package's
  // migrate-board as the board's owner, with the --file on stdin for release, and for sources the
  // --file and --records files as JSON on stdin with their digests, as devchat-host's own side
  // passes them (bind.mjs); each refused without its file, as devchat-host refuses it before sudo. While `cut-<step>`
  // exists, that step's stdin is empty once, as a broken pipe gives it. Then it runs
  // `after-<step>.mjs` once, for a write that lands while the plan holds the board.
  // STUB_BOARD_URL and STUB_CONFIG_HOME point it at another board.
  writeFileSync(join(stubDir, 'bind.mjs'), `import { readFileSync } from 'node:fs'
import { parseSourceIds, recordsDigest, sourceListDigest } from '${join(repoRoot, 'src/host/migrate.ts')}'
import { writeFileSync } from 'node:fs'
const [ids, records, out] = process.argv.slice(2)
const text = { sources: readFileSync(ids, 'utf8'), records: readFileSync(records, 'utf8') }
writeFileSync(out, JSON.stringify(text))
process.stdout.write(\`--sources-digest \${sourceListDigest(parseSourceIds(text.sources))} --records-digest \${recordsDigest(text.records)}\`)
`)
  writeFileSync(join(stubBin, 'devchat-host'), `#!/bin/sh
if [ "$2" = capabilities ]; then exec '${process.execPath}' '${hostCli}' migrate capabilities; fi
printf '%s\\n' "$*" >> '${stubDir}/calls.log'
action=$2
if [ -e '${stubDir}'/fail-"$action" ]; then rm '${stubDir}'/fail-"$action"; echo "stub: $action fails" >&2; exit 3; fi
input=/dev/null
bind=
if [ "$action" = sources ] || [ "$action" = release ]; then
  [ -n "$6" ] || { echo 'error: --file goes with sources and release, and only with them' >&2; exit 1; }
  input=$6
fi
if [ "$action" = sources ]; then
  [ -n "$8" ] || { echo 'error: --records goes with sources, and only with it' >&2; exit 1; }
  input='${stubDir}/sources-input.json'
  bind=$('${process.execPath}' '${stubDir}/bind.mjs' "$6" "$8" "$input") || exit 1
fi
if [ -e '${stubDir}'/cut-"$action" ]; then rm '${stubDir}'/cut-"$action"; input=/dev/null; fi
XDG_CONFIG_HOME="\${STUB_CONFIG_HOME:-${board.configHome}}" BOARD_URL="\${STUB_BOARD_URL:-${board.url}}" BOARD_TOKEN= BOARD_PROFILE= '${process.execPath}' '${hostCli}' migrate-board "$action" --plan "$4" --lock '${stubDir}/migrate.lock' $bind < "$input" || exit $?
if [ -e '${stubDir}'/after-"$action".mjs ]; then '${process.execPath}' '${stubDir}'/after-"$action".mjs; rm '${stubDir}'/after-"$action".mjs; fi
`)
  chmodSync(join(stubBin, 'devchat-host'), 0o755)
})
after(async () => {
  proxy?.close()
  await board?.stop()
})

const stubCalls = () => (existsSync(join(stubDir, 'calls.log')) ? readFileSync(join(stubDir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : [])
const failStep = (step) => writeFileSync(join(stubDir, `fail-${step}`), '')
const afterStep = (step, script) => writeFileSync(join(stubDir, `after-${step}.mjs`), script)
const resetProxy = () => {
  proxy.requests = []
  proxy.fault = () => null
  proxy.onRequest = () => {}
  proxy.app = contractApp
}
const posts = () => proxy.requests.filter(({ method }) => method === 'POST')
// The records file a plan's receipt binds, which apply wrote under its digest.
const boundFile = async (host, hash) => join(host.migrateDir, 'plans', `${hash}.records-${(await receiptOf(hash))[0].labels.records}`)

const asOwner = (ask) => ownerRequest({ on: board, ...ask })
const roots = async (channel, label) => (await asOwner({ path: `/threads?${new URLSearchParams({ channel, limit: '500', ...(label ? { label } : {}) })}` })).threads.map(({ message }) => message).filter(({ re }) => re == null)
const markerLabels = async () => (await asOwner({ path: `/messages/${marker.id}` })).message.labels
const setMarker = (change) => asOwner({ path: `/messages/${marker.id}/labels`, method: 'POST', body: change })
const setLabels = (id, change) => asOwner({ path: `/messages/${id}/labels`, method: 'POST', body: change })
const receiptOf = async (hash) => (await roots('sys', 'kind=migration-receipt')).filter(({ labels }) => labels.plan === hash)
const sourceList = async () => {
  const [list] = await roots('sys', 'kind=migration-sources')
  return list ? (await asOwner({ path: `/messages/${list.id}?after=${list.id}&limit=500` })).replies.map(({ text }) => text) : []
}
// A guidance record posted as the board's owner, as another machine's capture lands.
const ownerRecord = ({ channel = 'guide/global', subject = 'pr-review', text, labels = {} }) => {
  const { rid } = migratedRid({ scope: channel === 'guide/global' ? 'shared' : 'project', repo: channel.slice('guide/gh/'.length), subject, text })
  return postAsHost({ on: board, channel, id: rid, text, labels: { rid, state: 'active', act: '1', subject, origin: 'inferred', created: '2026-11-01', ...labels } })
}

// A guidance record posted as the tailnet login through the proxy, as any machine's client can post
// one, labels included.
const tailnetRecord = async ({ channel = 'guide/global', subject = 'pr-review', text, labels = {} }) => {
  const { rid } = migratedRid({ scope: channel === 'guide/global' ? 'shared' : 'project', repo: channel.slice('guide/gh/'.length), subject, text })
  const response = await fetch(`${proxy.url}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' },
    body: JSON.stringify({ channel, id: rid, text, labels: { rid, state: 'active', act: '1', subject, origin: 'inferred', created: '2026-11-01', ...labels } }),
  })
  assert.ok(response.ok, `the tailnet post answered ${response.status}`)
  return rid
}

let homes = 0
/** A machine whose config points at the proxy, with the stub on PATH. Runs the CLI asynchronously. */
const machine = ({ name, config = {} }) => {
  homes += 1
  const home = join(root, `h${homes}-${name}`)
  mkdirSync(join(home, 'config', 'devchat'), { recursive: true })
  writeFileSync(join(home, 'config', 'devchat', 'config.json'), JSON.stringify({ mode: 'readwrite', githubLogin: 'example-owner', allowlist: ['example-owner'], boardUrl: proxy.url, machine: name, ...config }))
  const env = { PATH: `${stubBin}:${process.env.PATH}`, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'), DEVCHAT_NODE: process.execPath }
  // stdin closes at once: a prompt reads no answer.
  const run = (args, { extraEnv = {}, cwd = home } = {}) => {
    const pending = execFileAsync('/bin/sh', [launcher, ...args], { cwd, env: { ...env, ...extraEnv } })
    pending.child.stdin.end()
    return pending.then(({ stdout, stderr }) => ({ status: 0, stdout, stderr }), ({ code, stdout, stderr }) => ({ status: code, stdout, stderr }))
  }
  return { name, home, env, run, migrateDir: join(home, 'state', 'devchat', 'migrate'), terms: join(home, 'config', 'devchat', 'terms.txt') }
}
const ok = async (pending) => {
  const result = await pending
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
const hostOf = async (name, config = {}) => {
  resetProxy()
  const host = machine({ name, config: { caps: { global: { active: 500, candidate: 500 } }, ...config } })
  await ok(host.run(['sync']))
  return host
}

const bundleOf = (machineName, records) => ({ schema: 1, machine: machineName, digest: 'c'.repeat(64), records, index: records.map(({ id, fingerprint }) => ({ id, fingerprint })) })
/** Copies `bundles` to the host, plans `outputs`, and returns the frozen plan's hash. */
const freeze = async ({ host, bundles, outputs }) => {
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  for (const bundle of bundles) writeFileSync(join(host.migrateDir, 'bundles', `${bundle.machine}.json`), JSON.stringify(bundle))
  await ok(host.run(['migrate', 'plan', '--items', '--machines', bundles.map(({ machine: name }) => name).join(',')]))
  const planFile = join(host.home, `plan-${homes}-${Date.now()}.json`)
  writeFileSync(planFile, JSON.stringify({ schema: 1, outputs }))
  return /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--from', planFile])))[1]
}
const apply = (host, hash, options) => host.run(['migrate', 'apply', '--plan', hash], options)
const frozenOf = (host, hash) => readJson(join(host.migrateDir, 'plans', `${hash}.json`))
// Each record of a frozen plan stands once on the board, with the plan's text and labels.
const standsOnce = async ({ host, hash }) => {
  for (const record of frozenOf(host, hash).records) {
    const found = (await roots(record.channel, `rid=${record.rid}`)).filter(({ labels }) => labels.rid === record.rid)
    assert.equal(found.length, 1, `${record.rid} stands once`)
    assert.equal(found[0].text, record.text)
    assert.deepEqual(found[0].labels, record.labels)
  }
}
const completeOn = async ({ hash, list }) => {
  const [receipt, ...others] = await receiptOf(hash)
  assert.equal(others.length, 0, 'one receipt')
  assert.deepEqual([receipt.labels.listed, receipt.labels.done, receipt.labels.digest, receipt.labels.sources], ['1', '1', sourceListDigest(list), String(list.length)])
  assert.equal((await markerLabels()).migrating, undefined, 'the board is released')
}

let counter = 0
// A fresh learning for each record, so the tests share one board without colliding.
const learning = (label) => {
  counter += 1
  return `Check the ${label} step ${counter} before you merge.`
}

test('M3, M5: apply posts the plan under profile migrate, binds the receipt to the list, and a rerun posts nothing', async () => {
  const host = await hostOf('host-m3')
  const [kept, rewritten, mergeA, mergeB, retired] = ['kept', 'rewrite', 'merge a', 'merge b', 'retired'].map((label, index) => bundleRecord({ id: fid(1000 + index), text: learning(label), state: index === 3 ? 'candidate' : 'active' }))
  const planned = learning('rewritten')
  const edited = `${planned.slice(0, -1)} carefully.`
  const hash = await freeze({ host, bundles: [bundleOf('host-m3', [kept, rewritten, mergeA, mergeB, retired])], outputs: [
    { action: 'keep', sources: [kept.id] },
    { action: 'rewrite', sources: [rewritten.id], text: planned, edit: edited },
    { action: 'merge', sources: [mergeA.id, mergeB.id], subject: 'pr-review', text: learning('merged') },
    { action: 'retire', sources: [retired.id] },
  ] })
  resetProxy()
  const output = await ok(apply(host, hash))
  assert.match(output, new RegExp(`^plan ${hash} applied: 3 record\\(s\\) posted, 0 already on the board, 1 source\\(s\\) listed$`, 'mu'))
  assert.doesNotMatch(output, /--list|migrate local --plan/u, 'no paste line')
  assert.deepEqual(stubCalls().slice(-3).map((call) => call.split(' ')[1]), ['claim', 'sources', 'release'])
  assert.ok(posts().every(({ profile }) => profile === 'migrate'), 'every post carries profile migrate')
  await standsOnce({ host, hash })
  const rewrite = frozenOf(host, hash).records.find(({ line }) => line === 2)
  assert.deepEqual([rewrite.rid, rewrite.text], [migratedRid({ scope: 'shared', subject: 'pr-review', text: planned }).rid, edited], 'an edited line keeps the rid of its planned text')
  await completeOn({ hash, list: [retired.id] })
  assert.ok((await sourceList()).includes(retired.id))

  const calls = stubCalls().length
  resetProxy()
  assert.match(await ok(apply(host, hash)), /is already applied/u)
  assert.equal(stubCalls().length, calls, 'a rerun takes no sudo step')
  assert.deepEqual(posts(), [], 'a rerun posts nothing')

  // M3 after apply: a capture of the planned text adds an observation to the migrated record.
  const repo = join(root, 'repo-m3')
  mkdirSync(repo)
  await git(['init', '-q', repo])
  await git(['-C', repo, 'remote', 'add', 'origin', 'git@github.com:example-owner/tools.git'])
  writeFileSync(join(host.home, 'state', 'devchat', 'switch.json'), JSON.stringify({ schema: 1, guidance: 'devchat', at: new Date().toISOString(), plan: hash }))
  await startSession({ host, cwd: repo })
  resetProxy()
  const capture = await host.run(['guide', 'capture', '--subject', 'pr-review', '--text', planned], { cwd: repo, extraEnv: session })
  assert.equal(capture.status, 0, capture.stderr)
  const [migrated] = await roots('guide/global', `rid=${rewrite.rid}`)
  assert.deepEqual(posts().map(({ body }) => JSON.parse(body).re), [migrated.id], 'the capture posts one observation on the migrated record, and no root')
  await ok(host.run(['sync']))
  const list = await ok(host.run(['guide', 'list', '--scope', 'global'], { cwd: repo, extraEnv: session }))
  assert.match(list, new RegExp(`^${rewrite.rid} +active +pr-review +${edited.replace(/[.]/gu, '\\.')}$`, 'mu'))
})

const session = { CLAUDE_CODE_SESSION_ID: 'migrate-board-session' }
const hookCommand = readJson(join(pluginRoot, 'hooks/hooks.json')).hooks.SessionStart[0].hooks[0].command
const git = (args) => execFileAsync('git', args)
const startSession = ({ host, cwd }) => new Promise((resolve) => {
  const child = spawn('/bin/sh', ['-c', hookCommand], { env: { ...host.env, CLAUDE_PLUGIN_ROOT: pluginRoot }, stdio: ['pipe', 'ignore', 'inherit'] })
  child.stdin.end(JSON.stringify({ session_id: session.CLAUDE_CODE_SESSION_ID, cwd, hook_event_name: 'SessionStart', source: 'startup' }))
  child.on('close', resolve)
})

test('M5: an apply that stops after the claim resumes under the same claim at each step', async () => {
  const host = await hostOf('host-m5')
  const records = ['one', 'two', 'three'].map((label, index) => bundleRecord({ id: fid(2000 + index), text: learning(label) }))
  const hash = await freeze({ host, bundles: [bundleOf('host-m5', records)], outputs: [
    { action: 'keep', sources: [records[0].id] }, { action: 'keep', sources: [records[1].id] }, { action: 'retire', sources: [records[2].id] },
  ] })
  failStep('sources')
  const first = await apply(host, hash)
  assert.equal(first.status, 1)
  assert.match(first.stderr, new RegExp(`devchat-host migrate sources exited 3\\. This plan may still hold the board: run apply again to resume, or let go of it with devchat-host migrate abandon --plan ${hash}\\.`, 'u'))
  assert.equal((await markerLabels()).migrating, hash, 'the claim stays held')

  // The second record's post fails once: the first stands, the run stops, the claim stays.
  let failed = false
  proxy.fault = (req, body) => {
    if (failed || req.method !== 'POST' || req.url !== '/api/board/messages' || !body.includes(records[1].text)) return null
    failed = true
    return 503
  }
  const second = await apply(host, hash)
  assert.equal(second.status, 1)
  assert.match(second.stderr, new RegExp(`answered 503\\. If the board was claimed, run apply again to resume, or let go of it with devchat-host migrate abandon --plan ${hash}\\.`, 'u'))
  assert.equal((await markerLabels()).migrating, hash)

  resetProxy()
  failStep('release')
  const third = await apply(host, hash)
  assert.equal(third.status, 1)
  assert.match(third.stderr, /devchat-host migrate release exited 3/u)
  assert.deepEqual(posts().map(({ body }) => JSON.parse(body).text), [records[1].text], 'the resumed run posts only the record that failed')

  assert.match(await ok(apply(host, hash)), /applied: 0 record\(s\) posted, 2 already on the board, 1 source\(s\) listed/u)
  await standsOnce({ host, hash })
  await completeOn({ hash, list: [records[2].id] })
  assert.equal((await sourceList()).filter((id) => id === records[2].id).length, 1, 'the source is listed once')
})

test('M4: apply refuses a frozen plan with two records of one rid, or one changed after plan --from, before any write', async () => {
  const host = await hostOf('host-m4')
  const records = ['a', 'b'].map((label, index) => bundleRecord({ id: fid(3000 + index), text: learning(label) }))
  const hash = await freeze({ host, bundles: [bundleOf('host-m4', records)], outputs: records.map(({ id }) => ({ action: 'keep', sources: [id] })) })
  const frozen = frozenOf(host, hash)
  const collided = { ...frozen, records: [frozen.records[0], { ...frozen.records[1], rid: frozen.records[0].rid, labels: { ...frozen.records[1].labels, rid: frozen.records[0].rid } }] }
  const { hash: _, ...unhashed } = collided
  const collidedHash = planHash(unhashed)
  writeFileSync(join(host.migrateDir, 'plans', `${collidedHash}.json`), JSON.stringify({ ...collided, hash: collidedHash }))
  writeFileSync(join(host.migrateDir, 'plans', `${hash}.json`), JSON.stringify({ ...frozen, records: [{ ...frozen.records[0], text: 'Changed after the preview.' }, frozen.records[1]] }))
  const calls = stubCalls().length
  resetProxy()
  const collision = await apply(host, collidedHash)
  assert.equal(collision.status, 1)
  assert.equal(collision.stderr, `devchat: plans/${collidedHash}.json lines 1 and 2 plan the same learning (${frozen.records[0].rid}): merge them in the preview. Nothing was applied.\n`)
  const changed = await apply(host, hash)
  assert.equal(changed.status, 1)
  assert.match(changed.stderr, /does not hash to its plan hash/u)
  assert.equal(stubCalls().length, calls, 'no devchat-host step ran')
  assert.deepEqual(posts(), [])
})

test('apply refuses before any write: mode, epoch, contract, a missing plan, and a missing devchat-host', async () => {
  const host = await hostOf('host-checks')
  const record = bundleRecord({ id: fid(4000), text: learning('checks') })
  const hash = await freeze({ host, bundles: [bundleOf('host-checks', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  const calls = stubCalls().length
  resetProxy()
  await setMarker({ set: { epoch: '2' } })
  const epoch = await apply(host, hash)
  await setMarker({ set: { epoch: '1' } })
  assert.equal(epoch.status, 1)
  assert.match(epoch.stderr, /the board epoch is 2 and the snapshot's is 1/u)
  proxy.app = releaseApp
  const contract = await apply(host, hash)
  assert.equal(contract.status, 1)
  assert.match(contract.stderr, /intent contract 2, and guidance writes need contract 3/u)
  proxy.app = contractApp
  const missing = await apply(host, 'f'.repeat(64))
  assert.match(missing.stderr, /no frozen plan f{64} here/u)
  const noHost = await host.run(['migrate', 'apply', '--plan', hash, '--host-bin', join(root, 'no-such-devchat-host')])
  assert.equal(noHost.status, 1)
  assert.match(noHost.stderr, /was not found: install devchat-host on PATH, or pass --host-bin <path>\. Nothing was applied\./u)
  writeFileSync(join(host.home, 'config', 'devchat', 'config.json'), JSON.stringify({ ...readJson(join(host.home, 'config', 'devchat', 'config.json')), mode: 'read' }))
  const mode = await apply(host, hash)
  assert.match(mode.stderr, /apply runs only in mode readwrite/u)
  assert.equal(stubCalls().length, calls, 'no devchat-host step ran')
  assert.deepEqual(posts(), [], 'nothing was posted')
})

test('M7: apply refuses a plan over a cap, counting the board\'s records, before the claim', async () => {
  const host = await hostOf('host-m7', { caps: { global: { active: 500, candidate: 500 }, project: { active: 2 } } })
  const repo = 'example-owner/capped'
  ownerRecord({ channel: `guide/gh/${repo}`, subject: 'release-notes', text: learning('on the board') })
  const records = ['x', 'y'].map((label, index) => bundleRecord({ id: fid(5000 + index), scope: 'project', repo, subject: 'release-notes', text: learning(label) }))
  const hash = await freeze({ host, bundles: [bundleOf('host-m7', records)], outputs: records.map(({ id }) => ({ action: 'keep', sources: [id] })) })
  const calls = stubCalls().length
  resetProxy()
  const over = await apply(host, hash)
  assert.equal(over.status, 1)
  assert.equal(over.stderr, `devchat: guide/gh/${repo} would hold 3 active record(s), over its cap of 2: retire records there, or reject lines of the plan. Nothing was applied.\n`)
  assert.equal(stubCalls().length, calls)
  assert.deepEqual(posts(), [])

  // Under the claim, apply counts the board again: a record that lands after the first check
  // stops it with the claim held, and once there is room the same command finishes.
  const fits = await freeze({ host, bundles: [bundleOf('host-m7', [records[0]])], outputs: [{ action: 'keep', sources: [records[0].id] }] })
  const raced = learning('lands under the claim')
  const { rid } = migratedRid({ scope: 'project', repo, subject: 'release-notes', text: raced })
  afterStep('claim', `await fetch('${board.url}/messages', { method: 'POST', headers: { authorization: 'Bearer ${board.ownerToken}', 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'guide/gh/${repo}', id: '${rid}', text: '${raced}', labels: { rid: '${rid}', state: 'active', act: '1', subject: 'release-notes', origin: 'inferred', created: '2026-11-01' } }) })`)
  resetProxy()
  const held = await apply(host, fits)
  assert.equal(held.status, 1)
  assert.equal(held.stderr, `devchat: guide/gh/${repo} would hold 3 active record(s), over its cap of 2: retire records there, or reject lines of the plan. This plan holds the board: run apply again to resume once that is fixed, or let go of it with devchat-host migrate abandon --plan ${fits}.\n`)
  assert.deepEqual(posts(), [])
  assert.equal((await markerLabels()).migrating, fits)
  const [landed] = await roots(`guide/gh/${repo}`, `rid=${rid}`)
  await asOwner({ path: `/messages/${landed.id}/labels`, method: 'POST', body: { set: { state: 'retired' } } })
  assert.match(await ok(apply(host, fits)), /applied: 1 record\(s\) posted/u)
})

test('apply reads a rid back after duplicate_id: another profile\'s record is accepted, a post in another channel refuses', async () => {
  const host = await hostOf('host-dup')
  const [raced, foreign] = ['raced', 'foreign'].map((label, index) => bundleRecord({ id: fid(6000 + index), text: learning(label) }))
  const hash = await freeze({ host, bundles: [bundleOf('host-dup', [raced, foreign])], outputs: [{ action: 'keep', sources: [raced.id] }, { action: 'keep', sources: [foreign.id] }] })
  const [racedRecord, foreignRecord] = frozenOf(host, hash).records
  // Another machine's capture of the same learning lands between apply's read and its post.
  const otherPost = (record, channel, labels = record.labels) => fetch(`${proxy.url}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' },
    body: JSON.stringify({ channel, id: record.rid, text: record.text, labels: { ...labels, origin: 'explicit' } }),
  })
  resetProxy()
  let raceDone = false
  proxy.fault = (req, body) => {
    if (raceDone || req.method !== 'POST' || !body.includes(racedRecord.rid) || req.headers['x-board-profile'] !== 'migrate') return null
    raceDone = true
    return { until: otherPost(racedRecord, racedRecord.channel) }
  }
  // Without the plan's mig label: a record elsewhere that maps the source is refused before the claim.
  const { 'mig.1': _, ...unmapped } = foreignRecord.labels
  await (await otherPost(foreignRecord, 'guide/gh/example-owner/elsewhere', unmapped)).text()
  const refused = await apply(host, hash)
  assert.equal(refused.status, 1)
  assert.equal(refused.stderr, `devchat: ${foreignRecord.rid} is held on the board by a post that is not a guidance record in guide/global. If the board was claimed, run apply again to resume, or let go of it with devchat-host migrate abandon --plan ${hash}.\n`)
  assert.ok(!refused.stderr.includes(foreignRecord.text), 'no record text in the refusal')
  const accepted = (await roots('guide/global', `rid=${racedRecord.rid}`))
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].labels.origin, 'explicit', 'the other machine\'s record stands, read back after duplicate_id')
  assert.equal(posts().filter(({ body, profile }) => profile === 'migrate' && body.includes(racedRecord.rid)).length, 1)
  // Let go of the board for the next tests: the plan cannot finish.
  await execFileAsync(join(stubBin, 'devchat-host'), ['migrate', 'abandon', '--plan', hash])
})

test('M6: a late bundle resolves each row of the late table, and two late bundles fill the last slot once', async () => {
  const host = await hostOf('host-m6', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const repo = 'example-owner/late'
  // The board after an earlier plan: one record mapped from L1, and L3 on the source list.
  const l1 = bundleRecord({ id: fid(7001), text: learning('mapped') })
  const standingText = learning('standing')
  ownerRecord({ text: standingText, labels: { 'mig.1': l1.id } })
  const l3 = bundleRecord({ id: fid(7003), text: learning('listed') })
  const earlier = await freeze({ host, bundles: [bundleOf('host-m6', [l3])], outputs: [{ action: 'retire', sources: [l3.id] }] })
  await ok(apply(host, earlier))
  const late = [
    l1,
    bundleRecord({ id: fid(7002), text: learning('retired'), state: 'withdrawn' }),
    l3,
    bundleRecord({ id: fid(7004), text: ` ${standingText.toUpperCase()}! ` }),
    bundleRecord({ id: fid(7005), text: 'x'.repeat(401) }),
    bundleRecord({ id: fid(7006), text: 'Keep [confirmed] out of the record.' }),
    bundleRecord({ id: fid(7007), scope: 'project', repo, subject: 'release-notes', text: learning('first slot') }),
    bundleRecord({ id: fid(7008), scope: 'project', repo, subject: 'release-notes', text: learning('second slot') }),
  ]
  const lateFile = join(host.home, 'bundle-laptop-late.json')
  writeFileSync(lateFile, JSON.stringify(bundleOf('laptop', late)))
  const lateHashOut = await ok(host.run(['migrate', 'plan', '--late', lateFile]))
  const lateHash = /^plan ([0-9a-f]{64})$/mu.exec(lateHashOut)[1]
  resetProxy()
  const output = await ok(apply(host, lateHash))
  assert.match(output, /applied: 1 record\(s\) posted, 0 already on the board, 1 source\(s\) listed/u)
  assert.match(output, /^mapped 1, listed 1, retired 1, same learning 1, over 400 1, refused 1, posted 1, at its cap 1$/mu)
  for (const [id, outcome] of [[fid(7005), 'over 400'], [fid(7006), 'refused'], [fid(7008), 'at its cap']]) assert.match(output, new RegExp(`^${id} stays on its machine: ${outcome}$`, 'mu'))
  const [posted] = await roots(`guide/gh/${repo}`)
  assert.equal(posted.labels['mig.1'], fid(7007))
  await completeOn({ hash: lateHash, list: [fid(7002)] })

  // A finished late plan stays finished: its rerun writes nothing, even once its channel has room
  // for the record it left on its machine.
  const calls = stubCalls().length
  resetProxy()
  assert.match(await ok(apply(host, lateHash)), /is already applied/u)
  await asOwner({ path: `/messages/${posted.id}/labels`, method: 'POST', body: { set: { state: 'retired' } } })
  assert.match(await ok(apply(host, lateHash)), /is already applied/u)
  assert.equal(stubCalls().length, calls, 'a rerun takes no sudo step')
  assert.deepEqual(posts(), [], 'a rerun posts nothing')
  await asOwner({ path: `/messages/${posted.id}/labels`, method: 'POST', body: { set: { state: 'active' } } })

  // A second late bundle while another plan holds the board: its claim fails and it posts nothing.
  const holder = bundleRecord({ id: fid(7010), text: learning('holder') })
  const holding = await freeze({ host, bundles: [bundleOf('host-m6', [holder])], outputs: [{ action: 'keep', sources: [holder.id] }] })
  failStep('release')
  assert.equal((await apply(host, holding)).status, 1)
  const secondFile = join(host.home, 'bundle-desk-late.json')
  writeFileSync(secondFile, JSON.stringify(bundleOf('desk', [bundleRecord({ id: fid(7011), scope: 'project', repo, subject: 'release-notes', text: learning('third slot') })])))
  const second = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--late', secondFile])))[1]
  resetProxy()
  const blocked = await apply(host, second)
  assert.equal(blocked.status, 1)
  assert.match(blocked.stderr, /devchat-host migrate claim exited 1\. Nothing was applied\./u)
  assert.deepEqual(posts(), [])
  await ok(apply(host, holding))
  assert.match(await ok(apply(host, second)), /applied: 0 record\(s\) posted, 0 already on the board, 0 source\(s\) listed/u)
  assert.equal((await roots(`guide/gh/${repo}`)).length, 1, 'the last slot is filled once')
})

test('collect --late on a work machine takes the board as its index, with GETs only', async () => {
  resetProxy()
  const node = machine({ name: 'work-late', config: { mode: 'read', lanes: 'on' } })
  writeFileSync(node.terms, `${term}\n`)
  chmodSync(node.terms, 0o600)
  const store = join(root, 'store-work-late')
  const base = shared(learning('base'))
  writeStore(store, [base])
  const hostIndex = join(root, 'work-late-index.json')
  writeFileSync(hostIndex, JSON.stringify(bundleOf('host', [])))
  await ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex]))
  // On the board: `listed` on the source list, `same`'s learning, and a record whose `mig.1` label,
  // which the tailnet login wrote, names `mapped`.
  const mapped = shared(learning('work mapped'))
  await tailnetRecord({ text: learning('merged elsewhere'), labels: { 'mig.1': idOf(mapped) } })
  const listedHost = await hostOf('host-work-late')
  const listed = shared(learning('work listed'))
  const retireHash = await freeze({ host: listedHost, bundles: [bundleOf('host-work-late', [bundleRecord({ id: idOf(listed), text: listed.text })])], outputs: [{ action: 'retire', sources: [idOf(listed)] }] })
  await ok(apply(listedHost, retireHash))
  const sameText = learning('work same')
  ownerRecord({ text: sameText })
  const same = shared(`${sameText.slice(0, -1)}!`)
  const fresh = shared(learning('work fresh'))
  const secret = shared(`Ask ${term} before you merge.`)
  // Mapped on the board, but too long for any bundle: it stays here, and the collect still runs.
  const long = shared(`Keep the notes short ${'and plain '.repeat(410)}.`)
  ownerRecord({ text: learning('long elsewhere'), labels: { 'mig.1': idOf(long) } })
  writeStore(store, [base, mapped, listed, same, fresh, secret, long])
  resetProxy()
  const result = await node.run(['migrate', 'collect', '--guide-root', store, '--late'])
  assert.equal(result.status, 0, result.stderr)
  const lateBundle = readJson(join(node.migrateDir, 'bundle-work-late-late.json'))
  assert.deepEqual(lateBundle.records.map(({ id }) => id).sort(), [idOf(listed), idOf(same)].sort(), 'what the source list or the board\'s learning holds leaves; the rest waits for an answer')
  assert.equal(readJson(join(node.migrateDir, 'collected.json')).records.find(({ id }) => id === idOf(mapped)).disposition, 'held:work', 'a mig label the tailnet login can write is no approval')
  assert.equal(readJson(join(node.migrateDir, 'collected.json')).records.find(({ id }) => id === idOf(long)).disposition, 'held:too-long')
  assert.match(await ok(node.run(['migrate', 'collect', '--guide-root', store, '--late'])), /have not changed/u, 'a rerun keeps each hold as it was')
  assert.ok(proxy.requests.every(({ method }) => method === 'GET'), 'a late collect only reads the board')
  assert.ok(proxy.requests.every(({ path }) => !path.includes(term)), 'no term in a query')
  for (const text of [result.stdout, result.stderr, readFileSync(join(node.migrateDir, 'collected.json'), 'utf8'), JSON.stringify(lateBundle)]) assert.ok(!text.includes(term), 'the term stays on this machine')
})

test('plan --late freezes the bundle file under the late H, refuses a bundle it cannot read, and apply refuses one changed since', async () => {
  const host = machine({ name: 'host-late-file' })
  const file = join(host.home, 'bundle.json')
  const secret = learning('kept secret')
  const write = (content) => writeFileSync(file, content)
  const planLate = () => host.run(['migrate', 'plan', '--late', file])
  write(Buffer.from([0xff, 0xfe, 0x00]))
  assert.equal((await planLate()).stderr, 'devchat: the late bundle is not a readable UTF-8 file. Nothing was planned.\n')
  write(`{"records": "${secret}"`)
  assert.equal((await planLate()).stderr, 'devchat: the late bundle is not JSON. Nothing was planned.\n')
  write(JSON.stringify({ ...bundleOf('laptop', [bundleRecord({ id: fid(8000), text: secret })]), schema: 2 }))
  const refused = await planLate()
  assert.match(refused.stderr, /^devchat: the late bundle: .+\. Nothing was planned\.\n$/u)
  assert.ok(!refused.stderr.includes(secret), 'no record text in the refusal')
  assert.equal(existsSync(join(host.migrateDir, 'plans')), false, 'nothing was frozen')

  const text = JSON.stringify(bundleOf('laptop', [bundleRecord({ id: fid(8000), text: secret })]))
  write(text)
  const hash = sha256(JSON.stringify([1, 'late', sha256(text)]))
  assert.match(await ok(planLate()), new RegExp(`^plan ${hash}$`, 'mu'))
  const path = join(host.migrateDir, 'plans', `${hash}.json`)
  assert.deepEqual(readJson(path), { schema: 1, kind: 'late', hash, bundle: text })
  writeFileSync(path, JSON.stringify({ ...readJson(path), bundle: text.replace('kept secret', 'changed') }))
  const changed = await apply(host, hash)
  assert.equal(changed.stderr, `devchat: plans/${hash}.json does not hash to its plan hash: it changed after plan --late. Nothing was applied.\n`)
})

// A frozen plan changed by hand and hashed again, as a tampered plan file would be.
const rehashed = ({ host, hash, change }) => {
  const { hash: _, ...plan } = change(frozenOf(host, hash))
  const again = planHash(plan)
  writeFileSync(join(host.migrateDir, 'plans', `${again}.json`), JSON.stringify({ ...plan, hash: again }))
  return again
}
const refusesBeforeWrites = async ({ host, hash, stderr, options }) => {
  const calls = stubCalls().length
  resetProxy()
  const result = await apply(host, hash, options)
  assert.equal(result.status, 1)
  if (stderr instanceof RegExp) assert.match(result.stderr, stderr)
  else assert.equal(result.stderr, stderr)
  assert.equal(stubCalls().length, calls, 'no devchat-host step ran')
  assert.deepEqual(posts(), [], 'nothing was posted')
  return result
}

test('F1: a finished late plan stays applied after a later plan maps a source it listed; a receipt for another list refuses before the claim', async () => {
  const host = await hostOf('host-f1')
  const listedLate = bundleRecord({ id: fid(9001), text: learning('late listed'), state: 'withdrawn' })
  const file = join(host.home, 'late-f1.json')
  writeFileSync(file, JSON.stringify(bundleOf('laptop-f1', [listedLate])))
  const finished = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--late', file])))[1]
  await ok(apply(host, finished))
  ownerRecord({ text: learning('maps the listed source'), labels: { 'mig.1': listedLate.id } })
  const calls = stubCalls().length
  resetProxy()
  assert.match(await ok(apply(host, finished)), /is already applied/u)
  assert.equal(stubCalls().length, calls, 'a rerun takes no sudo step')

  // A late apply that stopped after its sources, then lost a listed source to a later mapping.
  const stopped = bundleRecord({ id: fid(9002), text: learning('late stopped'), state: 'withdrawn' })
  const stoppedFile = join(host.home, 'late-f1b.json')
  writeFileSync(stoppedFile, JSON.stringify(bundleOf('desk-f1', [stopped])))
  const held = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--late', stoppedFile])))[1]
  failStep('release')
  assert.equal((await apply(host, held)).status, 1)
  ownerRecord({ text: learning('maps the stopped source'), labels: { 'mig.1': stopped.id } })
  const [receipt] = await receiptOf(held)
  await refusesBeforeWrites({ host, hash: held, stderr: `devchat: the board holds a receipt for this plan with another source list (digest ${receipt.labels.digest}): the board changed since this plan's apply began. The claim for ${held} is still held: let go of it with devchat-host migrate abandon --plan ${held}. Nothing was applied.\n` })
  await execFileAsync(join(stubBin, 'devchat-host'), ['migrate', 'abandon', '--plan', held])

  // A normal plan whose receipt names another list.
  const kept = bundleRecord({ id: fid(9003), text: learning('normal kept') })
  const normal = await freeze({ host, bundles: [bundleOf('host-f1', [kept])], outputs: [{ action: 'keep', sources: [kept.id] }] })
  postAsHost({ on: board, channel: 'sys', id: `migration-receipt:${normal}`, text: 'migration receipt', labels: { kind: 'migration-receipt', plan: normal, sources: '1', digest: 'd'.repeat(64) } })
  await refusesBeforeWrites({ host, hash: normal, stderr: /another source list \(digest d{64}\)/u })
})

test("F2: the host refuses a record outside its allowlist, and a late apply reads its channels even when the board's listing leaves one out", async () => {
  const host = await hostOf('host-f2', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const stranger = bundleRecord({ id: fid(9101), scope: 'project', repo: 'stranger-owner/tools', subject: 'release-notes', text: learning('stranger') })
  const file = join(host.home, 'late-f2.json')
  writeFileSync(file, JSON.stringify(bundleOf('laptop-f2', [stranger])))
  const late = await host.run(['migrate', 'plan', '--late', file])
  assert.equal(late.stderr, `devchat: the late bundle: record ${stranger.id} is for a repo whose owner is not on this machine's allowlist. Nothing was planned.\n`)
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  writeFileSync(join(host.migrateDir, 'bundles', 'laptop-f2.json'), JSON.stringify(bundleOf('laptop-f2', [stranger])))
  assert.match((await host.run(['migrate', 'plan', '--items', '--machines', 'laptop-f2'])).stderr, /is for a repo whose owner is not on this machine's allowlist/u)
  rmSync(join(host.migrateDir, 'bundles', 'laptop-f2.json'))

  const kept = bundleRecord({ id: fid(9102), text: learning('f2 kept') })
  const hash = await freeze({ host, bundles: [bundleOf('host-f2', [kept])], outputs: [{ action: 'keep', sources: [kept.id] }] })
  const moved = rehashed({ host, hash, change: (plan) => ({ ...plan, records: plan.records.map((record) => ({ ...record, channel: 'guide/gh/stranger-owner/tools' })) }) })
  await refusesBeforeWrites({ host, hash: moved, stderr: `devchat: plans/${moved}.json holds a record that is for a channel whose owner is not on this machine's allowlist (line 1). Nothing was applied.\n` })

  // The channel's one slot is taken; the board's channel listing leaves the channel out.
  const repo = 'example-owner/unlisted'
  ownerRecord({ channel: `guide/gh/${repo}`, subject: 'release-notes', text: learning('takes the slot') })
  const second = bundleRecord({ id: fid(9103), scope: 'project', repo, subject: 'release-notes', text: learning('wants the slot') })
  writeFileSync(file, JSON.stringify(bundleOf('laptop-f2', [second])))
  const slot = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--late', file])))[1]
  resetProxy()
  proxy.fault = (req) => (req.method === 'GET' && req.url.startsWith('/api/board/channels') ? { status: 200, body: JSON.stringify({ channels: [] }) } : null)
  const output = await ok(apply(host, slot))
  assert.match(output, new RegExp(`^${second.id} stays on its machine: at its cap$`, 'mu'))
  assert.equal((await roots(`guide/gh/${repo}`)).length, 1)
})

test('F3: a plan record whose rid stands without its sources refuses before the claim, and so does a record that lands without them', async () => {
  const host = await hostOf('host-f3')
  const [a, b] = ['merge a', 'merge b'].map((label, index) => bundleRecord({ id: fid(9201 + index), text: learning(`f3 ${label}`) }))
  const merged = learning('f3 merged')
  const hash = await freeze({ host, bundles: [bundleOf('host-f3', [a, b])], outputs: [{ action: 'merge', sources: [a.id, b.id], subject: 'pr-review', text: merged }] })
  const [record] = frozenOf(host, hash).records
  ownerRecord({ text: merged })
  await refusesBeforeWrites({ host, hash, stderr: `devchat: line 1: ${record.rid} stands on the board without this plan's sources, and any line that plans the same learning plans it again: in plan.json, make line 1 a rewrite whose text says another learning, or a retire of its sources when the board's record already says it, then run devchat migrate plan --from again. Nothing was applied.\n` })

  // Another machine's capture of the learning lands between apply's read and its post.
  const raced = bundleRecord({ id: fid(9203), text: learning('f3 raced') })
  const racing = await freeze({ host, bundles: [bundleOf('host-f3', [raced])], outputs: [{ action: 'keep', sources: [raced.id] }] })
  const [racedRecord] = frozenOf(host, racing).records
  const { 'mig.1': _, ...captured } = racedRecord.labels
  resetProxy()
  let done = false
  proxy.fault = (req, body) => {
    if (done || req.method !== 'POST' || !body.includes(racedRecord.rid) || req.headers['x-board-profile'] !== 'migrate') return null
    done = true
    return { until: fetch(`${proxy.url}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' }, body: JSON.stringify({ channel: racedRecord.channel, id: racedRecord.rid, text: racedRecord.text, labels: captured }) }) }
  }
  const result = await apply(host, racing)
  assert.equal(result.stderr, `devchat: line 1: ${racedRecord.rid} stands on the board without this plan's sources. If the board was claimed, run apply again to resume, or let go of it with devchat-host migrate abandon --plan ${racing}.\n`)
  assert.equal((await receiptOf(racing))[0].labels.done, undefined, 'no done receipt')
  // A release by hand with the plan's own records file is refused: the record stands, but maps no
  // source, and no rerun changes that. Abandoned, the plan refuses before its claim.
  const released = await execFileAsync(join(stubBin, 'devchat-host'), ['migrate', 'release', '--plan', racing, '--file', await boundFile(host, racing)])
    .then(() => ({ code: 0, stderr: '' }), ({ code, stderr }) => ({ code, stderr }))
  assert.equal(released.code, 1)
  assert.match(released.stderr, new RegExp(`such as ${racedRecord.rid} in guide/global \\(planned active, mapping ${raced.id}\\)\\. A rerun cannot change that: let go with devchat-host migrate abandon --plan ${racing}, then plan its sources again`, 'u'))
  assert.equal((await receiptOf(racing))[0].labels.done, undefined, 'still no done receipt')
  await execFileAsync(join(stubBin, 'devchat-host'), ['migrate', 'abandon', '--plan', racing])
  const rerun = await apply(host, racing)
  assert.equal(rerun.status, 1)
  assert.equal(rerun.stderr, `devchat: line 1: ${racedRecord.rid} stands on the board without this plan's sources, and any line that plans the same learning plans it again: in plan.json, make line 1 a rewrite whose text says another learning, or a retire of its sources when the board's record already says it, then run devchat migrate plan --from again. Nothing was applied.\n`)
})

test('F4, F5, F7: the host refuses a label key over 64, an ID twice, and a machine name the guard refuses, before it freezes anything', async () => {
  const host = await hostOf('host-f4')
  const file = join(host.home, 'late-f4.json')
  const planLate = (bundle) => {
    writeFileSync(file, JSON.stringify(bundle))
    return host.run(['migrate', 'plan', '--late', file])
  }
  const longTrigger = { ...bundleRecord({ id: fid(9301), text: learning('f4 trigger') }), triggers: ['t'.repeat(60)] }
  assert.equal((await planLate(bundleOf('laptop-f4', [longTrigger]))).stderr, `devchat: the late bundle: record ${longTrigger.id} would carry labels a guidance record cannot, such as a trigger key over 64 characters. Nothing was planned.\n`)
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  writeFileSync(join(host.migrateDir, 'bundles', 'laptop-f4.json'), JSON.stringify(bundleOf('laptop-f4', [longTrigger])))
  assert.match((await host.run(['migrate', 'plan', '--items', '--machines', 'laptop-f4'])).stderr, /would carry labels a guidance record cannot/u)
  rmSync(join(host.migrateDir, 'bundles', 'laptop-f4.json'))

  const twice = bundleRecord({ id: fid(9302), text: learning('f5 twice') })
  assert.equal((await planLate(bundleOf('laptop-f4', [twice, { ...twice, state: 'withdrawn' }]))).stderr, `devchat: the late bundle: record ${twice.id} appears more than once in the bundle. Nothing was planned.\n`)

  const secretName = `laptop sk-${'a'.repeat(24)}`
  const named = await planLate(bundleOf(secretName, [twice]))
  assert.equal(named.stderr, "devchat: the late bundle: its machine name holds text the guard refuses. Nothing was planned.\n")
  const bidi = await ok(planLate(bundleOf('laptop\u202edesk', [twice])))
  assert.match(bidi, /^late bundle of laptop\\u202edesk: 1 record\(s\)$/mu)
})

test('F6: apply refuses when devchat-host claimed a board that is not this machine\'s, before any post', async () => {
  const host = await hostOf('host-f6')
  const record = bundleRecord({ id: fid(9401), text: learning('f6 kept') })
  const hash = await freeze({ host, bundles: [bundleOf('host-f6', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  mkdirSync(join(root, 'other-board'))
  const other = await startBoardServer({ directory: join(root, 'other-board') })
  try {
    postAsHost({ on: other, channel: 'sys', id: 'board', text: 'devchat board marker', labels: { epoch: '1' } })
    resetProxy()
    const result = await apply(host, hash, { extraEnv: { STUB_BOARD_URL: other.url, STUB_CONFIG_HOME: other.configHome } })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /devchat: devchat-host claimed a board, but .+ does not show this plan's claim: point this machine at the host's board\. Run apply again once it does\.\n$/u)
    assert.deepEqual(stubCalls().slice(-1).map((call) => call.split(' ')[1]), ['claim'], 'only the claim ran')
    assert.deepEqual(posts(), [])
    assert.equal((await markerLabels()).migrating, undefined, "this machine's board holds no claim")
  } finally {
    await other.stop()
  }
})

test('F8, F10: apply refuses a rehashed plan record that is not a new guidance record, naming only its line', async () => {
  const host = await hostOf('host-f10')
  const record = bundleRecord({ id: fid(9501), text: learning('f10 kept') })
  const hash = await freeze({ host, bundles: [bundleOf('host-f10', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  const changed = (labels, rid) => rehashed({ host, hash, change: (plan) => ({ ...plan, records: plan.records.map((each) => ({ ...each, rid: rid ?? each.rid, labels: labels(each.labels) })) }) })
  const refusal = (hashOf, reason) => `devchat: plans/${hashOf}.json holds a record that ${reason} (line 1). Nothing was applied.\n`
  const leak = changed((labels) => labels, 'leak-zzsecret')
  await refusesBeforeWrites({ host, hash: leak, stderr: refusal(leak, "carries labels that are not a guidance record's") })
  for (const labels of [
    ({ act: _, ...rest }) => ({ ...rest, state: 'withdrawn' }),
    (rest) => ({ ...rest, act: '2' }),
    ({ act: _, ...rest }) => ({ ...rest, state: 'candidate', act: '1' }),
  ]) {
    const again = changed(labels)
    await refusesBeforeWrites({ host, hash: again, stderr: refusal(again, 'is not a new active or candidate record') })
  }
  const trigger = changed((rest) => ({ ...rest, [`trigger.sk-${'a'.repeat(24)}`]: '1' }))
  await refusesBeforeWrites({ host, hash: trigger, stderr: refusal(trigger, 'holds text a capture refuses') })
})

test('F9: a channel over its active cap still takes a candidate', async () => {
  const host = await hostOf('host-f9', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const repo = 'example-owner/full'
  for (const label of ['one', 'two']) ownerRecord({ channel: `guide/gh/${repo}`, subject: 'release-notes', text: learning(`f9 ${label}`) })
  const candidate = bundleRecord({ id: fid(9601), scope: 'project', repo, subject: 'release-notes', text: learning('f9 candidate'), state: 'candidate' })
  const hash = await freeze({ host, bundles: [bundleOf('host-f9', [candidate])], outputs: [{ action: 'keep', sources: [candidate.id] }] })
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted/u)
})

test('F11: plan takes one mode, and apply names why devchat-host could not run', async () => {
  const host = await hostOf('host-f11')
  for (const args of [['--items', '--late', 'b.json'], ['--items', '--from', 'p.json'], ['--machines', 'a', '--late', 'b.json']]) {
    const result = await host.run(['migrate', 'plan', ...args])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^devchat: usage: devchat migrate plan /u)
  }
  const record = bundleRecord({ id: fid(9701), text: learning('f11 kept') })
  const hash = await freeze({ host, bundles: [bundleOf('host-f11', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  const notExecutable = join(host.home, 'devchat-host')
  writeFileSync(notExecutable, '#!/bin/sh\n')
  const result = await host.run(['migrate', 'apply', '--plan', hash, '--host-bin', notExecutable])
  assert.equal(result.stderr, `devchat: ${notExecutable} could not run (EACCES). Nothing was applied.\n`)
})

// Critic round 1 on M2.
const stub = join(stubBin, 'devchat-host')
const freezeLate = async ({ host, machineName, records }) => {
  const file = join(host.home, `late-${machineName}.json`)
  writeFileSync(file, JSON.stringify(bundleOf(machineName, records)))
  return /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--late', file])))[1]
}
const failPostsOf = (text) => {
  proxy.fault = (req, body) => (req.method === 'POST' && req.headers['x-board-profile'] === 'migrate' && body.includes(text) ? 503 : null)
}

test('R1-1: a late plan whose post failed after sources gets done=1 only once its record stands: a release by hand is refused, and abandon lets apply resume', async () => {
  const host = await hostOf('host-r1-1')
  // Sol's sequence: the post fails after sources, and the board is released by hand.
  const released = bundleRecord({ id: fid(12502), text: learning('r1-1 released by hand') })
  const releasedHash = await freezeLate({ host, machineName: 'laptop-r1-1b', records: [released] })
  resetProxy()
  failPostsOf(released.text)
  assert.equal((await apply(host, releasedHash)).status, 1)
  const handRelease = (args) => execFileAsync(stub, ['migrate', 'release', '--plan', releasedHash, ...args]).then(() => ({ code: 0, stderr: '' }), ({ code, stderr }) => ({ code, stderr }))
  const bare = await handRelease([])
  assert.equal(bare.code, 1, 'a release without the plan\'s records is refused')
  const { rid } = migratedRid({ scope: 'shared', subject: released.subject, text: released.text })
  const recordsFile = join(host.home, 'r1-1-records')
  writeFileSync(recordsFile, `guide/global ${rid} active ${released.id}\n`)
  const missing = await handRelease(['--file', recordsFile])
  assert.equal(missing.code, 1, 'a release with a record missing is refused')
  assert.match(missing.stderr, new RegExp(`plan ${releasedHash} is not complete: 1 of its 1 record\\(s\\) do not stand on the board, such as ${rid} \\(active\\) in guide/global\\. migrating stays set`, 'u'))
  assert.equal((await markerLabels()).migrating, releasedHash, 'the board stays claimed')
  assert.equal((await receiptOf(releasedHash))[0].labels.done, undefined, 'no done while the record is missing')
  resetProxy()
  assert.match(await ok(apply(host, releasedHash)), /applied: 1 record\(s\) posted, 0 already on the board, 0 source\(s\) listed/u)
  assert.equal((await roots('guide/global')).filter(({ labels }) => labels['mig.1'] === released.id).length, 1, 'the record stands once')
  assert.equal((await receiptOf(releasedHash))[0].labels.done, '1', 'done once the record stands')
  assert.equal(readFileSync(await boundFile(host, releasedHash), 'utf8'), `guide/global ${rid} active ${released.id}\n`, 'apply gave release the plan\'s records')

  // After a failed post, abandon lets go of the board without completing the plan, and apply resumes.
  const resumed = bundleRecord({ id: fid(12501), text: learning('r1-1 resumed') })
  const resumedHash = await freezeLate({ host, machineName: 'laptop-r1-1a', records: [resumed] })
  resetProxy()
  failPostsOf(resumed.text)
  const failed = await apply(host, resumedHash)
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, new RegExp(`answered 503\\. If the board was claimed, run apply again to resume, or let go of it with devchat-host migrate abandon --plan ${resumedHash}\\.\\n$`, 'u'))
  assert.equal((await receiptOf(resumedHash))[0].labels.listed, '1', 'sources ran before the post failed')
  await execFileAsync(stub, ['migrate', 'abandon', '--plan', resumedHash])
  assert.equal((await markerLabels()).migrating, undefined, 'abandon lets go of the board')
  assert.equal((await receiptOf(resumedHash))[0].labels.done, undefined, 'abandon leaves the receipt incomplete')
  resetProxy()
  assert.match(await ok(apply(host, resumedHash)), /applied: 1 record\(s\) posted, 0 already on the board, 0 source\(s\) listed/u)
  assert.equal((await roots('guide/global')).filter(({ labels }) => labels['mig.1'] === resumed.id).length, 1, 'the record stands once')
  assert.match(await ok(apply(host, resumedHash)), /is already applied/u)
})

test('R1-2: a source another plan already mapped, or listed as retired, refuses before the claim and under it', async () => {
  const host = await hostOf('host-r1-2')
  // Sol's sequence: freeze a rewrite of S, apply a late bundle that holds S, then apply the rewrite.
  const source = bundleRecord({ id: fid(12601), text: learning('r1-2 source') })
  const rewrite = await freeze({ host, bundles: [bundleOf('host-r1-2', [source])], outputs: [{ action: 'rewrite', sources: [source.id], text: learning('r1-2 rewritten') }] })
  const late = await freezeLate({ host, machineName: 'laptop-r1-2', records: [source] })
  await ok(apply(host, late))
  const { rid: lateRid } = migratedRid({ scope: 'shared', subject: source.subject, text: source.text })
  await refusesBeforeWrites({ host, hash: rewrite, stderr: `devchat: line 1: source ${source.id} is already mapped to ${lateRid} in guide/global: reject line 1 in plan.json, then run devchat migrate plan --from again. Nothing was applied.\n` })
  assert.equal((await roots('guide/global')).filter(({ labels }) => Object.values(labels).includes(source.id)).length, 1, 'one root maps the source')

  // A source the source list holds as retired.
  const retired = bundleRecord({ id: fid(12602), text: learning('r1-2 retired') })
  const keep = await freeze({ host, bundles: [bundleOf('host-r1-2', [retired])], outputs: [{ action: 'keep', sources: [retired.id] }] })
  const retire = await freeze({ host, bundles: [bundleOf('host-r1-2', [retired])], outputs: [{ action: 'retire', sources: [retired.id] }] })
  await ok(apply(host, retire))
  await refusesBeforeWrites({ host, hash: keep, stderr: `devchat: line 1: source ${retired.id} is on the source list as retired: reject line 1 in plan.json, then run devchat migrate plan --from again. Nothing was applied.\n` })

  // A source the plan retires that a late plan already mapped.
  const mappedLate = bundleRecord({ id: fid(12604), text: learning('r1-2 mapped late') })
  const retireMapped = await freeze({ host, bundles: [bundleOf('host-r1-2', [mappedLate])], outputs: [{ action: 'retire', sources: [mappedLate.id] }] })
  await ok(apply(host, await freezeLate({ host, machineName: 'laptop-r1-2b', records: [mappedLate] })))
  const { rid: mappedRid } = migratedRid({ scope: 'shared', subject: mappedLate.subject, text: mappedLate.text })
  await refusesBeforeWrites({ host, hash: retireMapped, stderr: `devchat: source ${mappedLate.id}, which this plan retires, is already mapped to ${mappedRid}: plan it again with devchat migrate plan --from. Nothing was applied.\n` })
  assert.ok(!(await sourceList()).includes(mappedLate.id), 'the mapped source is not listed as retired')

  // A mapping that lands after the first read, before the read under the claim.
  const raced = bundleRecord({ id: fid(12603), text: learning('r1-2 raced') })
  const racing = await freeze({ host, bundles: [bundleOf('host-r1-2', [raced])], outputs: [{ action: 'keep', sources: [raced.id] }] })
  const otherText = learning('r1-2 maps the raced source')
  const { rid: otherRid } = migratedRid({ scope: 'shared', subject: 'pr-review', text: otherText })
  afterStep('claim', `await fetch('${proxy.url}/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' }, body: JSON.stringify({ channel: 'guide/global', id: '${otherRid}', text: '${otherText}', labels: { rid: '${otherRid}', state: 'active', act: '1', subject: 'pr-review', origin: 'inferred', created: '2026-11-01', 'mig.1': '${raced.id}' } }) })`)
  resetProxy()
  const underClaim = await apply(host, racing)
  assert.equal(underClaim.status, 1)
  assert.equal(underClaim.stderr, `devchat: line 1: source ${raced.id} is already mapped to ${otherRid} in guide/global: reject line 1 in plan.json, then run devchat migrate plan --from again. This plan holds the board: run apply again to resume once that is fixed, or let go of it with devchat-host migrate abandon --plan ${racing}.\n`)
  assert.deepEqual(posts().filter(({ profile }) => profile === 'migrate'), [])
  await execFileAsync(stub, ['migrate', 'abandon', '--plan', racing])
})

test('R1-3: a guidance write that lands beside the posts never lets apply report success over a cap', async () => {
  const host = await hostOf('host-r1-3', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const project = (repo, label, n) => bundleRecord({ id: fid(n), scope: 'project', repo, subject: 'release-notes', text: learning(label) })
  // Sol's interleaving: a client's write lands during sources, after apply's read under the claim.
  const repoA = 'example-owner/r1-cap-a'
  const a = project(repoA, 'r1-3 a', 9701)
  const aHash = await freeze({ host, bundles: [bundleOf('host-r1-3', [a])], outputs: [{ action: 'keep', sources: [a.id] }] })
  const [aRecord] = frozenOf(host, aHash).records
  const clientA = learning('r1-3 client a')
  const { rid: clientRid } = migratedRid({ scope: 'project', repo: repoA, subject: 'release-notes', text: clientA })
  afterStep('sources', `await fetch('${proxy.url}/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' }, body: JSON.stringify({ channel: 'guide/gh/${repoA}', id: '${clientRid}', text: '${clientA}', labels: { rid: '${clientRid}', state: 'active', act: '1', subject: 'release-notes', origin: 'inferred', created: '2026-11-01' } }) })`)
  resetProxy()
  const first = await apply(host, aHash)
  assert.equal(first.status, 1, 'never success over the cap')
  assert.equal(first.stderr, `devchat: guide/gh/${repoA} holds 1 active record(s), at its cap of 1, before line 1 (${aRecord.rid}) is posted: retire records there, then run apply again to resume, or let go of the board with devchat-host migrate abandon --plan ${aHash}. This plan holds the board.\n`)
  assert.deepEqual(posts().filter(({ profile }) => profile === 'migrate'), [], 'apply posted nothing')
  assert.equal(stubCalls().at(-1).split(' ')[1], 'sources', 'no release')
  assert.equal((await receiptOf(aHash))[0].labels.done, undefined)
  assert.equal((await markerLabels()).migrating, aHash, 'the claim stays held')
  await execFileAsync(stub, ['migrate', 'abandon', '--plan', aHash])

  // The write lands between that count and apply's post: apply counts once more after its posts.
  const repoB = 'example-owner/r1-cap-b'
  const b = project(repoB, 'r1-3 b', 9702)
  const bHash = await freeze({ host, bundles: [bundleOf('host-r1-3', [b])], outputs: [{ action: 'keep', sources: [b.id] }] })
  const [bRecord] = frozenOf(host, bHash).records
  const clientB = learning('r1-3 client b')
  resetProxy()
  let raced = false
  proxy.fault = (req, body) => {
    if (raced || req.method !== 'POST' || req.headers['x-board-profile'] !== 'migrate' || !body.includes(bRecord.rid)) return null
    raced = true
    return { until: tailnetRecord({ channel: `guide/gh/${repoB}`, subject: 'release-notes', text: clientB }) }
  }
  const second = await apply(host, bHash)
  assert.equal(second.status, 1, 'never success over the cap')
  assert.match(second.stderr, new RegExp(`^devchat: guide/gh/${repoB} holds 2 active record\\(s\\), over its cap of 1: .*${bRecord.rid} \\(this plan\\).*\\. Retire records there, then run apply again to finish, or let go of the board with devchat-host migrate abandon --plan ${bHash}\\. This plan holds the board\\.\\n$`, 'u'))
  assert.equal(stubCalls().at(-1).split(' ')[1], 'sources', 'no release')
  assert.equal((await receiptOf(bHash))[0].labels.done, undefined)
  await execFileAsync(stub, ['migrate', 'abandon', '--plan', bHash])
})

test('R1-6: a second apply that read the board before the first released it finds the plan done and claims nothing', async () => {
  const host = await hostOf('host-r1-6')
  const record = bundleRecord({ id: fid(12801), text: learning('r1-6 raced apply') })
  const hash = await freeze({ host, bundles: [bundleOf('host-r1-6', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  await ok(apply(host, hash))
  // The second apply's first read misses the receipt, as a read made before the first release would.
  resetProxy()
  let hidden = false
  proxy.fault = (req) => {
    if (hidden || req.method !== 'GET' || !req.url.includes('kind%3Dmigration-receipt')) return null
    hidden = true
    return { status: 200, body: JSON.stringify({ threads: [] }) }
  }
  const seen = join(stubDir, 'r1-6-claimed')
  afterStep('claim', `const answer = await fetch('${board.url}/messages/${marker.id}', { headers: { authorization: 'Bearer ${board.ownerToken}' } })
const { message } = await answer.json()
const { writeFileSync } = await import('node:fs')
writeFileSync('${seen}', message.labels.migrating ?? 'unset')`)
  const second = await ok(apply(host, hash))
  assert.ok(hidden, 'the first read missed the receipt')
  assert.match(second, /is already applied/u)
  assert.equal(readFileSync(seen, 'utf8'), 'unset', 'devchat-host did not claim the board again')
  assert.equal(stubCalls().at(-1).split(' ')[1], 'claim', 'no sources and no release')
  assert.deepEqual(posts(), [])
})

test('R1-7: a machine that turns into a work machine holds the project records its personal late collect bundled', async () => {
  resetProxy()
  const node = machine({ name: 'r1-7' })
  const store = join(root, 'store-r1-7')
  const base = shared(learning('r1-7 base'))
  writeStore(store, [base])
  await ok(node.run(['migrate', 'collect', '--guide-root', store]))
  const project = tools('example-owner/tools', learning('r1-7 project'))
  writeStore(store, [base, project])
  await ok(node.run(['migrate', 'collect', '--guide-root', store, '--late']))
  const lateBundle = join(node.migrateDir, 'bundle-r1-7-late.json')
  assert.deepEqual(readJson(lateBundle).records.map(({ id }) => id), [idOf(project)], 'the personal late collect bundled the project record')
  writeFileSync(node.terms, `${term}\n`)
  chmodSync(node.terms, 0o600)
  const output = await ok(node.run(['migrate', 'collect', '--guide-root', store, '--late']))
  assert.doesNotMatch(output, /have not changed/u)
  assert.equal(existsSync(lateBundle), false, 'the late bundle held only the project record, so it goes')
  assert.equal(readJson(join(node.migrateDir, 'collected.json')).records.find(({ id }) => id === idOf(project)).disposition, 'held:work')
})

test('R1b: apply refuses before any write when the app beside the board is older than this plugin: update devchat-host first', async () => {
  const host = await hostOf('host-r1b-version')
  const record = bundleRecord({ id: fid(12901), text: learning('r1b version') })
  const hash = await freeze({ host, bundles: [bundleOf('host-r1b-version', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  for (const version of ['0.0.1', undefined]) {
    const calls = stubCalls().length
    resetProxy()
    proxy.app = { ...contractApp, version }
    const result = await apply(host, hash)
    assert.equal(result.status, 1)
    assert.equal(result.stderr, `devchat: the board's devchat app is ${version ?? 'an unknown version'}, and migrate apply in this plugin (${pluginRelease}) needs devchat-host ${pluginRelease} or later on the host: update devchat-host first, then run devchat-host install. Nothing was applied.\n`)
    assert.equal(stubCalls().length, calls, 'no devchat-host step ran')
    assert.deepEqual(posts(), [])
  }
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted/u)
})

const handRelease = (hash, file) => execFileAsync(stub, ['migrate', 'release', '--plan', hash, '--file', file])
  .then(() => ({ code: 0, stderr: '' }), ({ code, stderr }) => ({ code, stderr }))

test('R2-1: a resumed apply posts and releases the records its receipt binds, never a set resolved again to fewer', async () => {
  const host = await hostOf('host-r2-1')
  const record = bundleRecord({ id: fid(13101), text: learning('r2-1 bound') })
  const hash = await freezeLate({ host, machineName: 'laptop-r2-1', records: [record] })
  resetProxy()
  failPostsOf(record.text)
  assert.equal((await apply(host, hash)).status, 1)
  const { rid } = migratedRid({ scope: 'shared', subject: record.subject, text: record.text })
  // Another machine's capture of the same learning lands without the plan's source: resolved again,
  // the late table skips the record as the same learning, and its source would map nowhere.
  await tailnetRecord({ text: record.text })
  resetProxy()
  const resumed = await apply(host, hash)
  assert.equal(resumed.status, 1, 'the bound record stands without its source: never applied')
  const lateReplan = "on the bundle's machine, retire the record in Field Guide or change its learning, run devchat migrate collect --late there, and run devchat migrate plan --late on the new bundle: the same bundle gives the same plan"
  assert.equal(resumed.stderr, `devchat: line 1: ${rid} stands on the board without this plan's sources, and this plan's receipt binds the record: ${lateReplan}. Nothing was applied, and this plan still holds the board: devchat-host migrate abandon --plan ${hash} lets go of it.\n`)
  assert.equal((await receiptOf(hash))[0].labels.done, undefined, 'no done receipt')
  assert.equal((await markerLabels()).migrating, hash, 'the claim stays held')
  // A records file other than the bound one cannot finish the plan either.
  const bound = await boundFile(host, hash)
  writeFileSync(bound, '')
  await execFileAsync(stub, ['migrate', 'abandon', '--plan', hash])
  const swapped = await apply(host, hash)
  assert.equal(swapped.status, 1)
  const digest = (await receiptOf(hash))[0].labels.records
  assert.equal(swapped.stderr, `devchat: the board's receipt for plan ${hash} binds records ${digest}, and migrate/plans/${hash}.records-${digest} holds another file: restore that file exactly to resume this plan, or ${lateReplan}. Nothing was applied.\n`)
  // The recovery: a new late bundle is a new plan, which finds the learning standing and skips it.
  const changed = await freezeLate({ host, machineName: 'laptop-r2-1-changed', records: [record] })
  assert.notEqual(changed, hash)
  resetProxy()
  assert.match(await ok(apply(host, changed)), /applied: 0 record\(s\) posted, 0 already on the board, 0 source\(s\) listed\nsame learning 1\n/u)
  assert.equal((await receiptOf(changed))[0].labels.done, '1')
  assert.equal((await markerLabels()).migrating, undefined)
})

test('R2-1b: a release whose records file is empty or cut, as a broken stdin brings, is refused while the plan bound a record', async () => {
  const host = await hostOf('host-r2-1b')
  const record = bundleRecord({ id: fid(13102), text: learning('r2-1b bound') })
  const hash = await freezeLate({ host, machineName: 'laptop-r2-1b', records: [record] })
  resetProxy()
  failPostsOf(record.text)
  assert.equal((await apply(host, hash)).status, 1)
  const empty = join(host.home, 'r2-1b-empty')
  writeFileSync(empty, '')
  const cut = await handRelease(hash, empty)
  assert.equal(cut.code, 1, 'an empty records file does not release a plan that bound one record')
  assert.match(cut.stderr, new RegExp(`plan ${hash}'s receipt binds records [0-9a-f]{64}, and this file is ${sha256('')}: release takes the records file apply wrote`, 'u'))
  assert.equal((await receiptOf(hash))[0].labels.done, undefined, 'no done receipt')
  assert.equal((await markerLabels()).migrating, hash, 'the claim stays held')
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted, 0 already on the board/u)
})

test('R2-3: a work machine\'s late collect takes no root\'s rid label on trust: a root whose label names a learning its text does not say holds nothing back', async () => {
  resetProxy()
  const node = machine({ name: 'work-forged', config: { mode: 'read', lanes: 'on' } })
  writeFileSync(node.terms, `${term}\n`)
  chmodSync(node.terms, 0o600)
  const store = join(root, 'store-work-forged')
  const base = shared(learning('forged base'))
  writeStore(store, [base])
  const hostIndex = join(root, 'work-forged-index.json')
  writeFileSync(hostIndex, JSON.stringify(bundleOf('host', [])))
  await ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex]))
  const target = shared(learning('forged target'))
  const { rid } = migratedRid({ scope: 'shared', subject: target.subject, text: target.text })
  // The tailnet login posts another learning under the target's rid label.
  const response = await fetch(`${proxy.url}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' },
    body: JSON.stringify({ channel: 'guide/global', text: learning('forged other'), labels: { rid, state: 'active', act: '1', subject: 'pr-review', origin: 'inferred', created: '2026-11-01' } }),
  })
  assert.ok(response.ok, `the tailnet post answered ${response.status}`)
  writeStore(store, [base, target])
  resetProxy()
  const result = await node.run(['migrate', 'collect', '--guide-root', store, '--late'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readJson(join(node.migrateDir, 'collected.json')).records.find(({ id }) => id === idOf(target)).disposition, 'held:work', 'a forged rid label is no evidence the learning stands')
})

test('R2-5: apply asks the selected devchat-host for its migrate steps before the claim, and refuses an older one: update devchat-host first', async () => {
  const host = await hostOf('host-r2-5')
  const record = bundleRecord({ id: fid(13501), text: learning('r2-5 old host') })
  const hash = await freeze({ host, bundles: [bundleOf('host-r2-5', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  // An older devchat-host knows no capabilities step, and takes every other step.
  const old = join(host.home, 'old-devchat-host')
  writeFileSync(old, `#!/bin/sh
if [ "$2" = capabilities ]; then echo 'error: migrate takes one action: claim, sources, release, or abandon' >&2; exit 1; fi
exec '${stub}' "$@"
`)
  chmodSync(old, 0o755)
  const calls = stubCalls().length
  resetProxy()
  const result = await host.run(['migrate', 'apply', '--plan', hash, '--host-bin', old])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, `devchat: ${old} does not take this plugin's migrate steps (it needs migrate 3, from devchat-host migrate capabilities): update devchat-host first, then run devchat-host install. Nothing was applied.\n`)
  // A devchat-host that answers migrate 2 binds records but publishes no receipt parts, which migrate local reads.
  const two = join(host.home, 'two-devchat-host')
  writeFileSync(two, `#!/bin/sh\nif [ "$2" = capabilities ]; then echo 'migrate 2'; exit 0; fi\nexec '${stub}' "$@"\n`)
  chmodSync(two, 0o755)
  const older = await host.run(['migrate', 'apply', '--plan', hash, '--host-bin', two])
  assert.equal(older.status, 1)
  assert.match(older.stderr, /two-devchat-host does not take this plugin's migrate steps \(it needs migrate 3/u)
  assert.equal(stubCalls().length, calls, 'no devchat-host step ran')
  assert.equal((await markerLabels()).migrating, undefined, 'the board is not claimed')
  assert.deepEqual(posts(), [])
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted/u)
})

test('R2-8: the counts right before and after the posts take one record per rid, the oldest valid root, as the board read does', async () => {
  const host = await hostOf('host-r2-8', { caps: { global: { active: 500, candidate: 500 }, project: { active: 2, candidate: 10 } } })
  const repo = 'example-owner/r2-dup'
  const standing = ownerRecord({ channel: `guide/gh/${repo}`, subject: 'release-notes', text: learning('r2-8 standing') })
  // A younger root under the same rid is the same record, not a second one.
  const response = await fetch(`${proxy.url}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' },
    body: JSON.stringify({ channel: `guide/gh/${repo}`, text: standing.text, labels: standing.labels }),
  })
  assert.ok(response.ok, `the tailnet post answered ${response.status}`)
  const record = bundleRecord({ id: fid(13801), scope: 'project', repo, subject: 'release-notes', text: learning('r2-8 new') })
  const hash = await freeze({ host, bundles: [bundleOf('host-r2-8', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted/u)
  assert.equal((await receiptOf(hash))[0].labels.done, '1')
})

// A devchat-host that pauses before `step` until told to go, then runs the stub.
const pausingHost = (host, name, step) => {
  const bin = join(host.home, name)
  writeFileSync(bin, `#!/bin/sh
if [ "$2" = '${step}' ]; then
  touch '${bin}.ready'
  while [ ! -e '${bin}.go' ]; do sleep 0.02; done
fi
exec '${stub}' "$@"
`)
  chmodSync(bin, 0o755)
  return {
    bin,
    ready: async () => {
      for (let n = 0; n < 500 && !existsSync(`${bin}.ready`); n += 1) await new Promise((resolve) => setTimeout(resolve, 20))
      assert.ok(existsSync(`${bin}.ready`), `${name} reached ${step}`)
    },
    go: () => writeFileSync(`${bin}.go`, ''),
  }
}

test('R3-1: two applies of one late plan each pass devchat-host their own records file, so neither binds nor releases the set the other resolved', async () => {
  const host = await hostOf('host-r3-1', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const repo = 'example-owner/r3-race'
  const record = bundleRecord({ id: fid(14101), scope: 'project', repo, subject: 'release-notes', text: learning('r3-1 planned') })
  const { rid } = migratedRid({ scope: 'project', repo, subject: record.subject, text: record.text })
  const hash = await freezeLate({ host, machineName: 'laptop-r3-1', records: [record] })
  // Sol's interleaving: A pauses before sources; the last slot fills, so B, from the same state
  // directory, resolves no record and pauses before its claim; the slot frees; A binds and its post
  // fails; B resumes.
  const a = pausingHost(host, 'r3-1-a', 'sources')
  const b = pausingHost(host, 'r3-1-b', 'claim')
  resetProxy()
  const first = host.run(['migrate', 'apply', '--plan', hash, '--host-bin', a.bin])
  let second
  try {
    await a.ready()
    const filler = ownerRecord({ channel: `guide/gh/${repo}`, subject: 'release-notes', text: learning('r3-1 filler') })
    second = host.run(['migrate', 'apply', '--plan', hash, '--host-bin', b.bin])
    await b.ready()
    await setLabels(filler.id, { set: { state: 'archived' } })
    failPostsOf(record.text)
    a.go()
    const failed = await first
    assert.equal(failed.status, 1, failed.stdout)
    assert.equal((await receiptOf(hash))[0].labels.records, sha256(`guide/gh/${repo} ${rid} active ${record.id}\n`), 'A bound the record it resolved, not the empty set B resolved')
    resetProxy()
    b.go()
    assert.match(await ok(second), /applied: 1 record\(s\) posted, 0 already on the board/u)
    assert.equal((await receiptOf(hash))[0].labels.done, '1')
    assert.equal((await roots(`guide/gh/${repo}`)).filter(({ labels }) => labels['mig.1'] === record.id).length, 1, 'the record stands once')
  } finally {
    a.go()
    b.go()
    await Promise.allSettled([first, second])
  }
})

test('R3-1b: when both applies resolve under the claim, the second sources is refused with nothing written, and a rerun resumes with the bound records', async () => {
  const host = await hostOf('host-r3-1b', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const repo = 'example-owner/r3-race-b'
  const record = bundleRecord({ id: fid(14102), scope: 'project', repo, subject: 'release-notes', text: learning('r3-1b planned') })
  const { rid } = migratedRid({ scope: 'project', repo, subject: record.subject, text: record.text })
  const hash = await freezeLate({ host, machineName: 'laptop-r3-1b', records: [record] })
  // Both pause before sources: A resolved the record, B, with the slot full, none.
  const a = pausingHost(host, 'r3-1b-a', 'sources')
  const b = pausingHost(host, 'r3-1b-b', 'sources')
  resetProxy()
  const first = host.run(['migrate', 'apply', '--plan', hash, '--host-bin', a.bin])
  let second
  try {
    await a.ready()
    const filler = ownerRecord({ channel: `guide/gh/${repo}`, subject: 'release-notes', text: learning('r3-1b filler') })
    second = host.run(['migrate', 'apply', '--plan', hash, '--host-bin', b.bin])
    await b.ready()
    await setLabels(filler.id, { set: { state: 'archived' } })
    failPostsOf(record.text)
    a.go()
    assert.equal((await first).status, 1)
    const bound = sha256(`guide/gh/${repo} ${rid} active ${record.id}\n`)
    assert.equal((await receiptOf(hash))[0].labels.records, bound)
    const listedBefore = await sourceList()
    b.go()
    const refused = await second
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, new RegExp(`plan ${hash}'s records changed: its receipt binds records ${bound}, this file ${sha256('')}\\. Nothing was written: run devchat migrate apply again, which resumes with the records file the receipt binds`, 'u'))
    assert.doesNotMatch(refused.stderr, /plan its sources again/u)
    assert.equal((await receiptOf(hash))[0].labels.records, bound, 'the receipt is unchanged')
    assert.deepEqual(await sourceList(), listedBefore, 'nothing was listed')
    resetProxy()
    assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted, 0 already on the board/u)
    assert.equal((await receiptOf(hash))[0].labels.done, '1')
    assert.equal((await roots(`guide/gh/${repo}`)).filter(({ labels }) => labels['mig.1'] === record.id).length, 1, 'the record stands once')
  } finally {
    a.go()
    b.go()
    await Promise.allSettled([first, second])
  }
})

test('R3-2: a sources step whose stdin is cut short writes nothing, and the rerun lists the plan\'s sources', async () => {
  const host = await hostOf('host-r3-2')
  const record = bundleRecord({ id: fid(14201), text: learning('r3-2 withdrawn'), state: 'withdrawn' })
  const hash = await freezeLate({ host, machineName: 'laptop-r3-2', records: [record] })
  writeFileSync(join(stubDir, 'cut-sources'), '')
  resetProxy()
  const cut = await apply(host, hash)
  assert.equal(cut.status, 1, 'a cut stdin never certifies the list')
  assert.match(cut.stderr, /the stdin is not the JSON devchat-host passed \(a stdin cut short\): nothing was written/u)
  assert.match(cut.stderr, new RegExp(`devchat-host migrate sources exited 1\\. This plan may still hold the board: run apply again to resume, or let go of it with devchat-host migrate abandon --plan ${hash}\\.`, 'u'))
  assert.deepEqual(await receiptOf(hash), [], 'no receipt')
  assert.ok(!(await sourceList()).includes(record.id), 'nothing listed')
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 0 record\(s\) posted, 0 already on the board, 1 source\(s\) listed/u)
  assert.ok((await sourceList()).includes(record.id), 'the withdrawn source is listed')
  assert.equal((await receiptOf(hash))[0].labels.digest, sourceListDigest([record.id]))
})

test('R3-3: a work machine\'s late collect finds a learning a preview edit put on the board, by its text, not its rid label', async () => {
  const host = await hostOf('host-r3-3')
  const node = machine({ name: 'work-r3-3', config: { mode: 'read', lanes: 'on' } })
  writeFileSync(node.terms, `${term}\n`)
  chmodSync(node.terms, 0o600)
  const store = join(root, 'store-work-r3-3')
  const base = shared(learning('r3-3 base'))
  const hostIndex = join(root, 'work-r3-3-index.json')
  writeFileSync(hostIndex, JSON.stringify(bundleOf('host', [])))
  writeStore(store, [base])
  await ok(node.run(['migrate', 'collect', '--guide-root', store, '--index', hostIndex]))
  const source = bundleRecord({ id: fid(14301), text: learning('r3-3 original') })
  const planned = learning('r3-3 planned before the preview edit')
  const edited = shared(learning('r3-3 as the preview edit wrote it'))
  const hash = await freeze({ host, bundles: [bundleOf('host-r3-3', [source])], outputs: [{ action: 'rewrite', sources: [source.id], text: planned, edit: edited.text }] })
  await ok(apply(host, hash))
  const { rid } = migratedRid({ scope: 'shared', subject: source.subject, text: planned })
  const [onBoard] = await roots('guide/global', `rid=${rid}`)
  assert.equal(onBoard.text, edited.text, 'the edit keeps the planned rid and changes the text')
  writeStore(store, [base, edited])
  resetProxy()
  const result = await node.run(['migrate', 'collect', '--guide-root', store, '--late'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readJson(join(node.migrateDir, 'collected.json')).records.find(({ id }) => id === idOf(edited)).disposition, 'bundled', 'the board holds this learning')
})

test('R3-4: a late plan resumed while its channel is over its cap posts its bound record only once there is room', async () => {
  const host = await hostOf('host-r3-4', { caps: { global: { active: 500, candidate: 500 }, project: { active: 1, candidate: 10 } } })
  const repo = 'example-owner/r3-cap'
  const record = bundleRecord({ id: fid(14401), scope: 'project', repo, subject: 'release-notes', text: learning('r3-4 planned') })
  const { rid } = migratedRid({ scope: 'project', repo, subject: record.subject, text: record.text })
  const hash = await freezeLate({ host, machineName: 'laptop-r3-4', records: [record] })
  resetProxy()
  failPostsOf(record.text)
  assert.equal((await apply(host, hash)).status, 1, 'the post fails after sources')
  // On the retry, a client's record fills the slot after sources: resolved again, the late table
  // would keep the record on its machine (at its cap), but the bound record is counted at its post.
  const fillerText = learning('r3-4 filler')
  const { rid: fillerRid } = migratedRid({ scope: 'project', repo, subject: 'release-notes', text: fillerText })
  afterStep('sources', `await fetch('${proxy.url}/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-board-profile': 'laptop-claude' }, body: JSON.stringify({ channel: 'guide/gh/${repo}', id: '${fillerRid}', text: '${fillerText}', labels: { rid: '${fillerRid}', state: 'active', act: '1', subject: 'release-notes', origin: 'inferred', created: '2026-11-01' } }) })`)
  resetProxy()
  const atPost = await apply(host, hash)
  assert.equal(atPost.status, 1)
  assert.equal(atPost.stderr, `devchat: guide/gh/${repo} holds 1 active record(s), at its cap of 1, before line 1 (${rid}) is posted: retire records there, then run apply again to resume, or let go of the board with devchat-host migrate abandon --plan ${hash}. This plan holds the board.\n`)
  // With the slot still full, the next retry refuses before its claim, and keeps the bound record.
  resetProxy()
  const full = await apply(host, hash)
  assert.equal(full.status, 1)
  assert.match(full.stderr, new RegExp(`^devchat: guide/gh/${repo} would hold 2 active record\\(s\\), over its cap of 1: .*Nothing was applied, and this plan still holds the board: devchat-host migrate abandon --plan ${hash} lets go of it\\.\\n$`, 'u'))
  assert.equal((await receiptOf(hash))[0].labels.done, undefined)
  assert.equal((await markerLabels()).migrating, hash, 'the claim stays held')
  const [filler] = await roots(`guide/gh/${repo}`, `rid=${fillerRid}`)
  await setLabels(filler.id, { set: { state: 'archived' } })
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted, 0 already on the board/u)
  assert.equal((await receiptOf(hash))[0].labels.done, '1')
  assert.equal((await roots(`guide/gh/${repo}`)).filter(({ labels }) => labels['mig.1'] === record.id).length, 1, 'the record stands once')
})

test('R3-6: apply reads a bound records file line by line as devchat-host does, a missing final newline included', async () => {
  const host = await hostOf('host-r3-6')
  const record = bundleRecord({ id: fid(14601), text: learning('r3-6 no final newline') })
  const hash = await freeze({ host, bundles: [bundleOf('host-r3-6', [record])], outputs: [{ action: 'keep', sources: [record.id] }] })
  const [planned] = frozenOf(host, hash).records
  // A person binds the plan's records by hand, in a file without its final newline.
  const text = `${planned.channel} ${planned.rid} ${planned.labels.state} ${record.id}`
  const file = join(host.migrateDir, 'plans', `${hash}.records-${sha256(text)}`)
  writeFileSync(file, text)
  const ids = join(host.home, 'r3-6-ids')
  writeFileSync(ids, '')
  await execFileAsync(stub, ['migrate', 'claim', '--plan', hash])
  await execFileAsync(stub, ['migrate', 'sources', '--plan', hash, '--file', ids, '--records', file])
  assert.equal((await receiptOf(hash))[0].labels.records, sha256(text))
  resetProxy()
  assert.match(await ok(apply(host, hash)), /applied: 1 record\(s\) posted, 0 already on the board/u)
  assert.equal((await receiptOf(hash))[0].labels.done, '1')
})

// migrate local (R3.4c, PLUGIN-MOVE §6). Each run gets a PATH of its own: the fake `claude` and
// `codex` it names (each prints its JSON for `plugin list --json`, and exits with $FAKE_EXIT), the
// devchat-host stub, and the two tools the launcher and the client need. The real harness
// commands are never on it.
const toolsDir = join(root, 'tools')
mkdirSync(toolsDir)
for (const tool of ['git', 'dirname']) symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(toolsDir, tool))
let harnessDirs = 0
const harnessPath = (answers) => {
  harnessDirs += 1
  const dir = join(root, `harness-${harnessDirs}`)
  mkdirSync(dir)
  for (const [command, answer] of Object.entries(answers)) {
    writeFileSync(join(dir, `${command}.out`), typeof answer === 'string' ? answer : JSON.stringify(answer))
    writeFileSync(join(dir, command), `#!/bin/sh\n[ "$*" = 'plugin list --json' ] || exit 64\n/bin/cat '${join(dir, `${command}.out`)}'\nexit \${FAKE_EXIT:-0}\n`)
    chmodSync(join(dir, command), 0o755)
  }
  return `${dir}:${stubBin}:${toolsDir}`
}
// What each harness lists, in its own shape (`claude plugin list --json`, `codex plugin list --json`).
const claudeList = (enabled) => [
  { id: 'devchat@devchat', scope: 'user', enabled: true, projectEnabled: false },
  ...(enabled === undefined ? [] : [{ id: 'field-guide@filip-stack', scope: 'user', enabled, projectEnabled: false }]),
]
const codexList = (enabled) => ({ installed: [{ pluginId: 'field-guide@filip-stack', name: 'field-guide', installed: true, enabled }] })
const fieldGuideOff = { claude: claudeList(false), codex: codexList(false) }
const migrateLocal = (who, { guideRoot, harness = fieldGuideOff, extraEnv = {} } = {}) => who.run(['migrate', 'local', ...(guideRoot ? ['--guide-root', guideRoot] : [])], { extraEnv: { PATH: harnessPath(harness), ...extraEnv } })
const stateFile = (who, name) => join(who.home, 'state', 'devchat', name)
const flagOf = (who) => (existsSync(stateFile(who, 'switch.json')) ? readJson(stateFile(who, 'switch.json')) : null)

// A host whose Field Guide store holds `records`, collected, planned with a keep of each active or
// candidate record and a retire of each other one, and applied.
const migratedHost = async ({ name, records, config = {} }) => {
  const host = await hostOf(name, config)
  const store = writeStore(join(host.home, 'fg'), records)
  await ok(host.run(['migrate', 'collect', '--guide-root', store]))
  const text = readFileSync(join(host.migrateDir, `bundle-${name}.json`), 'utf8')
  const outputs = JSON.parse(text).records.map(({ id, state }) => ({ action: ['active', 'candidate'].includes(state) ? 'keep' : 'retire', sources: [id] }))
  // The bundle is copied to the host as it is, byte for byte.
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  writeFileSync(join(host.migrateDir, 'bundles', `${name}.json`), text)
  await ok(host.run(['migrate', 'plan', '--items', '--machines', name]))
  writeFileSync(join(host.home, 'plan.json'), JSON.stringify({ schema: 1, outputs }))
  const hash = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--from', join(host.home, 'plan.json')])))[1]
  resetProxy()
  await ok(apply(host, hash))
  return { host, store, hash }
}

test('M3 rule 1: migrate local refuses while a field-guide plugin is on in Claude Code or Codex, prints the commands that turn it off, and writes the flag once both are off', async () => {
  const kept = shared(learning('rule one kept'))
  const offList = tools('Other-Owner/Thing', learning('rule one off the allowlist'))
  const noGithub = { scope: 'project', identity: 'common-dir:/srv/example', subject: 'release-notes', text: learning('rule one no github') }
  const { host, store, hash } = await migratedHost({ name: 'host-l1', records: [kept, offList, noGithub] })

  const claudeOn = await migrateLocal(host, { guideRoot: store, harness: { claude: claudeList(true), codex: codexList(false) } })
  assert.equal(claudeOn.status, 1)
  assert.match(claudeOn.stderr, /^devchat: Field Guide is still on here, and with it on both hooks would inject guidance\. Turn it off, then run devchat migrate local again, then restart open sessions\. Nothing was written\.\n {2}claude plugin disable field-guide@filip-stack --scope user\n$/u)
  const codexOn = await migrateLocal(host, { guideRoot: store, harness: { claude: claudeList(false), codex: codexList(true) } })
  assert.equal(codexOn.status, 1)
  assert.match(codexOn.stderr, /^ {2}in \$\{CODEX_HOME:-~\/\.codex\}\/config\.toml, under \[plugins\."field-guide@filip-stack"\], set enabled = false$/mu, 'Codex has no disable command: the line is its config edit')
  // A harness command that cannot answer refuses too: the check never passes on a guess.
  const noJson = await migrateLocal(host, { guideRoot: store, harness: { claude: 'not json', codex: codexList(false) } })
  assert.match(noJson.stderr, /claude plugin list --json printed no JSON, so migrate local cannot tell whether Field Guide is still on in Claude Code/u)
  const failing = await migrateLocal(host, { guideRoot: store, extraEnv: { FAKE_EXIT: '2' } })
  assert.match(failing.stderr, /claude plugin list --json exited 2/u)
  const shape = await migrateLocal(host, { guideRoot: store, harness: { claude: { plugins: [] } } })
  assert.match(shape.stderr, /claude plugin list --json printed JSON of another shape/u)
  // An entry without a boolean enabled is another shape too: the check never takes it as off.
  const loose = await migrateLocal(host, { guideRoot: store, harness: { claude: [{ id: 'field-guide@filip-stack', scope: 'user' }], codex: codexList(false) } })
  assert.match(loose.stderr, /claude plugin list --json printed JSON of another shape/u)
  // Off at its user scope, on in this project's settings: the line names the project scope.
  const project = await migrateLocal(host, { guideRoot: store, harness: { claude: [{ id: 'field-guide@filip-stack', scope: 'user', enabled: false, projectEnabled: true }], codex: codexList(false) } })
  assert.match(project.stderr, /^ {2}claude plugin disable field-guide@filip-stack --scope project {3}\(this project's settings turn it on, whatever its user scope says\)$/mu)
  assert.doesNotMatch(project.stderr, /--scope user/u)
  for (const result of [loose, project]) assert.equal(result.status, 1)
  for (const result of [noJson, failing, shape]) assert.equal(result.status, 1)
  assert.equal(flagOf(host), null, 'no refusal writes the flag')
  assert.equal(existsSync(stateFile(host, 'switch-store.json')), false)
  assert.equal(existsSync(join(host.home, 'state', 'devchat', 'local', 'guide')), false, 'no refusal moves a record')

  resetProxy()
  const output = await ok(migrateLocal(host, { guideRoot: store }))
  assert.deepEqual(proxy.requests.filter(({ method }) => method !== 'GET'), [], 'migrate local reads the board with GETs only, and its sync had no outbox entry to send')
  assert.match(output, /^moved 1 record\(s\) to local\/guide\/, 0 already there$/mu)
  assert.match(output, new RegExp(`^${idOf(noGithub)} stays in Field Guide's files on this machine: not-github$`, 'mu'))
  assert.match(output, new RegExp(`^switched: guidance on this machine now lives in devchat \\(plan ${hash}\\)$`, 'mu'))
  assert.match(output, /^Restart sessions that were open before this command/mu)
  assert.doesNotMatch(output, /skipped/u)
  const flag = flagOf(host)
  assert.deepEqual(Object.keys(flag), ['schema', 'guidance', 'at', 'plan'])
  assert.deepEqual([flag.schema, flag.guidance, flag.plan], [1, 'devchat', hash])
  const switchStore = readJson(stateFile(host, 'switch-store.json'))
  assert.deepEqual(switchStore.records.map(({ id }) => id).sort(), [kept, offList, noGithub].map(idOf).sort())
  // The off-allowlist record moved to local/guide/ with its source, under the rid a local capture gets.
  const [movedFile] = readdirSync(join(host.home, 'state', 'devchat', 'local', 'guide'))
  const moved = readJson(join(host.home, 'state', 'devchat', 'local', 'guide', movedFile))
  assert.deepEqual([moved.repo, moved.text, moved.labels['mig.1'], moved.labels.state, moved.observations], ['other-owner/thing', offList.text, idOf(offList), 'active', []])
  // The snapshot holds guidance once the flag is there, the kept record included.
  const snapshot = readJson(stateFile(host, 'snapshot.json'))
  assert.ok(snapshot.guidance.some(({ text }) => text === kept.text), 'the snapshot holds the migrated record')

  // A rerun leaves the flag and the local file as they are.
  const rerun = await ok(migrateLocal(host, { guideRoot: store }))
  assert.match(rerun, /^moved 0 record\(s\) to local\/guide\/, 1 already there$/mu)
  assert.match(rerun, /^already switched: the flag stays as it is$/mu)
  assert.deepEqual(flagOf(host), flag)
})

test('M3 rule 1: with neither harness command on PATH, or no field-guide plugin listed, migrate local proceeds and names each check it skipped', async () => {
  const { host, store } = await migratedHost({ name: 'host-l2', records: [shared(learning('rule one none'))] })
  const output = await ok(migrateLocal(host, { guideRoot: store, harness: {} }))
  assert.match(output, /^skipped the Claude Code check: claude is not on PATH\nskipped the Codex check: codex is not on PATH$/mu)
  assert.equal(flagOf(host).guidance, 'devchat')

  const { host: other, store: otherStore } = await migratedHost({ name: 'host-l2b', records: [shared(learning('rule one absent'))] })
  const absent = await ok(migrateLocal(other, { guideRoot: otherStore, harness: { claude: claudeList(undefined) } }))
  assert.match(absent, /^skipped the Codex check: codex is not on PATH$/mu)
  assert.doesNotMatch(absent, /Claude Code check/u)
  assert.equal(flagOf(other).guidance, 'devchat')
})

test('M3 rule 4: a capture in the Field Guide store after the switch fails devchat doctor, naming the count and collect --late; so do an unreadable store, a switch-store.json that is missing or not its own, and a link', async () => {
  const kept = shared(learning('rule four kept'))
  const { host, store } = await migratedHost({ name: 'host-l4', records: [kept] })
  await ok(migrateLocal(host, { guideRoot: store }))
  const doctorLine = async () => (await host.run(['doctor'], { extraEnv: { PATH: `${stubBin}:${toolsDir}` } })).stdout.split('\n').find((line) => line.includes('Field Guide store'))
  assert.equal(await doctorLine(), 'ok   Field Guide store: unchanged since the switch')
  // A session that was open before the switch still runs Field Guide's hook, and captures there.
  writeStore(store, [kept, shared(learning('rule four late capture'))])
  const result = await host.run(['doctor'], { extraEnv: { PATH: `${stubBin}:${toolsDir}` } })
  assert.equal(result.status, 1)
  assert.equal(await doctorLine(), 'FAIL Field Guide store changed since the switch: 1 record. Run devchat migrate collect --late here, devchat migrate plan --late and apply on the host, then devchat migrate local here.')
  // A retire there counts too.
  writeStore(store, [{ ...kept, status: 'withdrawn' }, shared(learning('rule four second capture'))])
  assert.match(await doctorLine(), /^FAIL Field Guide store changed since the switch: 2 records\./u)
  // A store that cannot be read is a failed check, not a crash.
  chmodSync(store, 0o000)
  try {
    assert.equal(await doctorLine(), 'FAIL Field Guide store: memory.md is not readable (EACCES), and this command reads only a regular file')
  } finally {
    chmodSync(store, 0o755)
  }
  // A switch-store.json whose digest is not its records' is not the file migrate local wrote.
  const saved = readJson(stateFile(host, 'switch-store.json'))
  writeFileSync(stateFile(host, 'switch-store.json'), JSON.stringify({ ...saved, digest: 'f'.repeat(64) }))
  assert.equal(await doctorLine(), 'FAIL Field Guide store: switch-store.json is not the file migrate local writes')
  // With the flag but no switch-store.json, nothing tells a capture since the switch: that fails too.
  rmSync(stateFile(host, 'switch-store.json'))
  assert.equal(await doctorLine(), 'FAIL Field Guide store: switch.json is here but switch-store.json is not, so nothing tells a capture in Field Guide since the switch: run devchat migrate local again')
  // A switch-store.json that is a symbolic link is not read.
  symlinkSync(join(store, 'memory.md'), stateFile(host, 'switch-store.json'))
  assert.equal(await doctorLine(), 'FAIL Field Guide store: switch-store.json is a symbolic link')
})

test('M9, M6, rule 3: a capture and a retire after collect stop migrate local by ID with the way back to Field Guide; after a late apply that leaves one record at its cap it passes, keeps that record here, and prints the retire', async () => {
  const kept = shared(learning('m9 kept'))
  const retiring = shared(learning('m9 retiring'))
  const { host, store, hash } = await migratedHost({ name: 'host-l3', records: [kept, retiring] })
  const capture = shared(learning('m9 late capture'))
  writeStore(store, [kept, { ...retiring, status: 'withdrawn' }, capture])

  const refused = await migrateLocal(host, { guideRoot: store })
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /^devchat: the Field Guide store changed since devchat migrate collect: run devchat migrate collect --late/u)
  assert.match(refused.stderr, new RegExp(`^ {2}new ${idOf(capture)}$`, 'mu'))
  assert.match(refused.stderr, new RegExp(`^ {2}changed ${idOf(retiring)}$`, 'mu'))
  assert.match(refused.stderr, /^ {2}claude plugin enable field-guide@filip-stack --scope user$/mu, 'rule 3: the way back to Field Guide meanwhile')
  assert.match(refused.stderr, /^ {2}in \$\{CODEX_HOME:-~\/\.codex\}\/config\.toml, under \[plugins\."field-guide@filip-stack"\], set enabled = true$/mu)
  assert.doesNotMatch(refused.stderr, /Check the m9/u, 'no record text is printed')
  assert.equal(flagOf(host), null)

  // The late cycle. The late apply finds guide/global at its cap of 1, so the capture stays here.
  await ok(host.run(['migrate', 'collect', '--late', '--guide-root', store]))
  const lateBundle = join(host.migrateDir, 'bundle-host-l3-late.json')
  const late = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--late', lateBundle])))[1]
  assert.equal(late, lateHash(readFileSync(lateBundle, 'utf8')))
  const configPath = join(host.home, 'config', 'devchat', 'config.json')
  writeFileSync(configPath, JSON.stringify({ ...readJson(configPath), caps: { global: { active: 1, candidate: 500 } } }))
  resetProxy()
  assert.match(await ok(apply(host, late)), new RegExp(`^${idOf(capture)} stays on its machine: at its cap$`, 'mu'))

  const output = await ok(migrateLocal(host, { guideRoot: store }))
  const { rid } = migratedRid({ scope: 'shared', subject: 'pr-review', text: retiring.text })
  assert.match(output, new RegExp(`^devchat guide retire ${rid}$`, 'mu'), 'the retire after collect replays on the board record')
  assert.match(output, /^moved 1 record\(s\) to local\/guide\/, 0 already there$/mu)
  const movedDir = join(host.home, 'state', 'devchat', 'local', 'guide')
  assert.deepEqual(readdirSync(movedDir).map((name) => readJson(join(movedDir, name)).labels['mig.1']), [idOf(capture)])
  assert.equal(flagOf(host).plan, hash, "on the host the flag names the plan that holds this machine's bundle")
})

// A second board for the receipt refusals, which need a board no other test's plan finished on.
// It answers through its own proxy; its machines are in mode read, so sync sends nothing.
const otherBoard = async (name) => {
  mkdirSync(join(root, name))
  const other = await startBoardServer({ directory: join(root, name) })
  const otherProxy = await startTailnetProxy(other.url)
  const otherMarker = postAsHost({ on: other, channel: 'sys', id: 'board', text: 'devchat board marker', labels: { epoch: '1' } })
  return { other, otherProxy, otherMarker, stop: async () => { otherProxy.close(); await other.stop() } }
}
const receiptOn = ({ on, plan, labels }) => postAsHost({ on, channel: 'sys', id: `migration-receipt:${plan}`, text: 'devchat migration receipt', labels: { kind: 'migration-receipt', plan, ...labels } })
// A plan as devchat-host writes it on board `on`, as the service account: claim, then sources with
// its list and records file, then release, or abandon (`finish: false`).
const hostPlanOn = ({ on, plan, list, records = '', finish = true }) => hostRun({ on, script: `
  const { abandonMigration, claimMigration, postSources, releaseMigration } = await import(${JSON.stringify(join(repoRoot, 'src/host/migrate.ts'))})
  const handle = board()
  const log = () => {}
  await claimMigration(handle, ${JSON.stringify(plan)}, log)
  await postSources(handle, ${JSON.stringify(plan)}, ${JSON.stringify(list)}, ${JSON.stringify(records)}, log)
  if (${finish}) await releaseMigration(handle, ${JSON.stringify(plan)}, ${JSON.stringify(records)}, log)
  else await abandonMigration(handle, ${JSON.stringify(plan)}, log)
  process.stdout.write('{}')` })


test('M10a, M13: migrate local refuses with no receipt, a reply that carries one, a receipt without listed or done, migrating set, a complete receipt without its parts, a bundle no finished plan took, another digest, or no board, and writes no flag; a fresh machine switches at once', async () => {
  const { other, otherProxy, otherMarker, stop } = await otherBoard('receipt-board')
  try {
    const laptop = machine({ name: 'laptop', config: { mode: 'read', boardUrl: otherProxy.url } })
    const record = shared(learning('m13 kept'))
    const store = writeStore(join(laptop.home, 'fg'), [record])
    await ok(laptop.run(['migrate', 'collect', '--guide-root', store]))
    const refusal = async (pattern) => {
      const result = await migrateLocal(laptop, { guideRoot: store })
      assert.equal(result.status, 1, result.stdout)
      assert.match(result.stderr, pattern)
      assert.equal(flagOf(laptop), null)
    }
    await refusal(/the board holds no migration receipt: run devchat migrate apply on the host first\. Nothing was written\./u)
    const plan = 'a'.repeat(64)
    // Only a root in sys is a receipt: a reply with the same labels is not.
    const root = postAsHost({ on: other, channel: 'sys', id: 'some-root', text: 'a root', labels: { kind: 'note' } })
    hostRun({ on: other, script: `await board().reply(${JSON.stringify(root.id)}, ${JSON.stringify({ text: 'reply', labels: { kind: 'migration-receipt', plan, listed: '1', done: '1', digest: 'b'.repeat(64) } })})
      process.stdout.write('{}')` })
    await refusal(/the board holds no migration receipt/u)
    const receipt = receiptOn({ on: other, plan, labels: { listed: '1', digest: 'b'.repeat(64) } })
    await refusal(new RegExp(`no migration plan has finished on the board: the receipt of plan ${plan} has no done\\.`, 'u'))
    await ownerRequest({ on: other, path: `/messages/${receipt.id}/labels`, method: 'POST', body: { set: { done: '1' }, unset: ['listed'] } })
    await refusal(/the receipt of plan a{64} has no listed\./u)
    await ownerRequest({ on: other, path: `/messages/${receipt.id}/labels`, method: 'POST', body: { set: { listed: '1' } } })
    await ownerRequest({ on: other, path: `/messages/${otherMarker.id}/labels`, method: 'POST', body: { set: { migrating: plan } } })
    await refusal(new RegExp(`plan ${plan} holds the board: let its apply finish on the host`, 'u'))
    await ownerRequest({ on: other, path: `/messages/${otherMarker.id}/labels`, method: 'POST', body: { unset: ['migrating'] } })
    // The receipt is complete now, but it has no parts: devchat-host publishes them (migrate 3).
    await refusal(new RegExp(`the board's receipt for plan ${plan} is complete, but its parts do not rebuild its digests: update devchat-host on the host`, 'u'))
    await ownerRequest({ on: other, path: `/messages/${receipt.id}/labels`, method: 'POST', body: { unset: ['done'] } })
    // A finished plan that names none of this machine's records did not take its bundle.
    const unrelated = 'c'.repeat(64)
    hostPlanOn({ on: other, plan: unrelated, list: [fid(9100)] })
    await refusal(new RegExp(`none of the 1 record\\(s\\) this machine bundled is in a finished plan[^\\n]*\\n {2}${idOf(record)}`, 'u'))

    // On the host, a complete receipt must carry the digest of its frozen plan's own source list.
    // A file whose hash is not its name, or whose list is not a list, is no frozen plan of this machine.
    const bundleSha = sha256(readFileSync(join(laptop.migrateDir, 'bundle-laptop.json')))
    mkdirSync(join(laptop.migrateDir, 'plans'), { recursive: true })
    const frozenPlan = { schema: 1, kind: 'plan', hash: unrelated, bundles: [{ machine: 'laptop', sha256: bundleSha }], outputs: [], records: [], list: [idOf(record)] }
    writeFileSync(join(laptop.migrateDir, 'plans', `${'b'.repeat(64)}.json`), JSON.stringify(frozenPlan))
    await refusal(/none of the 1 record\(s\) this machine bundled is in a finished plan/u)
    rmSync(join(laptop.migrateDir, 'plans', `${'b'.repeat(64)}.json`))
    writeFileSync(join(laptop.migrateDir, 'plans', `${unrelated}.json`), JSON.stringify({ ...frozenPlan, list: idOf(record) }))
    await refusal(/none of the 1 record\(s\) this machine bundled is in a finished plan/u)
    writeFileSync(join(laptop.migrateDir, 'plans', `${unrelated}.json`), JSON.stringify({ schema: 1, kind: 'plan', hash: unrelated, bundles: [{ machine: 'laptop', sha256: bundleSha }], outputs: [], records: [], list: [idOf(record)] }))
    await refusal(new RegExp(`the board's receipt for plan ${unrelated} carries another source list digest than this machine's frozen plan`, 'u'))
    rmSync(join(laptop.migrateDir, 'plans'), { recursive: true })

    // A plan whose parts run past one page of replies: the record is listed only on the second.
    const finished = 'e'.repeat(64)
    hostPlanOn({ on: other, plan: finished, list: [...Array.from({ length: 500 }, (_, n) => fid(9200 + n)), idOf(record)] })
    const output = await ok(migrateLocal(laptop, { guideRoot: store }))
    assert.match(output, new RegExp(`^switched: guidance on this machine now lives in devchat \\(plan ${finished}\\)$`, 'mu'))
    assert.match(output, /^moved 0 record\(s\) to local\/guide\/, 0 already there$/mu)
    assert.ok(otherProxy.requests.every(({ method }) => method === 'GET'))

    // No board to read: the flag is not written.
    const unreachable = machine({ name: 'laptop-off', config: { mode: 'read', boardUrl: 'http://127.0.0.1:9/api/board' } })
    const offStore = writeStore(join(unreachable.home, 'fg'), [shared(learning('m10 unreachable'))])
    await ok(unreachable.run(['migrate', 'collect', '--guide-root', offStore]))
    const result = await migrateLocal(unreachable, { guideRoot: offStore })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /migrate local reads the board, and /u)
    assert.equal(flagOf(unreachable), null)
    const noManifest = machine({ name: 'laptop-new', config: { mode: 'read', boardUrl: otherProxy.url } })
    const fresh = await migrateLocal(noManifest, { guideRoot: writeStore(join(noManifest.home, 'fg'), [shared(learning('m10 not collected'))]) })
    assert.match(fresh.stderr, /this machine has not collected its Field Guide store: run devchat migrate collect first/u)
    assert.equal(flagOf(noManifest), null)

    // A fresh machine has no store: it switches at once, but not while Field Guide is on.
    const empty = machine({ name: 'laptop-fresh', config: { mode: 'off' } })
    const blocked = await migrateLocal(empty, { guideRoot: join(empty.home, 'no-store'), harness: { claude: claudeList(true) } })
    assert.equal(blocked.status, 1)
    assert.equal(flagOf(empty), null)
    assert.match(await ok(migrateLocal(empty, { guideRoot: join(empty.home, 'no-store') })), /^no Field Guide store: nothing to move\nswitched: guidance on this machine now lives in devchat$/mu)
    assert.deepEqual([flagOf(empty).guidance, flagOf(empty).plan], ['devchat', ''])
    assert.deepEqual(readJson(stateFile(empty, 'switch-store.json')).records, [])
  } finally {
    await stop()
  }
})

// A stand-in for `gh`, which export --rollback asks for the todos repo it names. It knows only those two reads.
const ghDir = join(root, 'gh-bin')
mkdirSync(ghDir)
writeFileSync(join(ghDir, 'gh'), `#!/bin/sh\ncase "$1 $2" in\n  'api user') echo example-login ;;\n  'repo view') echo PRIVATE ;;\n  *) exit 1 ;;\nesac\n`)
chmodSync(join(ghDir, 'gh'), 0o755)
const exportRollback = (who) => who.run(['admin', 'export', '--rollback'], { extraEnv: { PATH: `${ghDir}:${stubBin}:${toolsDir}` } })
const recordedDrill = readJson(join(pluginRoot, '..', 'test/plugin/field-guide/rollback.json')).drill
// A guidance line's input: the JSON a `create` passes as --input-json, or a `retire` pipes to stdin.
const fieldGuideCli = '\\$\\{FIELD_GUIDE_CLI:\\?set FIELD_GUIDE_CLI to the path of field-guide\\.mjs\\}'
const fieldGuideRoot = '\\$\\{FIELD_GUIDE_ROOT:\\+--guide-root "\\$FIELD_GUIDE_ROOT"\\}'
const createLine = new RegExp(`^create (g-[0-9a-f]{32}) (\\S+) node "${fieldGuideCli}" submit --repo-root \\. ${fieldGuideRoot} --input-json '([^']*)'$`, 'u')
const retireLine = new RegExp(`^retire (g-[0-9a-f]{32}) (\\S+) printf '%s' '([^']*)' \\| node "${fieldGuideCli}" transition --repo-root \\. ${fieldGuideRoot} --input /dev/stdin$`, 'u')

test('M12: the rollback list replays a local capture, a waiting capture, and a retire of every source of a kept and a merged record, as the recorded Field Guide drill ran them', async () => {
  // The recording was made from these cases, with Field Guide's own CLI.
  assert.deepEqual([recordedDrill.store, recordedDrill.submissions], [drillStore, drillSubmissions])
  const host = await hostOf('host-drill')
  const store = writeStore(join(host.home, 'fg'), drillStore.map(({ learning: text }) => ({ scope: 'shared', subject: 'testing', text, explicit: true })))
  const [kept, mergeA, mergeB] = drillStore.map(({ learning: text }) => idOf({ scope: 'shared', subject: 'testing', text }))
  assert.deepEqual([kept, mergeA, mergeB], recordedDrill.ids, "the store devchat reads holds Field Guide's own IDs")
  await ok(host.run(['migrate', 'collect', '--guide-root', store]))
  const text = readFileSync(join(host.migrateDir, 'bundle-host-drill.json'), 'utf8')
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  writeFileSync(join(host.migrateDir, 'bundles', 'host-drill.json'), text)
  await ok(host.run(['migrate', 'plan', '--items', '--machines', 'host-drill']))
  writeFileSync(join(host.home, 'plan.json'), JSON.stringify({ schema: 1, outputs: [
    { action: 'keep', sources: [kept] },
    { action: 'merge', sources: [mergeA, mergeB], subject: 'testing', text: 'Copy the old store, and keep it until the drill passes.' },
  ] }))
  const hash = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--from', join(host.home, 'plan.json')])))[1]
  resetProxy()
  await ok(apply(host, hash))
  await ok(migrateLocal(host, { guideRoot: store }))
  const [keptRid, mergedRid] = frozenOf(host, hash).records.map(({ rid }) => rid)

  // After the switch: retire both records on the board, capture in a repo off the allowlist (kept
  // here), and capture while the board refuses every post (left waiting in outbox/guide/).
  const tools = join(root, 'drill-tools')
  const thing = join(root, 'drill-thing')
  for (const [dir, origin] of [[tools, 'git@github.com:example-owner/tools.git'], [thing, `git@github.com:${drillRepo}.git`]]) {
    mkdirSync(dir)
    await git(['init', '-q', dir])
    await git(['-C', dir, 'remote', 'add', 'origin', origin])
  }
  await startSession({ host, cwd: tools })
  for (const rid of [keptRid, mergedRid]) await ok(host.run(['guide', 'retire', rid], { cwd: tools, extraEnv: session }))
  await ok(host.run(['sync']))
  const [localCapture, waitingCapture] = drillSubmissions.map(({ input }) => input.learning)
  await ok(host.run(['guide', 'capture', '--scope', 'project', '--explicit', '--subject', 'testing', '--text', localCapture], { cwd: thing, extraEnv: session }))
  proxy.fault = (req) => (req.method === 'POST' ? 503 : null)
  await ok(host.run(['guide', 'capture', '--subject', 'testing', '--text', waitingCapture], { cwd: tools, extraEnv: session }))
  resetProxy()
  assert.equal(readdirSync(join(host.home, 'state', 'devchat', 'outbox', 'guide')).filter((name) => name.includes('-capture-')).length, 1, 'the capture waits in outbox/guide/')

  const output = await ok(exportRollback(host))
  assert.match(output, /^# Guidance lines replay what devchat holds into Field Guide's store\./mu)
  // The board is shared with the other tests here, so only the drill's own records' lines count.
  const waitingRid = migratedRid({ scope: 'shared', subject: 'testing', text: waitingCapture }).rid
  const localRid = localRidOf({ repo: drillRepo, subject: 'testing', text: localCapture })
  const drillRids = new Set([keptRid, mergedRid, waitingRid, localRid])
  const lines = output.split('\n').filter((line) => /^(?:create|retire) g-/u.test(line) && drillRids.has(line.split(' ')[1]))
  const creates = lines.map((line) => createLine.exec(line)).filter(Boolean).map(([, rid, where, input]) => ({ rid, where, input: JSON.parse(input) }))
  const retires = lines.map((line) => retireLine.exec(line)).filter(Boolean).map(([, rid, where, input]) => ({ rid, where, input: JSON.parse(input) }))
  assert.equal(creates.length + retires.length, lines.length, 'every guidance line has one of the two recorded forms')
  // The waiting capture comes first: export lists outbox/guide/ before local/guide/.
  assert.deepEqual(creates.map(({ where, input }) => ({ where, input })), [drillSubmissions[1], drillSubmissions[0]], 'the two creates are the submissions Field Guide replayed')
  assert.deepEqual(creates.map(({ rid }) => rid), [waitingRid, localRid])
  assert.deepEqual(retires.map(({ rid, where, input }) => ({ rid, where, input })), [
    { rid: keptRid, where: 'shared', input: drillWithdrawal(kept) },
    { rid: mergedRid, where: 'shared', input: drillWithdrawal(mergeA) },
    { rid: mergedRid, where: 'shared', input: drillWithdrawal(mergeB) },
  ], 'one retire per source of each retired record')
  // What Field Guide's store held after it ran exactly these lines on a copy: every source
  // withdrawn, both captures there; the old store itself untouched.
  const after = new Map(recordedDrill.after.map((record) => [record.id, record]))
  assert.deepEqual([kept, mergeA, mergeB].map((id) => after.get(id).status), ['withdrawn', 'withdrawn', 'withdrawn'])
  assert.deepEqual(recordedDrill.after.filter(({ id }) => ![kept, mergeA, mergeB].includes(id)).map(({ scope, learning, status }) => [scope, learning, status]), [
    ['project', localCapture, 'active'], ['shared', waitingCapture, 'candidate'],
  ])
  assert.deepEqual(recordedDrill.untouched.map(({ status }) => status), ['active', 'active', 'active'])

  // admin.md's loops over this list: the todo loop runs no guidance line, and the guidance loop runs
  // each one from its checkout, here with a stand-in for Field Guide's CLI that logs each call.
  const listDir = join(root, 'drill-lists')
  mkdirSync(join(listDir, 'checkouts', 'other-owner'), { recursive: true })
  symlinkSync(thing, join(listDir, 'checkouts', drillRepo))
  // Every machine's list holds the board's lines: two lists with the same lines run each once.
  for (const name of ['host-drill', 'laptop']) writeFileSync(join(listDir, `rollback-${name}.txt`), `${[...output.split('\n').filter((line) => line.startsWith('#')), ...lines].join('\n')}\n`)
  const fakeCli = join(root, 'fake-field-guide.mjs')
  writeFileSync(fakeCli, `import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(join(root, 'fake-field-guide.log'))}, JSON.stringify({ args, cwd: process.cwd(), stdin: args.at(-1) === '/dev/stdin' ? readFileSync(0, 'utf8') : null }) + '\\n')
`)
  const doc = readFileSync(join(pluginRoot, 'skills/devchat/references/admin.md'), 'utf8')
  const [todoLoop, guideLoop] = [...doc.matchAll(/^ {2}```sh\n([\s\S]*?)^ {2}```$/gmu)].map(([, body]) => body.replace(/^ {2}/gmu, ''))
  const env = { PATH: `${dirname(process.execPath)}:${ghDir}:${toolsDir}:/usr/bin:/bin`, FIELD_GUIDE_CLI: fakeCli, SHARED: tools, CHECKOUTS: join(listDir, 'checkouts') }
  const todoRun = spawnSync('/bin/sh', ['-c', todoLoop], { cwd: listDir, env, encoding: 'utf8' })
  assert.equal(todoRun.status, 0, todoRun.stderr)
  assert.equal(existsSync(join(root, 'fake-field-guide.log')), false, 'the todo loop runs no guidance line')
  assert.match(guideLoop, /FIELD_GUIDE_CLI:\?/u)
  const guideRun = spawnSync('/bin/sh', ['-c', guideLoop], { cwd: listDir, env, encoding: 'utf8' })
  assert.equal(guideRun.status, 0, guideRun.stderr)
  const calls = readFileSync(join(root, 'fake-field-guide.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  // In list order, each once: the board's retires, the waiting capture, then the local one.
  assert.deepEqual(calls.map(({ args, cwd }) => [args[0], realpathSync(cwd)]), [
    ['transition', realpathSync(tools)], ['transition', realpathSync(tools)], ['transition', realpathSync(tools)], ['submit', realpathSync(tools)], ['submit', realpathSync(thing)],
  ])
  assert.deepEqual(calls.slice(0, 3).map(({ stdin }) => JSON.parse(stdin).targetId), [kept, mergeA, mergeB])
  assert.deepEqual(calls.slice(3).map(({ args }) => JSON.parse(args.at(-1))), [drillSubmissions[1].input, drillSubmissions[0].input])
  assert.ok(calls.every(({ args }) => args.includes('--repo-root') && !args.includes('--guide-root')), 'no --guide-root without FIELD_GUIDE_ROOT')
})

test('M12: with the work lanes on, the rollback list leaves out a local guidance record the lane refuses and counts it', async () => {
  const laptop = machine({ name: 'laptop-lanes', config: { mode: 'off', lanes: 'on' } })
  writeFileSync(laptop.terms, `${term}\n`, { mode: 0o600 })
  mkdirSync(join(laptop.home, 'state', 'devchat'), { recursive: true })
  writeFileSync(stateFile(laptop, 'switch.json'), JSON.stringify({ schema: 1, guidance: 'devchat', at: '2026-12-02T00:00:00Z', plan: '' }))
  const dir = join(laptop.home, 'state', 'devchat', 'local', 'guide')
  mkdirSync(dir, { recursive: true })
  for (const text of [`Ask ${term} before a deploy.`, 'Ask before a deploy.']) {
    const rid = localRidOf({ repo: null, subject: 'testing', text })
    writeFileSync(join(dir, `${rid}.json`), JSON.stringify({ schema: 1, rid, repo: null, text, labels: recordLabels({ rid, subject: 'testing', state: 'active', origin: 'explicit', created: '2026-12-02' }), observations: [] }))
  }
  const output = await ok(exportRollback(laptop))
  assert.ok(!output.includes(term), 'no line names the term')
  assert.match(output, /^# 1 guidance record\(s\) left out: work lanes are on here/mu)
  assert.match(output, /^# Board guidance is left out: this list may be incomplete\.$/mu)
  assert.equal(output.split('\n').filter((line) => line.startsWith('create g-')).length, 1)
  // A waiting write that cannot be read is counted, not dropped without a word (filip-stack#306).
  mkdirSync(join(laptop.home, 'state', 'devchat', 'outbox', 'guide'), { recursive: true })
  writeFileSync(join(laptop.home, 'state', 'devchat', 'outbox', 'guide', 'g000000000001-capture-broken.json'), '{ not json')
  assert.match(await ok(exportRollback(laptop)), /^# 1 waiting guidance write\(s\) in outbox\/guide\/ left out: unreadable, or not a guidance write\. Fix or remove each such file, then export again\.$/mu)
})

test('M3 round 1, Should 5: export reads the waiting guidance writes before its board pull, and replays a waiting retire only for this board at the epoch it read', async () => {
  const kept = shared(learning('export kept'))
  const { host, store, hash } = await migratedHost({ name: 'r1-export', records: [kept] })
  await ok(migrateLocal(host, { guideRoot: store }))
  const [{ rid: keptRid }] = frozenOf(host, hash).records
  // A project channel the pull reads after guide/global.
  ownerRecord({ channel: 'guide/gh/example-owner/r1-export', subject: 'release-notes', text: learning('export project') })
  const checkout = join(root, 'r1-export-tools')
  mkdirSync(checkout)
  await git(['init', '-q', checkout])
  await git(['-C', checkout, 'remote', 'add', 'origin', 'git@github.com:example-owner/tools.git'])
  await startSession({ host, cwd: checkout })
  // A capture waits in outbox/guide/.
  proxy.fault = (req) => (req.method === 'POST' ? 503 : null)
  const captured = learning('export waiting capture')
  await ok(host.run(['guide', 'capture', '--subject', 'testing', '--text', captured], { cwd: checkout, extraEnv: session }))
  resetProxy()
  // The export's pull reads guide/global, then the project channel. While it waits on that read, a
  // sync sends the capture to guide/global: the pull no longer sees it there, and the outbox no longer holds it.
  let held = false
  proxy.fault = (req) => {
    if (held || !req.url.includes('channel=guide%2Fgh%2F')) return null
    held = true
    return { until: ok(host.run(['sync'])) }
  }
  const output = await ok(exportRollback(host))
  assert.ok(held, 'the export read a project channel after guide/global')
  assert.equal(output.split('\n').filter((line) => line.startsWith('create ') && line.includes(captured)).length, 1, 'the capture the sync sent mid-export is still listed')
  // A retire of the kept record waits, queued at another epoch: it never lands on this board.
  resetProxy()
  proxy.fault = (req) => (req.method === 'POST' ? 503 : null)
  await ok(host.run(['guide', 'retire', keptRid], { cwd: checkout, extraEnv: session }))
  resetProxy()
  const outbox = join(host.home, 'state', 'devchat', 'outbox', 'guide')
  const [retire] = readdirSync(outbox).filter((name) => readJson(join(outbox, name)).op === 'label')
  writeFileSync(join(outbox, retire), JSON.stringify({ ...readJson(join(outbox, retire)), epoch: '0' }))
  assert.doesNotMatch(await ok(exportRollback(host)), new RegExp(`^retire ${keptRid} `, 'mu'), 'a retire queued at another epoch is not replayed')
  rmSync(join(outbox, retire))
})

test('M3 round 1, Should 4: admin.md\'s loops split lines by their command, skip comments and empty lines, run each retire once per Field Guide ID, and make Field Guide\'s paths absolute before they change directory', async () => {
  const laptop = machine({ name: 'laptop-loops', config: { mode: 'off' } })
  mkdirSync(join(laptop.home, 'state', 'devchat'), { recursive: true })
  writeFileSync(stateFile(laptop, 'switch.json'), JSON.stringify({ schema: 1, guidance: 'devchat', at: '2026-12-02T00:00:00Z', plan: '' }))
  const dir = join(laptop.home, 'state', 'devchat', 'local', 'guide')
  mkdirSync(dir, { recursive: true })
  const source = fid(15001)
  const local = ({ text, state, mig }) => {
    const rid = localRidOf({ repo: null, subject: 'testing', text })
    const labels = { ...recordLabels({ rid, subject: 'testing', state, origin: 'explicit', created: '2026-12-02' }), ...(state === 'active' ? {} : { act: '2' }), ...(mig ? { 'mig.1': mig } : {}) }
    writeFileSync(join(dir, `${rid}.json`), JSON.stringify({ schema: 1, rid, repo: null, text, labels, observations: [] }))
  }
  // Two retired copies of one Field Guide source under two rids, and a capture whose text holds U+2028 and U+202E.
  local({ text: 'Retire the loop source once.', state: 'withdrawn', mig: source })
  local({ text: 'Retire the loop source once, again.', state: 'withdrawn', mig: source })
  const unusual = 'Keep the line\u2028whole and \u202eordered.'
  local({ text: unusual, state: 'active' })
  const output = await ok(exportRollback(laptop))
  const guideLines = output.split('\n').filter((line) => /^(?:create|retire) g-/u.test(line))
  assert.equal(guideLines.length, 3)
  const create = guideLines.find((line) => line.startsWith('create '))
  assert.ok(!/[\u2028\u202e]/u.test(create) && create.includes('\\u2028') && create.includes('\\u202e'), 'the create line escapes U+2028 and U+202E in its JSON')

  const listDir = join(root, 'loop-lists')
  mkdirSync(join(listDir, 'shared'), { recursive: true })
  await git(['init', '-q', join(listDir, 'shared')])
  // A todo whose text holds Field Guide's variable is still a todo line; a comment that does is no line.
  const todo = `create ${'t'}-${'0'.repeat(26)} local printf '%s\\n' 'Ship $\{FIELD_GUIDE_CLI:? docs' >> todo.log`
  writeFileSync(join(listDir, 'rollback-laptop.txt'), [`# node "$\{FIELD_GUIDE_CLI:?x}" submit`, '', todo, ...guideLines, ''].join('\n'))
  writeFileSync(join(listDir, 'rollback-other.txt'), [...guideLines, ''].join('\n'))
  const log = join(root, 'loop-field-guide.log')
  writeFileSync(join(listDir, 'fake-field-guide.mjs'), `import { appendFileSync, readFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd(), stdin: args.at(-1) === '/dev/stdin' ? readFileSync(0, 'utf8') : null }) + '\\n')
`)
  const doc = readFileSync(join(pluginRoot, 'skills/devchat/references/admin.md'), 'utf8')
  const [todoLoop, guideLoop] = [...doc.matchAll(/^ {2}```sh\n([\s\S]*?)^ {2}```$/gmu)].map(([, body]) => body.replace(/^ {2}/gmu, ''))
  // Both paths relative to the list folder: the loop must make them absolute before it changes directory.
  const env = { PATH: `${dirname(process.execPath)}:${toolsDir}:/usr/bin:/bin`, FIELD_GUIDE_CLI: 'fake-field-guide.mjs', FIELD_GUIDE_ROOT: 'fg-copy', SHARED: join(listDir, 'shared'), CHECKOUTS: join(listDir, 'checkouts') }
  const todoRun = spawnSync('/bin/sh', ['-c', todoLoop], { cwd: listDir, env, encoding: 'utf8' })
  assert.equal(todoRun.status, 0, todoRun.stderr)
  assert.equal(readFileSync(join(listDir, 'todo.log'), 'utf8'), 'Ship ${FIELD_GUIDE_CLI:? docs\n', 'the todo loop runs the todo line, once')
  assert.equal(existsSync(log), false, 'the todo loop runs no guidance line')
  const guideRun = spawnSync('/bin/sh', ['-c', guideLoop], { cwd: listDir, env, encoding: 'utf8' })
  assert.equal(guideRun.status, 0, guideRun.stderr)
  assert.equal(readFileSync(join(listDir, 'todo.log'), 'utf8').split('\n').length, 2, 'the guidance loop runs no todo line')
  const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(calls.map(({ args }) => args[0]), ['transition', 'submit'], 'one retire for the one source, and the create once across both lists')
  assert.equal(JSON.parse(calls[0].stdin).targetId, source)
  assert.equal(JSON.parse(calls[1].args.at(-1)).learning, unusual, 'the escaped JSON reads back as the record\'s text')
  assert.ok(calls.every(({ args, cwd }) => realpathSync(cwd) === realpathSync(join(listDir, 'shared')) && args[args.indexOf('--guide-root') + 1] === join(listDir, 'fg-copy')))
})

test('M3 round 1, nits: migrate local refuses a manifest whose replay list collect did not write, and a store gone since collect, before it reads the board', async () => {
  const laptop = machine({ name: 'laptop-nits', config: { mode: 'off' } })
  const store = writeStore(join(laptop.home, 'fg'), [shared(learning('nits kept'))])
  await ok(laptop.run(['migrate', 'collect', '--guide-root', store]))
  const manifestFile = join(laptop.migrateDir, 'collected.json')
  const manifest = readJson(manifestFile)
  for (const replay of [[{ id: 'not an id', from: 'active', to: null }], [{ id: fid(15101), from: 'active', to: 7 }], [{ id: fid(15101), from: 'active', to: 'line\nbreak' }]]) {
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, replay }))
    const refused = await migrateLocal(laptop, { guideRoot: store })
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /^devchat: migrate\/collected\.json is not a manifest collect wrote\. Nothing was written\./u, JSON.stringify(replay))
  }
  writeFileSync(manifestFile, JSON.stringify(manifest))
  const gone = join(laptop.home, 'fg-moved')
  const moved = await migrateLocal(laptop, { guideRoot: gone })
  assert.equal(moved.status, 1)
  assert.match(moved.stderr, new RegExp(`^devchat: this machine collected a Field Guide store, and ${gone} holds none now: pass the store collect read with --guide-root\\. Nothing was written\\.`, 'u'))
  assert.equal(flagOf(laptop), null)
})

test('M10a: a sync that stops after the local moves writes neither switch-store.json nor the flag, and a rerun finishes', async () => {
  const offList = tools('Other-Owner/Late-Sync', learning('m10 sync stops'))
  const { host, store, hash } = await migratedHost({ name: 'host-l5', records: [shared(learning('m10 kept')), offList] })
  // Only sync reads the todos channel: its pull fails after the moves.
  proxy.fault = (req) => (req.url.includes('channel=todos') ? 503 : null)
  const stopped = await migrateLocal(host, { guideRoot: store })
  proxy.fault = () => null
  assert.equal(stopped.status, 1)
  assert.match(stopped.stderr, /the sync stopped: .*Run migrate local again once it passes\. Nothing more was written\./u)
  assert.equal(readdirSync(join(host.home, 'state', 'devchat', 'local', 'guide')).length, 1, 'the move happened before the sync')
  assert.deepEqual([flagOf(host), existsSync(stateFile(host, 'switch-store.json'))], [null, false], 'nothing after the sync was written')
  const rerun = await ok(migrateLocal(host, { guideRoot: store }))
  assert.match(rerun, /^moved 0 record\(s\) to local\/guide\/, 1 already there$/mu)
  assert.equal(flagOf(host).plan, hash)
  assert.ok(existsSync(stateFile(host, 'switch-store.json')))
})

test('M11: a listed term in a held Field Guide record, in an off-allowlist record\'s repo, and in a lane todo queued before it was listed is absent from every request, line, bundle, and the real devchat-host export after the migration and a sync', async () => {
  const outputs = []
  const keep = async (pending) => {
    const result = await pending
    outputs.push(result.stdout, result.stderr)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const clean = shared(learning('m11 clean'))
  const held = shared(`Ask ${term} about the review before you merge.`)
  const host = await hostOf('host-m11')
  const hostStore = writeStore(join(host.home, 'fg'), [clean])
  await keep(host.run(['migrate', 'collect', '--guide-root', hostStore]))

  // The work machine: lanes on with another term listed, and a work session in a repo off the allowlist.
  const work = machine({ name: 'work-m11', config: { lanes: 'on' } })
  writeFileSync(work.terms, 'zzotherterm\n', { mode: 0o600 })
  const service = join(root, 'm11-service')
  mkdirSync(service)
  await git(['init', '-q', service])
  await git(['-C', service, 'remote', 'add', 'origin', 'git@github.com:other-owner/service.git'])
  await keep(work.run(['sync']))
  await startSession({ host: work, cwd: service })
  // A lane todo queued while the board refuses posts, before its term is listed.
  proxy.fault = (req) => (req.method === 'POST' ? 503 : null)
  const add = await keep(work.run(['todo', 'add', `Plan the ${term} review.`], { cwd: service, extraEnv: session }))
  assert.match(add, /saved to the board \(work lane\) through the outbox/u)
  proxy.fault = () => null
  // The refused post above carried the term while it was not listed yet; from here on none may.
  writeFileSync(work.terms, `zzotherterm\n${term}\n`, { mode: 0o600 })
  const listedAt = proxy.requests.length

  // A project record of a repo off the allowlist whose name holds the term: no read may name its channel.
  const offList = tools(`Other-Owner/${term}-notes`, learning('m11 off the allowlist'))
  const workStore = writeStore(join(work.home, 'fg'), [clean, held, offList])
  await keep(work.run(['migrate', 'collect', '--guide-root', workStore, '--index', join(host.migrateDir, 'bundle-host-m11.json')]))
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  for (const [who, name] of [[host, 'host-m11'], [work, 'work-m11']]) writeFileSync(join(host.migrateDir, 'bundles', `${name}.json`), readFileSync(join(who.migrateDir, `bundle-${name}.json`)))
  await keep(host.run(['migrate', 'plan', '--items', '--machines', 'host-m11,work-m11']))
  writeFileSync(join(host.home, 'plan.json'), JSON.stringify({ schema: 1, outputs: [{ action: 'keep', sources: [idOf(clean)] }] }))
  const hash = /^plan ([0-9a-f]{64})$/mu.exec(await keep(host.run(['migrate', 'plan', '--from', join(host.home, 'plan.json')])))[1]
  await keep(apply(host, hash))
  const local = await keep(migrateLocal(work, { guideRoot: workStore }))
  assert.match(local, /^moved 2 record\(s\) to local\/guide\/, 0 already there$/mu, 'the held record and the off-allowlist one stay on the work machine, in local/guide/')
  assert.deepEqual(proxy.requests.filter(({ path }) => path.toLowerCase().includes(term)).map(({ path }) => path), [], 'no request URL names the off-allowlist channel')
  await keep(work.run(['sync']))
  assert.ok(readdirSync(join(work.home, 'state', 'devchat', 'local')).some((name) => name.startsWith('todo-')), 'the flush kept the lane todo on this machine')

  // The host's daily export, as the service account runs it: every channel, inbox included.
  const exportDir = join(root, 'm11-export')
  mkdirSync(exportDir)
  const exported = hostRun({ on: board, script: `const { exportBoard } = await import(${JSON.stringify(join(repoRoot, 'src/host/export.ts'))})
    process.stdout.write(JSON.stringify(await exportBoard(board(), ${JSON.stringify(exportDir)})))` })
  assert.ok(exported.records > 0)
  const places = [
    ['the export file', readFileSync(exported.file, 'utf8')],
    ...proxy.requests.slice(listedAt).map(({ method, path, body }, index) => [`request ${listedAt + index} (${method})`, `${path} ${body}`]),
    ...outputs.map((text, index) => [`output ${index}`, text]),
    ...['bundle-work-m11.json', 'collected.json'].map((name) => [name, readFileSync(join(work.migrateDir, name), 'utf8')]),
  ]
  for (const [where, text] of places) assert.ok(!text.toLowerCase().includes(term), `the term leaked into ${where}`)
  assert.ok(readFileSync(exported.file, 'utf8').includes(clean.text), 'the export holds the migrated record')
})

// M3 round 1 (Sol 6.2 and Neon reviews of 5c882a0). Sol's four repros as regression tests, plus the
// merged-record half of Sol's Must 4. Each fails on 5c882a0; see m3-evidence/r1/README.md.

test('M3 round 1, Sol Must 2 (R1): migrate local covers a source only by a complete receipt whose parts rebuild its digests, never by a mig label or an abandoned plan\'s row; anything else is imported here', async () => {
  const { other, otherProxy, stop } = await otherBoard('r1-board')
  try {
    const laptop = machine({ name: 'laptop', config: { mode: 'read', boardUrl: otherProxy.url } })
    const missing = shared(learning('r1 missing record'))
    const retired = shared(learning('r1 retired record'), { status: 'withdrawn' })
    const store = writeStore(join(laptop.home, 'fg'), [missing, retired])
    await ok(laptop.run(['migrate', 'collect', '--guide-root', store]))
    // An unrelated valid root that maps both sources, and a complete receipt with no parts under it.
    const unrelatedText = learning('r1 unrelated learning')
    const unrelated = migratedRid({ scope: 'shared', subject: 'pr-review', text: unrelatedText })
    postAsHost({ on: other, channel: 'guide/global', id: unrelated.rid, text: unrelatedText, labels: { rid: unrelated.rid, state: 'active', act: '1', subject: 'pr-review', origin: 'inferred', created: '2026-11-01', 'mig.1': idOf(missing), 'mig.2': idOf(retired) } })
    const bare = receiptOn({ on: other, plan: 'd'.repeat(64), labels: { listed: '1', done: '1', digest: 'b'.repeat(64) } })
    const refused = await migrateLocal(laptop, { guideRoot: store })
    assert.equal(refused.status, 1, refused.stdout)
    assert.match(refused.stderr, /the board's receipt for plan d{64} is complete, but its parts do not rebuild its digests/u)
    assert.equal(flagOf(laptop), null)
    assert.equal(existsSync(stateFile(laptop, 'local/guide')), false)
    // The bare receipt is no longer complete. An abandoned plan lists the missing source in the
    // shared source list; a finished plan lists only the retired one.
    await ownerRequest({ on: other, path: `/messages/${bare.id}/labels`, method: 'POST', body: { unset: ['done'] } })
    hostPlanOn({ on: other, plan: 'f'.repeat(64), list: [idOf(missing)], finish: false })
    hostPlanOn({ on: other, plan: 'e'.repeat(64), list: [idOf(retired)] })
    const output = await ok(migrateLocal(laptop, { guideRoot: store }))
    assert.match(output, /^moved 1 record\(s\) to local\/guide\/, 0 already there$/mu)
    assert.equal(flagOf(laptop).plan, 'e'.repeat(64))
    const dir = stateFile(laptop, 'local/guide')
    assert.deepEqual(readdirSync(dir).map((name) => readJson(join(dir, name)).labels['mig.1']), [idOf(missing)])
  } finally {
    await stop()
  }
})

test('M3 round 1, Sol Must 1 (R2): a capture in the store, or a claim on the board, once the sync begins stops migrate local before switch-store.json and the flag; a rerun once it settles switches', async () => {
  const kept = shared(learning('r2 kept'))
  const { host, store } = await migratedHost({ name: 'r2-race', records: [kept] })
  // The change lands while the proxy holds the sync's first todos read, so it is in place before the sync goes on.
  const during = (change) => {
    let done = false
    proxy.fault = (req) => {
      if (done || !req.url.includes('channel=todos')) return null
      done = true
      return { until: change() }
    }
  }
  during(async () => writeStore(store, [kept, shared(learning('r2 capture during sync'))]))
  const captured = await migrateLocal(host, { guideRoot: store })
  assert.equal(captured.status, 1, captured.stdout)
  assert.match(captured.stderr, /the Field Guide store changed while migrate local ran/u)
  assert.equal(flagOf(host), null)
  assert.equal(existsSync(stateFile(host, 'switch-store.json')), false)
  writeStore(store, [kept])
  during(() => setMarker({ set: { migrating: 'e'.repeat(64) } }))
  const claimed = await migrateLocal(host, { guideRoot: store })
  assert.equal(claimed.status, 1, claimed.stdout)
  assert.match(claimed.stderr, /the board changed while migrate local ran \(migrating\)/u)
  assert.equal(flagOf(host), null)
  assert.equal(existsSync(stateFile(host, 'switch-store.json')), false)
  await setMarker({ unset: ['migrating'] })
  resetProxy()
  assert.match(await ok(migrateLocal(host, { guideRoot: store })), /^switched: /mu)
})

test('M3 round 1, Sol Must 4 (R3): a record retired in Field Guide after migrate local imported it is retired in local/guide/ too, before switch-store.json takes the new state', async () => {
  const kept = shared(learning('r3 kept'))
  const local = tools('Other-Owner/Review', learning('r3 local import'))
  const { host, store } = await migratedHost({ name: 'r3-local-retire', records: [kept, local] })
  await ok(migrateLocal(host, { guideRoot: store }))
  const dir = stateFile(host, 'local/guide')
  const [file] = readdirSync(dir)
  const { rid } = readJson(join(dir, file))
  assert.equal(readJson(join(dir, file)).labels.state, 'active')
  writeStore(store, [kept, { ...local, status: 'withdrawn' }])
  await ok(host.run(['migrate', 'collect', '--late', '--guide-root', store]))
  const output = await ok(migrateLocal(host, { guideRoot: store }))
  assert.match(output, new RegExp(`^retired ${rid} in local/guide/: its Field Guide source ${idOf(local)} is retired there$`, 'mu'))
  assert.equal(readJson(join(dir, file)).labels.state, 'withdrawn')
  assert.equal(readJson(stateFile(host, 'switch-store.json')).records.find(({ id }) => id === idOf(local)).state, 'withdrawn')
  assert.doesNotMatch(await ok(migrateLocal(host, { guideRoot: store })), /^retired /mu, 'a rerun retires nothing more')
})

test('M3 round 1, Sol Must 4: a retire in Field Guide after collect retires a merged board record only once every source it merges is retired; until then migrate local prints it for review', async () => {
  const host = await hostOf('r1-merge')
  const [a, b] = [shared(learning('merge source a')), shared(learning('merge source b'))]
  const store = writeStore(join(host.home, 'fg'), [a, b])
  await ok(host.run(['migrate', 'collect', '--guide-root', store]))
  mkdirSync(join(host.migrateDir, 'bundles'), { recursive: true })
  writeFileSync(join(host.migrateDir, 'bundles', 'r1-merge.json'), readFileSync(join(host.migrateDir, 'bundle-r1-merge.json'), 'utf8'))
  await ok(host.run(['migrate', 'plan', '--items', '--machines', 'r1-merge']))
  writeFileSync(join(host.home, 'plan.json'), JSON.stringify({ schema: 1, outputs: [{ action: 'merge', sources: [idOf(a), idOf(b)], subject: 'pr-review', text: learning('merged') }] }))
  const hash = /^plan ([0-9a-f]{64})$/mu.exec(await ok(host.run(['migrate', 'plan', '--from', join(host.home, 'plan.json')])))[1]
  resetProxy()
  await ok(apply(host, hash))
  const [{ rid }] = frozenOf(host, hash).records
  writeStore(store, [{ ...a, status: 'withdrawn' }, b])
  await ok(host.run(['migrate', 'collect', '--late', '--guide-root', store]))
  const one = await ok(migrateLocal(host, { guideRoot: store }))
  assert.match(one, new RegExp(`^review: ${rid} in guide/global merges ${idOf(a)} with 1 other source still live in Field Guide: retire it with devchat guide retire ${rid} only if none of its learning still holds$`, 'mu'))
  assert.doesNotMatch(one, /^devchat guide retire/mu)
  writeStore(store, [{ ...a, status: 'withdrawn' }, { ...b, status: 'withdrawn' }])
  await ok(host.run(['migrate', 'collect', '--late', '--guide-root', store]))
  const both = await ok(migrateLocal(host, { guideRoot: store }))
  assert.deepEqual(both.split('\n').filter((line) => line.startsWith('devchat guide retire') || line.startsWith('review:')), [`devchat guide retire ${rid}`])
})

test('M3 round 1, Sol Must 3 (R4): a record a finished plan mapped to a channel outside this machine\'s allowlist is imported to local/guide/, and no request names that channel', async () => {
  const project = tools('Other-Owner/Review', learning('r4 project guidance'))
  await migratedHost({ name: 'r4-host', records: [project], config: { allowlist: ['other-owner'] } })
  const laptop = machine({ name: 'r4-laptop', config: { mode: 'read' } })
  const store = writeStore(join(laptop.home, 'fg'), [project])
  await ok(laptop.run(['migrate', 'collect', '--guide-root', store]))
  resetProxy()
  const output = await ok(migrateLocal(laptop, { guideRoot: store }))
  assert.match(output, /^moved 1 record\(s\) to local\/guide\/, 0 already there$/mu)
  const dir = stateFile(laptop, 'local/guide')
  assert.deepEqual(readdirSync(dir).map((name) => readJson(join(dir, name))).map(({ repo, text, labels }) => [repo, text, labels['mig.1']]), [['other-owner/review', project.text, idOf(project)]])
  assert.deepEqual(proxy.requests.filter(({ path }) => path.toLowerCase().includes('other-owner')).map(({ path }) => path), [], 'no request names the channel outside the allowlist')
})
