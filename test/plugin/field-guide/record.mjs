// Records Field Guide's side of the differential tests, so they run without Field Guide.
//
//   node test/plugin/field-guide/record.mjs --filip-stack <checkout> [--out <dir>]
//
// <checkout> is a clean filip-stack checkout at a11347b2, the commit the checked-in recordings
// name; its plugins/field-guide is the oracle. The recorder runs the cases in cases.mjs through
// Field Guide's real CLI and hook, as filip-stack's tests did (tests/devchat at a11347b2), and
// writes guide.json, hook.json, migrate.json, and rollback.json to <dir>, by default this folder. Each file names
// the commit it came from and keeps the inputs it was made from. Scratch paths in recorded output
// are replaced by placeholders. It runs no devchat code.
//
// Field Guide stamps times and random evidence and annotation IDs, so two recordings never match
// byte for byte. To check that a fresh recording agrees with the checked-in one, record to another
// folder and compare them with compare.mjs:
//
//   node test/plugin/field-guide/record.mjs --filip-stack <a11347b2 checkout> --out "$TMPDIR/fg"
//   node test/plugin/field-guide/compare.mjs "$TMPDIR/fg"

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  corpusCases, drillRepo, drillStore, drillSubmissions, drillWithdrawal, mixedCaseSteps, owner, promotionCases, rankingCaptures, rankingQueries, recordedPaths,
  selectionCaptures, selectionSteps, storeCaptures, storeTriggers,
} from './cases.mjs'

const { values } = parseArgs({ options: { 'filip-stack': { type: 'string' }, out: { type: 'string' } } })
if (!values['filip-stack']) throw new Error('usage: node test/plugin/field-guide/record.mjs --filip-stack <checkout> [--out <dir>]')
const checkout = resolve(values['filip-stack'])
const commit = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const dirty = execFileSync('git', ['-C', checkout, 'status', '--porcelain', '--', 'plugins/field-guide'], { encoding: 'utf8' })
if (dirty !== '') throw new Error(`plugins/field-guide has local changes in ${checkout}:\n${dirty}`)
const source = `Field Guide at filip-stack ${commit.slice(0, 8)} (${commit}, plugins/field-guide), recorded by test/plugin/field-guide/record.mjs`

const fieldGuideRoot = join(checkout, 'plugins/field-guide')
const fieldGuideCli = join(fieldGuideRoot, 'skills/field-guide/scripts/field-guide.mjs')
// The handoff retrieve command as an agent types it: the CLI path shell-quoted, so a checkout path
// with spaces stays one word, as Field Guide's hook reads the command.
const retrieveCommand = `node '${fieldGuideCli.replaceAll("'", "'\\''")}' retrieve --event handoff`
const fieldGuideHook = JSON.parse(readFileSync(join(fieldGuideRoot, 'hooks/hooks.json'), 'utf8')).hooks.UserPromptSubmit[0].hooks[0].command
const noNetwork = pathToFileURL(fileURLToPath(new URL('../no-network.mjs', import.meta.url))).href
const out = values.out ? resolve(values.out) : fileURLToPath(new URL('.', import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), 'devchat-fg-record-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const gitRepo = (dir, origin) => {
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin])
  return dir
}
const write = (name, recording) => {
  const text = `${JSON.stringify({ source, ...recording }, null, 2)}\n`
  assert.ok(!text.includes(scratch) && !text.includes(checkout), `${name} records no scratch or checkout path`)
  writeFileSync(join(out, name), text)
  console.log(`wrote ${name}`)
}

// guide.json: promotion states, the ranking store and its retrievals, and the mixed-case ID.
const recordGuide = () => {
  const root = mkdtempSync(join(scratch, 'guide-'))
  const repos = {
    one: gitRepo(join(root, 'one'), 'git@github.com:example/one.git'),
    two: gitRepo(join(root, 'two'), 'git@github.com:example/two.git'),
    mixed: gitRepo(join(root, 'mixed'), 'git@github.com:Example/Mixed.git'),
  }
  const runFieldGuide = ({ guideRoot, repo, args }) => {
    const result = spawnSync(process.execPath, [fieldGuideCli, ...args, '--repo-root', repos[repo], '--guide-root', guideRoot], {
      encoding: 'utf8', env: { ...process.env, T3CODE_THREAD_ID: '' },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  // One capture as Field Guide takes it; see devchatRun in guide.test.mjs for devchat's model.
  const submission = ({ learning, scope = 'project', source: turn, manual = false, explicit, generic, relationship, linked }) => ({
    schemaVersion: 1,
    decision: 'capture',
    confidence: 'high',
    scope,
    subjectKey: 'testing',
    learning,
    ...(linked ? { linkedSubjects: linked } : {}),
    ...(explicit === undefined ? {} : { explicitPreference: explicit }),
    ...(generic === undefined ? {} : { generic }),
    ...(relationship ? { relationship } : {}),
    evidence: {
      summary: 'The user said it.',
      pointers: [manual ? { kind: 'manual', sourceLabel: turn } : { kind: 'conversation', client: 'codex', threadId: 'thread-1', turnId: turn }],
    },
  })
  // Field Guide's decisions for a capture sequence, in a fresh store.
  const fieldGuideRun = (steps) => {
    const guideRoot = mkdtempSync(join(root, 'store-'))
    for (const repo of Object.keys(repos)) runFieldGuide({ guideRoot, repo, args: ['init'] })
    const ids = []
    return steps.map(({ repo = 'one', target, ...step }, index) => {
      const input = join(guideRoot, `submit-${index}.json`)
      const relationship = target === undefined ? undefined : { kind: step.relationship, targetId: ids[target] }
      writeFileSync(input, JSON.stringify(submission({ ...step, relationship })))
      const { result } = runFieldGuide({ guideRoot, repo, args: ['submit', '--input', input] })
      ids.push(result.targetId)
      return { fingerprint: result.targetId.replace(/^guidance:v1:/u, ''), state: result.status }
    })
  }

  const promotion = Object.fromEntries(Object.entries(promotionCases).map(([name, steps]) => [name, { steps, result: fieldGuideRun(steps) }]))

  const guideRoot = mkdtempSync(join(root, 'store-'))
  runFieldGuide({ guideRoot, repo: 'one', args: ['init'] })
  for (const [index, { subject, scope, linked, learning }] of rankingCaptures.entries()) {
    const input = join(guideRoot, `rank-${index}.json`)
    writeFileSync(input, JSON.stringify({ ...submission({ learning, scope, source: `turn-${index}`, explicit: true, linked }), subjectKey: subject }))
    runFieldGuide({ guideRoot, repo: 'one', args: ['submit', '--input', input] })
  }
  const { guidance } = JSON.parse(readFileSync(join(guideRoot, 'memory.json'), 'utf8'))
  const retrievals = rankingQueries.map(([subject, query]) => ({
    subject, ...(query ? { query } : {}),
    ids: runFieldGuide({ guideRoot, repo: 'one', args: ['retrieve', '--subject', subject, ...(query ? ['--query', query] : [])] }).result.guidance.map(({ id }) => id),
  }))

  write('guide.json', {
    promotion,
    ranking: { captures: rankingCaptures, guidance, retrievals },
    mixedCase: { steps: mixedCaseSteps, result: fieldGuideRun(mixedCaseSteps) },
  })
}

// hook.json: for T3 and T4, the store Field Guide built and its hook's output for each event in
// order, each test in a fresh home as hook.test.mjs's beforeEach gives it.
const recordHook = () => {
  const root = mkdtempSync(join(scratch, 'hook-'))
  const checkouts = {
    here: gitRepo(join(root, 'checkouts', 'tools'), `git@github.com:${owner}/tools.git`),
    elsewhere: gitRepo(join(root, 'checkouts', 'notes'), `git@github.com:${owner}/notes.git`),
  }
  const placeholders = (text) => text
    .replaceAll(fieldGuideCli, '<field-guide-cli>')
    .replaceAll(checkouts.here, recordedPaths.here)
    .replaceAll(checkouts.elsewhere, recordedPaths.elsewhere)
  const freshHome = () => {
    const home = mkdtempSync(join(root, 'home-'))
    return {
      home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_STATE_HOME: join(home, 'state'),
        DEVCHAT_TEST_NETWORK_LOG: join(home, 'network.log'),
        NODE_OPTIONS: `--import=${noNetwork}`,
        T3CODE_THREAD_ID: '',
      },
    }
  }
  const runFieldGuideHook = (state, input) => {
    const result = spawnSync('/bin/sh', ['-c', fieldGuideHook], {
      input: JSON.stringify(input), encoding: 'utf8', env: { ...state.env, CLAUDE_PLUGIN_ROOT: fieldGuideRoot },
    })
    assert.equal(result.status, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    const recorded = Object.keys(output).length === 0 ? null : JSON.parse(placeholders(JSON.stringify(output)))
    assert.ok(!JSON.stringify(recorded ?? '').includes(root), 'no scratch path is recorded')
    return recorded
  }
  // The store selectionFixture in hook.test.mjs maps to devchat snapshot records.
  const selectionStore = (state) => {
    const guideRoot = join(state.home, '.field-guide')
    const cli = ({ cwd = checkouts.here, args }) => JSON.parse(execFileSync(process.execPath, [fieldGuideCli, ...args, '--repo-root', cwd, '--guide-root', guideRoot], {
      encoding: 'utf8', env: { ...state.env, NODE_OPTIONS: '' },
    }))
    for (const cwd of Object.values(checkouts)) cli({ cwd, args: ['init'] })
    const triggers = {}
    const ids = selectionCaptures.map(({ cwd = 'here', scope = 'project', subject, text, explicit = true, linked, trigger }, index) => {
      const id = cli({ cwd: checkouts[cwd], args: ['submit', '--input-json', JSON.stringify({
        schemaVersion: 1, decision: 'capture', confidence: 'high', scope, subjectKey: subject, learning: text, explicitPreference: explicit,
        ...(linked ? { linkedSubjects: linked } : {}),
        evidence: { summary: 'The user said so.', pointers: [{ kind: 'conversation', client: 'codex', threadId: 'thread-1', turnId: `turn-${index}` }] },
      })] }).result.targetId
      if (trigger) {
        cli({ cwd: checkouts[cwd], args: ['annotate', '--id', id, '--triggers', trigger] })
        triggers[id] = trigger
      }
      return id
    })
    const retired = ids[selectionCaptures.findIndex(({ subject }) => subject === 'retired')]
    writeFileSync(join(state.home, 'withdraw.json'), JSON.stringify({ schemaVersion: 1, action: 'withdraw', targetId: retired, reason: 'Retired.', source: 'user' }))
    cli({ args: ['transition', '--input', join(state.home, 'withdraw.json')] })
    const { guidance } = JSON.parse(readFileSync(join(guideRoot, 'memory.json'), 'utf8'))
    return { captures: selectionCaptures, guidance, triggers }
  }

  const t3State = freshHome()
  const t3Store = selectionStore(t3State)
  const t3 = selectionSteps.map((step) => {
    const { event, key, source: start = 'startup', text, command, retrieve } = step
    const base = { hook_event_name: event, session_id: key, cwd: checkouts.here }
    const input = event === 'SessionStart' ? { ...base, source: start }
      : event === 'UserPromptSubmit' ? { ...base, prompt: text }
        : { ...base, tool_name: 'Bash', tool_input: { command: retrieve ? retrieveCommand : command }, tool_response: { stdout: '' } }
    return { step, output: runFieldGuideHook(t3State, input) }
  })

  const t4State = freshHome()
  const t4Store = selectionStore(t4State)
  runFieldGuideHook(t4State, { hook_event_name: 'SessionStart', session_id: 'corpus', cwd: checkouts.here, source: 'startup' })
  const t4 = corpusCases(checkouts).map(({ command, response }) => ({
    command: placeholders(command),
    response,
    output: runFieldGuideHook(t4State, {
      hook_event_name: 'PostToolUse', session_id: 'corpus', cwd: checkouts.here, tool_name: 'Bash',
      tool_input: { command: command.replace('RETRIEVE', retrieveCommand) }, tool_response: response,
    }),
  }))

  write('hook.json', { selection: { store: t3Store, steps: t3 }, corpus: { store: t4Store, cases: t4 } })
}

// migrate.json: every file of a store Field Guide's CLI built, for M0.
const recordMigrate = () => {
  const root = mkdtempSync(join(scratch, 'migrate-'))
  const repo = gitRepo(join(root, 'fg-repo'), 'git@github.com:Example-Owner/Tools.git')
  const real = join(root, 'fg-real')
  const runFieldGuide = (args) => {
    const result = spawnSync(process.execPath, [fieldGuideCli, ...args, '--repo-root', repo, '--guide-root', real], { encoding: 'utf8', env: { ...process.env, T3CODE_THREAD_ID: '' } })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  runFieldGuide(['init'])
  const ids = storeCaptures.map((capture, index) => {
    const input = join(root, `fg-submit-${index}.json`)
    writeFileSync(input, JSON.stringify({
      schemaVersion: 1, decision: 'capture', confidence: 'high', subjectKey: 'testing', ...capture,
      evidence: { summary: 'The user said it.', pointers: [{ kind: 'conversation', client: 'codex', threadId: 'thread-1', turnId: `turn-${index}` }] },
    }))
    return runFieldGuide(['submit', '--input', input]).result.targetId
  })
  runFieldGuide(['annotate', '--id', ids[0], '--triggers', storeTriggers])
  const files = {}
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      // init.md names the folder Field Guide was initialized from; readFieldGuideStore does not read it.
      else files[relative(real, path)] = readFileSync(path, 'utf8').replaceAll(repo, '<fg-repo>')
    }
  }
  walk(real)
  assert.ok(!JSON.stringify(files).includes(root), 'no scratch path is recorded')
  write('migrate.json', { store: { captures: storeCaptures, triggers: storeTriggers, ids, files } })
}

// rollback.json: the rollback drill. Field Guide captures the old store; then every line devchat's
// rollback list prints for the drill runs in the list's own command form, with sh from a checkout
// of its <where>, against a copy of that store. The recording keeps the store it leaves.
const recordRollback = () => {
  const root = mkdtempSync(join(scratch, 'rollback-'))
  const checkouts = { shared: gitRepo(join(root, 'tools'), `git@github.com:${owner}/tools.git`), [drillRepo]: gitRepo(join(root, 'thing'), `git@github.com:${drillRepo}.git`) }
  const old = join(root, 'fg-old')
  const copy = join(root, 'fg-copy')
  const runFieldGuide = ({ args, repo }) => {
    const result = spawnSync(process.execPath, [fieldGuideCli, ...args, '--repo-root', repo, '--guide-root', old], { encoding: 'utf8', env: { ...process.env, T3CODE_THREAD_ID: '' } })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  for (const repo of Object.values(checkouts)) runFieldGuide({ args: ['init'], repo })
  const ids = drillStore.map((capture, index) => runFieldGuide({
    repo: checkouts.shared,
    args: ['submit', '--input-json', JSON.stringify({
      schemaVersion: 1, decision: 'capture', confidence: 'high', subjectKey: 'testing', ...capture,
      evidence: { summary: 'The user said it.', pointers: [{ kind: 'conversation', client: 'codex', threadId: 'thread-1', turnId: `turn-${index}` }] },
    })],
  }).result.targetId)
  cpSync(old, copy, { recursive: true })
  // The command forms of devchat's rollback list, as admin.md's loop runs them with sh.
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  const fieldGuide = (subcommand) => `node "\${FIELD_GUIDE_CLI:?set FIELD_GUIDE_CLI to the path of field-guide.mjs}" ${subcommand} --repo-root . \${FIELD_GUIDE_ROOT:+--guide-root "$FIELD_GUIDE_ROOT"}`
  const run = ({ command, where }) => {
    const result = spawnSync('/bin/sh', ['-c', command], { cwd: checkouts[where], encoding: 'utf8', env: { ...process.env, T3CODE_THREAD_ID: '', FIELD_GUIDE_CLI: fieldGuideCli, FIELD_GUIDE_ROOT: copy } })
    assert.equal(result.status, 0, result.stderr)
  }
  for (const { where, input } of drillSubmissions) run({ where, command: `${fieldGuide('submit')} --input-json ${quote(JSON.stringify(input))}` })
  for (const id of ids) run({ where: 'shared', command: `printf '%s' ${quote(JSON.stringify(drillWithdrawal(id)))} | ${fieldGuide('transition')} --input /dev/stdin` })
  const { guidance } = JSON.parse(readFileSync(join(copy, 'memory.json'), 'utf8'))
  const before = JSON.parse(readFileSync(join(old, 'memory.json'), 'utf8')).guidance
  write('rollback.json', {
    drill: {
      store: drillStore, submissions: drillSubmissions, ids,
      untouched: before.map(({ id, status }) => ({ id, status })),
      after: guidance.map(({ id, scope, subjectKey, learning, status }) => ({ id, scope: scope.kind, subjectKey, learning, status })),
    },
  })
}

mkdirSync(out, { recursive: true })
recordGuide()
recordHook()
recordMigrate()
recordRollback()
