// devchat migration (spec §9, R3.4a): the Field Guide store reader, the store digest, the
// migration bundle and its checks, the work path's candidates, the plan's items, the plan checks,
// the resolved plan, its hash, the preview, and the caps. Pure apart from reading the store: the
// client does the other file I/O and the prompts. Node builtins, devchat-guide.mjs, and
// devchat-lanes.mjs only, so the client imports it without a cycle. The guard comes in as an
// argument, as in devchat-lanes.mjs.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  captureTextRefusal, globalChannel, guideRepoRefusal, isDay, isGithubRepo, isGuideChannel, isGuideRecordLabels, isLabelValue, isSubject, localRidOf, maxGuideText, migratedRid,
  recordLabels,
} from './devchat-guide.mjs'
import { laneTextRefusal } from './devchat-lanes.mjs'

const hex = (text) => createHash('sha256').update(text).digest('hex')
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const byId = (left, right) => (left.id < right.id ? -1 : Number(left.id > right.id))
const unique = (values) => [...new Set(values)]

const fieldGuideIdPattern = /^guidance:v1:[0-9a-f]{64}$/u
const fingerprintPattern = /^fingerprint:v1:[0-9a-f]{64}$/u
const guideStates = ['candidate', 'active', 'superseded', 'withdrawn', 'archived']
const maxBundleText = 4096

/**
 * The receipt's `digest` of a source list (guide.json `migration.receipt.digest`): the SHA-256 of
 * the distinct IDs sorted by UTF-16 code unit and joined by a newline; an empty list hashes ''.
 */
export const sourceListDigest = (ids) => hex(unique(ids).sort().join('\n'))

// The bundle (guide.json `bundles`, devchat's `migrationBundle`): strict, so a field outside the
// shape refuses the bundle. Each check returns a fixed reason that quotes no record.
const bundleKeys = ['schema', 'machine', 'digest', 'records', 'index']
const recordKeys = ['id', 'fingerprint', 'scope', 'subject', 'text', 'state', 'origin', 'created', 'triggers']
const hasExactly = (value, required, optional = []) => isPlainObject(value)
  && required.every((key) => Object.hasOwn(value, key))
  && Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
const isBundleRepo = (repo) => isGithubRepo(repo) && repo === repo.toLowerCase()

const recordChecks = [
  [(record) => hasExactly(record, recordKeys, ['repo']), 'its fields are not the bundle shape'],
  [(record) => matches(fieldGuideIdPattern, record.id) && matches(fingerprintPattern, record.fingerprint), "its id or fingerprint is not Field Guide's"],
  [(record) => ['shared', 'project'].includes(record.scope) && (record.scope === 'project') === Object.hasOwn(record, 'repo'), 'a project record names its repo, and a shared one does not'],
  [(record) => !Object.hasOwn(record, 'repo') || isBundleRepo(record.repo), 'its repo is not a lowercase <owner>/<repo>'],
  [(record) => isSubject(record.subject) && Array.isArray(record.triggers) && record.triggers.every(isSubject), 'its subject or a trigger is not a subject key'],
  [(record) => typeof record.text === 'string' && record.text.length >= 1 && record.text.length <= maxBundleText, `its text is empty or over ${maxBundleText} characters`],
  [(record) => guideStates.includes(record.state) && ['explicit', 'inferred'].includes(record.origin), 'its state or origin is not a guidance one'],
  [(record) => typeof record.created === 'string' && isDay(record.created), 'its created date is not YYYY-MM-DD'],
]
const recordProblem = (record) => recordChecks.find(([passes]) => !passes(record))?.[1] ?? null
const isIndexEntry = (entry) => hasExactly(entry, ['id', 'fingerprint']) && matches(fieldGuideIdPattern, entry.id) && matches(fingerprintPattern, entry.fingerprint)

const bundleChecks = [
  [(bundle) => hasExactly(bundle, bundleKeys), 'its fields are not the bundle shape'],
  [(bundle) => bundle.schema === 1, 'its schema is not 1'],
  [(bundle) => isLabelValue(bundle.machine), 'its machine is not a label value: 1 to 256 characters, no control character or lone surrogate'],
  [(bundle) => matches(/^[0-9a-f]{64}$/u, bundle.digest), 'its digest is not a SHA-256'],
  [(bundle) => Array.isArray(bundle.records) && Array.isArray(bundle.index), 'its records or index is not a list'],
  [(bundle) => bundle.index.every(isIndexEntry), 'an index entry is not {id, fingerprint}'],
]

/** Why `bundle` is not a migration bundle, or null. A record's problem names its position. */
export const bundleProblem = (bundle) => {
  const problem = bundleChecks.find(([passes]) => !passes(bundle))?.[1]
  if (problem) return problem
  const index = bundle.records.findIndex((record) => recordProblem(record) !== null)
  return index === -1 ? null : `record ${index + 1}: ${recordProblem(bundle.records[index])}`
}

// The strings of a record that a guard reads: its text, subject, and triggers.
const textStrings = ({ text, subject, triggers }) => [text, subject, ...triggers]

const isAllowlisted = ({ channel, allowlist }) => channel === globalChannel || allowlist.some((owner) => owner.toLowerCase() === channel.split('/')[2])

// The labels a record would post with, `mig.1` included, as a late apply posts it.
const postedLabels = (record) => ({
  ...recordLabels({ rid: migratedRid(record).rid, subject: record.subject, state: record.state, origin: record.origin, created: record.created, triggers: record.triggers }),
  'mig.1': record.id,
})

// The host's checks of a valid bundle's records, in order: each returns the first record it refuses.
const hostRecordChecks = [
  [(record, index, records) => records.findIndex(({ id }) => id === record.id) !== index, 'appears more than once in the bundle'],
  [(record, index, records, { guardReason }) => textStrings(record).some((text) => guardReason(text) !== null), 'holds text the guard refuses'],
  [(record) => migratedRid(record).channel === undefined, 'is for a repo with no board channel'],
  [(record, index, records, { allowlist }) => !isAllowlisted({ channel: migratedRid(record).channel, allowlist }), "is for a repo whose owner is not on this machine's allowlist"],
  [(record) => !isGuideRecordLabels(postedLabels(record)), 'would carry labels a guidance record cannot, such as a trigger key over 64 characters'],
]

/**
 * Why a bundle the user copied to the host cannot be planned, or null: not the bundle shape, a
 * machine name the host's guard refuses, an ID twice, a text, subject, or trigger the guard
 * refuses, a project repo with no board channel or whose owner is not on `allowlist`, or labels
 * the record could not post with. A refused record is named by its ID.
 */
export const hostBundleProblem = ({ bundle, guardReason, allowlist }) => {
  const shape = bundleProblem(bundle)
  if (shape) return shape
  if (guardReason(bundle.machine) !== null) return 'its machine name holds text the guard refuses'
  for (const [refuses, reason] of hostRecordChecks) {
    const refused = bundle.records.find((record, index) => refuses(record, index, bundle.records, { guardReason, allowlist }))
    if (refused) return `record ${refused.id} ${reason}`
  }
  return null
}

// Field Guide's store: the JSON block after the last marker in `memory.md` (Field Guide's canonical
// store; `memory.json` is a cache), and `annotations.json` beside it, keyed by fingerprint.
const memoryMarker = '<!-- field-guide-memory-json:v1 -->\n```json\n'
const notAStore = { problem: 'memory.md holds no Field Guide store this command reads' }

// One store file, read through one descriptor that refuses a symbolic link: the store is untrusted
// input, and a link would send the read elsewhere. Null when the file is missing, `{ problem }`
// when it is a link, not a regular file, or cannot be read (its error code), else `{ text }`.
const readStoreFile = (path) => {
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    return { problem: error.code === 'ELOOP' ? 'a symbolic link' : `not readable (${error.code ?? 'an error'})` }
  }
  try {
    return fstatSync(descriptor).isFile() ? { text: readFileSync(descriptor, 'utf8') } : { problem: 'not a regular file' }
  } catch (error) {
    return { problem: `not readable (${error.code ?? 'an error'})` }
  } finally {
    closeSync(descriptor)
  }
}

// The store's other files: with any of them there and no memory.md, the store is incomplete, not absent.
const storeSideFiles = ['memory.json', 'annotations.json']

// The store directory itself: null when it is missing, else a problem unless it is a directory
// (a symbolic link to one included: the read never follows a link).
const storeRootProblem = (guideRoot) => {
  let stat
  try {
    stat = lstatSync(guideRoot)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    return `the Field Guide store ${guideRoot} cannot be read (${error.code ?? 'an error'})`
  }
  if (stat.isSymbolicLink()) return `the Field Guide store ${guideRoot} is a symbolic link: pass the directory it points to with --guide-root`
  return stat.isDirectory() ? null : `the Field Guide store ${guideRoot} is not a directory`
}

const memoryBlockOf = (content) => {
  const start = content.lastIndexOf(memoryMarker)
  const end = start === -1 ? -1 : content.indexOf('\n```', start + memoryMarker.length)
  if (end === -1) return undefined
  try {
    return JSON.parse(content.slice(start + memoryMarker.length, end))
  } catch {
    return undefined
  }
}

const isStoreScope = (scope) => isPlainObject(scope) && (scope.kind === 'shared' || (scope.kind === 'project' && typeof scope.repositoryIdentity === 'string'))
const isTransitionList = (transitions) => Array.isArray(transitions) && transitions.length > 0 && transitions.every((transition) => isPlainObject(transition) && typeof transition.source === 'string')
const isStoreRecord = (guidance) => isPlainObject(guidance)
  && matches(fieldGuideIdPattern, guidance.id) && matches(fingerprintPattern, guidance.fingerprint)
  && isStoreScope(guidance.scope) && isSubject(guidance.subjectKey)
  && typeof guidance.learning === 'string' && guidance.learning !== '' && guideStates.includes(guidance.status)
  && isTransitionList(guidance.transitions) && matches(/^\d{4}-\d{2}-\d{2}T/u, guidance.createdAt) && isDay(guidance.createdAt.slice(0, 10))

const isAnnotationRecord = (record) => isPlainObject(record)
  && ['triggers', 'confirmations', 'acknowledged'].every((key) => Array.isArray(record[key]))
  && record.confirmations.every(isPlainObject) && record.triggers.every((entry) => isPlainObject(entry) && isSubject(entry.trigger))

// The annotation records by fingerprint: none without the file, undefined when it is not Field Guide's.
const readAnnotations = (path) => {
  const file = readStoreFile(path)
  if (file === null) return {}
  if (file.problem) return undefined
  let annotations
  try {
    annotations = JSON.parse(file.text)
  } catch {
    return undefined
  }
  const valid = isPlainObject(annotations) && annotations.schemaVersion === 1 && isPlainObject(annotations.records)
    && Object.values(annotations.records).every(isAnnotationRecord)
  return valid ? annotations.records : undefined
}

// An annotation entry counts until the record acknowledges its ID.
const outstanding = ({ annotation, key }) => (annotation === undefined ? [] : annotation[key].filter(({ id }) => !annotation.acknowledged.includes(id)))

const storeRecordOf = ({ guidance, annotation }) => ({
  id: guidance.id,
  fingerprint: guidance.fingerprint,
  scope: guidance.scope.kind,
  identity: guidance.scope.repositoryIdentity ?? null,
  subject: guidance.subjectKey,
  text: guidance.learning,
  state: guidance.status,
  // The first transition's source is `user` for an explicit capture.
  origin: guidance.transitions[0].source === 'user' ? 'explicit' : 'inferred',
  created: guidance.createdAt.slice(0, 10),
  triggers: unique(outstanding({ annotation, key: 'triggers' }).map(({ trigger }) => trigger)).sort(),
  // Confirmations are this machine's authority and never migrate; this only counts them.
  confirmed: outstanding({ annotation, key: 'confirmations' }).length > 0,
})

/**
 * Reads the Field Guide store in `guideRoot`: null when it has no `memory.md`, `{ problem }` when
 * the files are not Field Guide's shape, else `{ records }`. A problem quotes nothing from the files.
 */
export const readFieldGuideStore = (guideRoot) => {
  const rootProblem = storeRootProblem(guideRoot)
  if (rootProblem) return { problem: rootProblem }
  const memoryFile = readStoreFile(join(guideRoot, 'memory.md'))
  if (memoryFile === null) {
    const side = storeSideFiles.find((name) => { try { lstatSync(join(guideRoot, name)); return true } catch { return false } })
    return side ? { problem: `the Field Guide store ${guideRoot} is incomplete: it holds ${side} but no memory.md` } : null
  }
  if (memoryFile.problem) return { problem: `memory.md is ${memoryFile.problem}, and this command reads only a regular file` }
  const memory = memoryBlockOf(memoryFile.text)
  const valid = isPlainObject(memory) && Array.isArray(memory.guidance) && memory.guidance.every(isStoreRecord)
    && unique(memory.guidance.map(({ id }) => id)).length === memory.guidance.length
  if (!valid) return notAStore
  const annotations = readAnnotations(join(guideRoot, 'annotations.json'))
  if (annotations === undefined) return { problem: 'annotations.json is not Field Guide\'s annotations' }
  return { records: memory.guidance.map((guidance) => storeRecordOf({ guidance, annotation: annotations[guidance.fingerprint] })) }
}

/** The store digest: the SHA-256 of `<id>\t<fingerprint>\t<state>` of every record, sorted, joined by a newline. */
export const storeDigest = (records) => hex(records.map(({ id, fingerprint, state }) => `${id}\t${fingerprint}\t${state}`).sort().join('\n'))

/**
 * How the store differs from the manifest of the last collect: `added`, its records the manifest
 * does not hold, and `changed`, `{id, from, to}` for each ID whose state changed or that is gone
 * (`to` null).
 */
export const storeChanges = ({ manifest, records }) => {
  const known = new Set(manifest.records.map(({ id }) => id))
  const current = new Map(records.map((record) => [record.id, record.state]))
  return {
    added: records.filter(({ id }) => !known.has(id)),
    changed: manifest.records.filter(({ id, state }) => current.get(id) !== state).map(({ id, state }) => ({ id, from: state, to: current.get(id) ?? null })),
  }
}

// Field Guide's repository identity of a github.com checkout: `remote:github.com/<owner>/<repo>`.
const githubIdentity = /^remote:(github\.com\/[^/]+\/[^/]+)$/u

// `{ repo }`, the lowercase repo of a project record that may leave this machine, or `{ held }`.
const projectPlace = ({ identity, allowlisted }) => {
  const github = githubIdentity.exec(identity)?.[1]
  if (github === undefined) return { held: 'not-github' }
  const repo = allowlisted(github)
  if (repo === null) return { held: 'off-allowlist' }
  return guideRepoRefusal(repo) === null ? { repo: repo.toLowerCase() } : { held: 'no-channel' }
}

/**
 * Where a record goes on the personal path: `{ held }`, a fixed class word that quotes nothing, or
 * the bundle, with `{ repo }` for a project record. `allowlisted` takes `github.com/<owner>/<repo>`
 * and returns `<owner>/<repo>` when the owner is on the allowlist, else null.
 */
export const personalPlace = ({ record, allowlisted, guardReason }) => {
  const place = record.scope === 'project' ? projectPlace({ identity: record.identity, allowlisted }) : {}
  if (place.held) return place
  if (isTooLong(record)) return { held: 'too-long' }
  return textStrings(record).some((text) => guardReason(text) !== null) ? { held: 'guard' } : place
}

const indexKey = ({ id, fingerprint }) => `${id} ${fingerprint}`

/** Whether the host's bundle index holds a record, by its ID and fingerprint: the first collect's index. */
export const inHostIndex = (index) => {
  const held = new Set(index.map(indexKey))
  return (record) => held.has(indexKey(record))
}

/**
 * The work path's first two steps (plan §4) over this machine's shared records: `indexed`, those
 * the host already holds (`onHost`), and `candidates`, every other one that passes the guard, the
 * work guard, and the term list over its text, subject, and triggers. With no usable term list
 * (`terms` null) no record is a candidate. Project records stay here. Only a `late` collect keeps
 * an oversized record it holds out of `indexed`; a first collect places it as release 3 did.
 */
export const workCandidates = ({ records, onHost, terms, guardReason, late = false }) => {
  const shared = records.filter((record) => record.scope === 'shared')
  const passes = (record) => terms !== null && !isTooLong(record) && laneTextRefusal({ strings: textStrings(record), terms, guardReason }) === null
  return {
    indexed: shared.filter((record) => onHost(record) && !(late && isTooLong(record))),
    candidates: shared.filter((record) => !onHost(record) && passes(record)),
  }
}

/** Whether a record's text is too long for a bundle: it stays on its machine as `held:too-long`. */
export const isTooLong = (record) => record.text.length > maxBundleText

/**
 * The work path's last step: the records whose every string passes the guard, the work guard, and
 * the term list once more (`terms` null checks the guards alone). A record that fails stays here.
 */
export const workFinal = ({ records, terms, guardReason }) => records.filter((record) => laneTextRefusal({ strings: textStrings(record), terms: terms ?? [], guardReason }) === null)

/** The 0-based lines an answer chooses (`all`, `none`, empty for none, or `1,3-5`), or null when it is not one. */
export const chosenLines = ({ answer, count }) => {
  const text = answer.trim().toLowerCase()
  if (text === '' || text === 'none') return []
  if (text === 'all') return [...Array(count).keys()]
  const chosen = new Set()
  for (const part of text.split(',')) {
    const [, from, to = from] = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/u.exec(part) ?? []
    if (from === undefined || Number(from) < 1 || Number(to) > count || Number(from) > Number(to)) return null
    for (let line = Number(from); line <= Number(to); line += 1) chosen.add(line - 1)
  }
  return [...chosen].sort((left, right) => left - right)
}

/** A store record as its bundle holds it: `repo` only on a project record. */
export const bundleRecordOf = ({ record: { id, fingerprint, scope, subject, text, state, origin, created, triggers }, repo }) => ({
  id, fingerprint, scope, subject, text, state, origin, created, triggers, ...(repo === undefined ? {} : { repo }),
})

/**
 * This machine's bundle: `{schema: 1, machine, digest, records, index}`, where `records` are
 * `{record, repo?}` from the store and `index` lists the ID and fingerprint of each, and of nothing else.
 */
export const bundleOf = ({ machine, digest, records }) => ({
  schema: 1,
  machine,
  digest,
  records: records.map(bundleRecordOf),
  index: records.map(({ record: { id, fingerprint } }) => ({ id, fingerprint })),
})

// Items: the records of every bundle that plan the same learning in the same channel. Field
// Guide's ID hashes the scope, subject, and normalized learning, so two records that share an ID
// also share a `migratedRid`, and grouping by channel and rid joins them too.
const stateRank = (state) => ({ active: 0, candidate: 1 })[state] ?? 2
// The strongest state: active, then candidate, then the first retired one.
const strongest = (states) => [...states].sort((left, right) => stateRank(left) - stateRank(right))[0]
const isRetired = (state) => stateRank(state) === 2

const addToItem = ({ items, machine, record }) => {
  const { channel, rid } = migratedRid(record)
  const key = `${channel} ${rid}`
  if (!items.has(key)) items.set(key, { channel, rid, scope: record.scope, repo: record.repo, subject: record.subject, records: [], variants: new Map() })
  const item = items.get(key)
  item.records.push(record)
  item.variants.set(record.text, unique([...(item.variants.get(record.text) ?? []), machine]))
}

const finishItem = ({ records, variants, ...place }) => {
  const [text] = variants.keys()
  return {
    ...place,
    sources: unique(records.map(({ id }) => id)).sort(),
    variants: [...variants].map(([variant, machines]) => ({ text: variant, machines })),
    state: strongest(records.map(({ state }) => state)),
    origin: records.some(({ origin }) => origin === 'explicit') ? 'explicit' : 'inferred',
    created: records.map(({ created }) => created).sort()[0],
    triggers: unique(records.flatMap(({ triggers }) => triggers)).sort(),
    // The kept text is the first machine's wording, so the host's wins.
    text,
    over: text.length > maxGuideText,
  }
}

const byPlace = (left, right) => left.channel.localeCompare(right.channel) || left.subject.localeCompare(right.subject) || left.rid.localeCompare(right.rid)

/**
 * The first source ID that two bundle records give different learnings (another channel, rid, or
 * fingerprint), or null. Field Guide's ID hashes the learning, so only a damaged or forged bundle
 * does this; variants of one learning share the rid and pass.
 */
export const sourceConflict = (bundles) => {
  const seen = new Map()
  for (const { machine, records } of bundles) {
    for (const record of records) {
      const { channel, rid } = migratedRid(record)
      const learning = `${channel} ${rid} ${record.fingerprint}`
      const earlier = seen.get(record.id) ?? { learning, machine }
      if (earlier.learning !== learning) return `source ${record.id} plans different learnings in ${earlier.machine} and ${machine}`
      seen.set(record.id, earlier)
    }
  }
  return null
}

/**
 * The plan's items from `bundles` in the `--machines` order: each item holds its channel, rid,
 * scope, repo, subject, sources (Field Guide IDs), variants (each raw text with its machines), the
 * strongest state, origin (`explicit` if any source is), the earliest `created`, the triggers'
 * union, the kept text, and `over` when that text is over 400 characters.
 */
export const itemsOf = (bundles) => {
  const items = new Map()
  for (const { machine, records } of bundles) {
    for (const record of [...records].sort(byId)) addToItem({ items, machine, record })
  }
  return [...items.values()].map(finishItem).sort(byPlace)
}

// The plan file (plan §2): `{schema: 1, outputs}`, one output per line of the preview, numbered from 1.
const outputShapes = {
  keep: { required: ['sources'], optional: ['edit'] },
  rewrite: { required: ['sources', 'text'], optional: ['edit', 'reject'] },
  merge: { required: ['sources', 'subject', 'text'], optional: ['edit', 'reject'] },
  retire: { required: ['sources'], optional: [] },
  ask: { required: ['a', 'b', 'side'], optional: [] },
}
// A source is named by its Field Guide ID, so no refusal ever prints other text from the plan.
const isSourceList = (value) => Array.isArray(value) && value.length > 0 && value.every((id) => matches(fieldGuideIdPattern, id)) && unique(value).length === value.length
const valueChecks = {
  sources: [isSourceList, 'a list of distinct Field Guide IDs'],
  a: [isSourceList, 'a list of distinct Field Guide IDs'],
  b: [isSourceList, 'a list of distinct Field Guide IDs'],
  text: [(value) => typeof value === 'string', 'a string'],
  edit: [(value) => typeof value === 'string', 'a string'],
  subject: [isSubject, 'a subject key'],
  reject: [(value) => typeof value === 'boolean', 'true or false'],
  side: [(value) => value === 'a' || value === 'b', 'a or b'],
}

const outputShapeProblem = (output, line) => {
  if (!isPlainObject(output) || !Object.hasOwn(outputShapes, output.action)) return `line ${line}: action must be one of ${Object.keys(outputShapes).join(', ')}`
  const { required, optional } = outputShapes[output.action]
  if (Object.hasOwn(output, 'state')) return `line ${line}: an output's state comes from its sources, so an active source stays active: remove state`
  // An unknown key is not printed: it is text from the plan file.
  if (Object.keys(output).some((key) => key !== 'action' && !required.includes(key) && !optional.includes(key))) return `line ${line}: a ${output.action} takes only ${['action', ...required, ...optional].join(', ')}`
  if (output.action === 'ask' && !Object.hasOwn(output, 'side')) return `line ${line}: the ask has no answer: set side to a or b`
  const missing = required.find((key) => !Object.hasOwn(output, key))
  if (missing) return `line ${line}: a ${output.action} needs ${missing}`
  const wrong = Object.keys(output).find((key) => key !== 'action' && !valueChecks[key][0](output[key]))
  return wrong ? `line ${line}: ${wrong} must be ${valueChecks[wrong][1]}` : null
}

const planShapeProblem = (plan) => {
  if (!hasExactly(plan, ['schema', 'outputs']) || plan.schema !== 1 || !Array.isArray(plan.outputs)) return 'the plan is not {"schema": 1, "outputs": [...]}'
  return plan.outputs.map((output, index) => outputShapeProblem(output, index + 1)).find(Boolean) ?? null
}

const sourcesOf = (output) => (output.action === 'ask' ? [...output.a, ...output.b] : output.sources)
// The source lists an output must name whole items in: each side of an ask, else its sources.
const groupsOf = (output) => (output.action === 'ask' ? [output.a, output.b] : [output.sources])
const itemsIn = ({ ids, itemOf }) => unique(ids.map((id) => itemOf.get(id)))

// One output's check: each returns a reason, or null. `line` is the output's preview line.
const outputChecks = [
  ({ output, line, itemOf }) => {
    const unknown = sourcesOf(output).find((id) => !itemOf.has(id))
    return unknown ? `line ${line}: source ${unknown} is in no bundle` : null
  },
  ({ output, line, itemOf }) => {
    const partial = groupsOf(output).flatMap((ids) => itemsIn({ ids, itemOf }).filter((item) => !item.sources.every((id) => ids.includes(id))))[0]
    return partial ? `line ${line}: names part of item ${partial.rid}: name all its sources together` : null
  },
  ({ output, line, itemOf }) => {
    const retired = itemsIn({ ids: sourcesOf(output), itemOf }).find((item) => isRetired(item.state))
    return retired && output.action !== 'retire' ? `line ${line}: item ${retired.rid} is already retired, so only retire takes it` : null
  },
  ({ output, line, itemOf }) => {
    const items = itemsIn({ ids: sourcesOf(output), itemOf })
    if (output.action === 'keep' && (items.length > 1 || items[0].over)) return `line ${line}: a keep takes one item of at most ${maxGuideText} characters: rewrite or merge it`
    if (output.action === 'rewrite' && items.length > 1) return `line ${line}: a rewrite takes one item: merge several`
    const chosen = output.action === 'ask' ? itemsIn({ ids: output[output.side], itemOf }) : []
    return chosen.some(({ over }) => over) ? `line ${line}: the chosen side holds an item over ${maxGuideText} characters: rewrite it` : null
  },
  ({ output, line, itemOf }) => (output.action !== 'retire' && unique(itemsIn({ ids: sourcesOf(output), itemOf }).map(({ channel }) => channel)).length > 1
    ? `line ${line}: its sources are in more than one channel` : null),
  ({ output, line, guardReason }) => {
    const refused = ['text', 'edit'].filter((key) => typeof output[key] === 'string').map((key) => [key, captureTextRefusal(output[key], guardReason)]).find(([, reason]) => reason)
    return refused ? `line ${line}: the ${refused[0]} is refused: ${refused[1]}` : null
  },
]

// The first check that refuses an output. The checks run in order, since a later one reads the
// items an earlier one proved exist.
const outputProblem = (context) => {
  for (const check of outputChecks) {
    const problem = check(context)
    if (problem) return problem
  }
  return null
}

// Every source of every item is named by exactly one output.
const coverageProblem = ({ outputs, items }) => {
  const named = new Map()
  for (const [index, output] of outputs.entries()) {
    for (const id of sourcesOf(output)) {
      if (named.has(id)) return `source ${id} is named twice, on lines ${named.get(id)} and ${index + 1}`
      named.set(id, index + 1)
    }
  }
  const unnamed = items.flatMap(({ sources }) => sources).find((id) => !named.has(id))
  return unnamed ? `source ${unnamed} is named by no output` : null
}

/** The record an item imports as it is: a kept item, or one a rejected output or an ask's chosen side keeps. */
const resolvedRecord = ({ line, channel, rid, text, subject, items }) => ({
  line,
  channel,
  rid,
  text,
  labels: {
    ...recordLabels({
      rid,
      subject,
      state: strongest(items.map(({ state }) => state)),
      origin: items.some(({ origin }) => origin === 'explicit') ? 'explicit' : 'inferred',
      created: items.map(({ created }) => created).sort()[0],
      triggers: unique(items.flatMap(({ triggers }) => triggers)).sort(),
    }),
    ...Object.fromEntries(unique(items.flatMap(({ sources }) => sources)).sort().map((id, index) => [`mig.${index + 1}`, id])),
  },
})

const keptRecord = ({ item, line, text = item.text }) => resolvedRecord({ line, channel: item.channel, rid: item.rid, text, subject: item.subject, items: [item] })

// A rewrite or merge: the rid of its planned text in its items' channel, and the edited text if any.
const plannedRecord = ({ output, line, items }) => {
  const [{ scope, repo }] = items
  const subject = output.subject ?? items[0].subject
  const { channel, rid } = migratedRid({ scope, repo, subject, text: output.text })
  return resolvedRecord({ line, channel, rid, text: output.edit ?? output.text, subject, items })
}

const listed = ({ ids, line }) => ids.map((id) => ({ line, id }))

// Each action's records, and the sources it adds to the source list. A rejected rewrite or merge
// imports each item unchanged, as a keep; an item over 400 cannot be, so its sources are listed.
const resolvers = {
  keep: ({ output, line, items }) => ({ records: [keptRecord({ item: items[0], line, text: output.edit ?? items[0].text })], listed: [] }),
  retire: ({ output, line }) => ({ records: [], listed: listed({ ids: output.sources, line }) }),
  ask: ({ output, line, itemOf }) => ({
    records: itemsIn({ ids: output[output.side], itemOf }).map((item) => keptRecord({ item, line })),
    listed: listed({ ids: output[output.side === 'a' ? 'b' : 'a'], line }),
  }),
  planned: ({ output, line, items }) => (output.reject
    ? { records: items.filter(({ over }) => !over).map((item) => keptRecord({ item, line })), listed: listed({ ids: items.filter(({ over }) => over).flatMap(({ sources }) => sources), line }) }
    : { records: [plannedRecord({ output, line, items })], listed: [] }),
}

/**
 * Resolves a valid plan against its items: `records`, each with the `line` of its output, its
 * channel, rid, text, and labels (`mig.<n>` the sorted source IDs), and `listed`, each source the
 * plan retires with its line.
 */
export const resolvePlan = ({ plan, items }) => {
  const itemOf = new Map(items.flatMap((item) => item.sources.map((id) => [id, item])))
  const resolved = plan.outputs.map((output, index) => {
    const resolve = resolvers[output.action] ?? resolvers.planned
    return resolve({ output, line: index + 1, items: itemsIn({ ids: sourcesOf(output), itemOf }), itemOf })
  })
  return { records: resolved.flatMap(({ records }) => records), listed: resolved.flatMap(({ listed: ids }) => ids) }
}

// The checks a capture makes, on what the plan would post: each record's final text, and its subject
// against the guard. A refusal names the line and the rule, never the text.
const resolvedProblem = ({ records, guardReason }) => {
  for (const { line, text, labels } of records) {
    if (!isGuideRecordLabels(labels)) return `line ${line}: the record would carry labels a guidance record cannot, such as a trigger key over 64 characters`
    const textReason = captureTextRefusal(text, guardReason)
    if (textReason) return `line ${line}: the record is refused: ${textReason}`
    const subjectReason = guardReason(labels.subject)
    if (subjectReason) return `line ${line}: the subject is refused: ${subjectReason}`
  }
  return null
}

// guide.json `migration.collisions`: two outputs that plan the same rid.
const collisionProblem = (records) => {
  const lines = new Map()
  for (const { rid, line } of records) {
    if (lines.has(rid)) return `lines ${lines.get(rid)} and ${line} plan the same learning (${rid}): merge them in the preview`
    lines.set(rid, line)
  }
  return null
}

/**
 * Why `plan` cannot be frozen against `items`, or null. Each reason names lines or IDs, never a
 * record's text: the plan's shape; a source in no bundle; one no output names, or one named twice;
 * an output that names part of an item; a non-retire output on a retired item; a keep of several
 * items or of one over 400; a rewrite of several; an ask whose chosen side is over 400; an output
 * across channels; a text or edit a capture refuses; and two outputs that plan one rid.
 */
export const planProblem = ({ plan, items, guardReason }) => {
  const shape = planShapeProblem(plan)
  if (shape) return shape
  const itemOf = new Map(items.flatMap((item) => item.sources.map((id) => [id, item])))
  const problem = plan.outputs.map((output, index) => outputProblem({ output, line: index + 1, itemOf, guardReason })).find(Boolean) ?? coverageProblem({ outputs: plan.outputs, items })
  if (problem) return problem
  const { records } = resolvePlan({ plan, items })
  return resolvedProblem({ records, guardReason }) ?? collisionProblem(records)
}

// JSON with every object's keys sorted, so the hash does not depend on key order.
const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical)
  return isPlainObject(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value
}

/**
 * H, a frozen plan's hash: the SHA-256 of the canonical JSON of `[1, kind, bundles, outputs,
 * records, list]`. It binds the user's decisions (`outputs`, the plan file's) and what `apply`
 * posts and lists, so each edit, reject, or answer gives a new one, even one that posts the same.
 */
export const planHash = ({ kind, bundles, outputs, records, list }) => hex(JSON.stringify(canonical([1, kind, bundles, outputs, records, list])))

/**
 * The count of each state against its cap, per channel: `guide/global` against `caps.global`, and
 * each project channel against `caps.project`. `entries` are `{channel, state}`; retired ones do not count.
 */
export const capCounts = ({ entries, caps }) => unique([globalChannel, ...entries.map(({ channel }) => channel)]).flatMap((channel) => ['active', 'candidate'].map((state) => {
  const count = entries.filter((entry) => entry.channel === channel && entry.state === state).length
  const cap = caps[channel === globalChannel ? 'global' : 'project'][state]
  return { channel, state, count, cap, over: count > cap }
}))

/** One line per count: `<channel>  <state> <count>/<cap>`, and `OVER` when it exceeds the cap. */
export const capLines = (counts) => counts.map(({ channel, state, count, cap, over }) => `${channel}  ${state} ${count}/${cap}${over ? '  OVER' : ''}`)

const actionWord = (output) => {
  if (output.action === 'ask') return `ask (${output.side})`
  return output.reject ? `${output.action} (rejected)` : output.action
}

/**
 * The preview of a frozen plan: one numbered line per record (its output's line), one per output
 * that posts nothing, one per listed source, the counts against the caps, the source list's
 * digest, and H. `show` makes a text safe on one line.
 */
export const previewLines = ({ plan, resolved, frozen, caps, show }) => [
  ...plan.outputs.flatMap((output, index) => {
    const records = resolved.records.filter(({ line }) => line === index + 1)
    if (records.length === 0) return [`${index + 1}  ${actionWord(output)}  posts no record`]
    return records.map(({ rid, channel, text, labels }) => `${index + 1}  ${actionWord(output)}  ${rid}  ${channel}  ${labels.state}  ${labels.subject}  ${show(text)}`)
  }),
  ...resolved.listed.map(({ line, id }) => `${line}  list  ${id}`),
  ...capLines(capCounts({ entries: resolved.records.map(({ channel, labels }) => ({ channel, state: labels.state })), caps })),
  `source list: ${frozen.list.length} ID(s), digest ${sourceListDigest(frozen.list)}`,
  `plan ${frozen.hash}`,
]

// Apply (R3.4b). The board is read live, as `board` here: `records`, every guidance root of every
// state (`{channel, rid, labels}`), and `listed`, the source list's IDs.

/**
 * What the board already holds of the migration, as a late plan and a work machine's late collect
 * read it: `mapped`, every Field Guide ID in a `mig.<n>` label; `listed`, the source list; and
 * `standing`, each record's channel and rid.
 */
export const boardIndexOf = ({ records, listed }) => ({
  mapped: new Set(records.flatMap(({ labels }) => Object.entries(labels).filter(([key]) => key.startsWith('mig.')).map(([, id]) => id))),
  listed: new Set(listed),
  standing: new Set(records.map(({ channel, rid }) => `${channel} ${rid}`)),
})

/**
 * Whether the board already holds a shared record of this machine, for a work machine's late
 * collect: its ID on the source list, which only the service account writes, or its learning
 * standing in `guide/global`. A `mig.<n>` label alone is no evidence: the tailnet login can write
 * one on any guidance record, so a record it names still needs the user's approval.
 */
export const onBoard = (index) => (record) => index.listed.has(record.id)
  || index.standing.has(`${globalChannel} ${migratedRid({ scope: 'shared', subject: record.subject, text: record.text }).rid}`)

/** H of a late plan: the SHA-256 of `[1, "late", <SHA-256 of the bundle file>]`. */
export const lateHash = (bundleText) => hex(JSON.stringify([1, 'late', hex(bundleText)]))

const planKeys = ['schema', 'kind', 'hash', 'bundles', 'outputs', 'records', 'list']
const frozenRecordKeys = ['line', 'channel', 'rid', 'text', 'labels']

// The checks of a frozen record after its shape, in order. Each refusal names the record's line.
const frozenRecordChecks = [
  [({ record, allowlist }) => isAllowlisted({ channel: record.channel, allowlist }), "is for a channel whose owner is not on this machine's allowlist"],
  [({ record }) => isGuideRecordLabels(record.labels) && record.labels.rid === record.rid && typeof record.text === 'string', "carries labels that are not a guidance record's"],
  [({ record: { labels } }) => ['active', 'candidate'].includes(labels.state) && (labels.state === 'active' ? labels.act === '1' : labels.act === undefined), 'is not a new active or candidate record'],
  [({ record, guardReason }) => !captureTextRefusal(record.text, guardReason) && [record.labels.subject, ...Object.keys(record.labels).filter((key) => key.startsWith('trigger.')).map((key) => key.slice('trigger.'.length))].every((slug) => guardReason(slug) === null), 'holds text a capture refuses'],
]

// Why a frozen record cannot be posted, or null: its shape, its channel, its labels and state, or
// its text, subject, or a trigger.
const frozenRecordProblem = ({ record, guardReason, allowlist }) => {
  if (!hasExactly(record, frozenRecordKeys) || !Number.isSafeInteger(record.line) || !isGuideChannel(record.channel)) return 'holds a record that is not the frozen shape'
  const failed = frozenRecordChecks.find(([passes]) => !passes({ record, guardReason, allowlist }))
  return failed ? `holds a record that ${failed[1]} (line ${record.line})` : null
}

const normalPlanProblem = ({ frozen, guardReason, allowlist }) => {
  if (!hasExactly(frozen, planKeys) || !Array.isArray(frozen.records) || !Array.isArray(frozen.list) || !frozen.list.every((id) => matches(fieldGuideIdPattern, id))) return 'is not a frozen plan'
  if (planHash(frozen) !== frozen.hash) return 'does not hash to its plan hash: it changed after plan --from'
  return frozen.records.map((record) => frozenRecordProblem({ record, guardReason, allowlist })).find(Boolean) ?? collisionProblem(frozen.records)
}

const latePlanProblem = ({ frozen, guardReason, allowlist }) => {
  if (!hasExactly(frozen, ['schema', 'kind', 'hash', 'bundle']) || typeof frozen.bundle !== 'string') return 'is not a frozen late plan'
  if (lateHash(frozen.bundle) !== frozen.hash) return 'does not hash to its plan hash: it changed after plan --late'
  let bundle
  try {
    bundle = JSON.parse(frozen.bundle)
  } catch {
    return 'holds a bundle that is not JSON'
  }
  return hostBundleProblem({ bundle, guardReason, allowlist })
}

/**
 * Why a frozen plan file cannot be applied as `hash`, or null: its kind, its shape, a hash that
 * does not recompute, or a record that the client would refuse; for a normal plan also two records
 * with one rid (guide.json `migration.collisions`), checked again before the claim.
 */
export const frozenPlanProblem = ({ frozen, hash, guardReason, allowlist }) => {
  if (!isPlainObject(frozen) || frozen.schema !== 1 || frozen.hash !== hash) return 'is not the frozen plan of this hash'
  if (frozen.kind === 'late') return latePlanProblem({ frozen, guardReason, allowlist })
  return frozen.kind === 'plan' ? normalPlanProblem({ frozen, guardReason, allowlist }) : 'is not a frozen plan'
}

/**
 * The channels and states over their caps once the board's records and the plan's are counted,
 * for each channel and state the plan adds a record to. A plan record whose rid already stands
 * counts once and adds nothing, so a resumed apply does not count its own posts twice.
 */
export const capOverflows = ({ records, board, caps }) => {
  const standing = new Set(board.records.map(({ channel, rid }) => `${channel} ${rid}`))
  const added = records.filter(({ channel, rid }) => !standing.has(`${channel} ${rid}`)).map(({ channel, labels }) => ({ channel, state: labels.state }))
  const entries = [...board.records.map(({ channel, labels }) => ({ channel, state: labels.state })), ...added]
  const touched = new Set(added.map(({ channel, state }) => `${channel} ${state}`))
  return capCounts({ entries, caps }).filter(({ channel, state, over }) => over && touched.has(`${channel} ${state}`))
}

/**
 * The plan records whose rid already stands on the board without every Field Guide ID the record
 * maps (`mig.<n>`): adopting that record would leave those sources unmapped.
 */
export const unmappedStanding = ({ records, board }) => {
  const standing = new Map(board.records.map((record) => [`${record.channel} ${record.rid}`, record]))
  return records.filter((record) => {
    const held = standing.get(`${record.channel} ${record.rid}`)
    return held !== undefined && !carriesSources({ held, record })
  })
}

/** Whether the standing record `held` maps every Field Guide ID that `record` maps. */
export const carriesSources = ({ held, record }) => {
  const mapped = new Set(Object.entries(held.labels).filter(([key]) => key.startsWith('mig.')).map(([, id]) => id))
  return Object.entries(record.labels).filter(([key]) => key.startsWith('mig.')).every(([, id]) => mapped.has(id))
}

const countOf = ({ counts, channel, state }) => counts.get(`${channel} ${state}`) ?? 0

// The rows of the late table (plan §1), in order: the first whose test holds decides the record.
// A row with `list` adds the record to the plan's source list; `post` posts it.
const lateRows = [
  { test: ({ record, index }) => index.mapped.has(record.id), outcome: 'mapped' },
  { test: ({ record }) => isRetired(record.state), outcome: 'listed', list: true },
  { test: ({ record, index }) => index.listed.has(record.id), outcome: 'retired' },
  { test: ({ planned, index }) => index.standing.has(`${planned.channel} ${planned.rid}`), outcome: 'same learning' },
  { test: ({ record }) => record.text.length > maxGuideText, outcome: 'over 400' },
  { test: ({ record, guardReason }) => captureTextRefusal(record.text, guardReason) !== null, outcome: 'refused' },
  { test: ({ record, planned, counts, caps }) => countOf({ counts, channel: planned.channel, state: record.state }) >= caps[planned.channel === globalChannel ? 'global' : 'project'][record.state], outcome: 'at its cap' },
  { test: () => true, outcome: 'posted', post: true },
]

// The record a late plan posts for the bundle record at `position` in ID order, with `mig.1=<id>`.
const latePost = ({ record, position, planned = migratedRid(record) }) => {
  const labels = { ...recordLabels({ rid: planned.rid, subject: record.subject, state: record.state, origin: record.origin, created: record.created, triggers: record.triggers }), 'mig.1': record.id }
  return { line: position + 1, channel: planned.channel, rid: planned.rid, text: record.text, labels }
}

/**
 * Every record a late bundle could post, as `resolveLate` would post it, whatever the board holds:
 * a resumed apply finds the records its receipt binds among them. A record Board cannot name stays
 * out.
 */
export const latePosts = (bundle) => [...bundle.records].sort(byId).flatMap((record, position) => {
  const planned = migratedRid(record)
  return planned.refused === undefined ? [latePost({ record, position, planned })] : []
})

/**
 * Resolves a late bundle against the board as it is under the claim (plan §1, late bundle): each
 * record, in ID order, is mapped, listed, skipped as retired or as the same learning, kept on its
 * machine (over 400, refused, or at its cap), or posted with `mig.1=<id>`. The source list is the
 * retired records not mapped, so a rerun lists the same IDs. Returns `{records, list, outcomes}`.
 */
export const resolveLate = ({ bundle, board, caps, guardReason }) => {
  const index = boardIndexOf(board)
  const counts = new Map()
  for (const { channel, labels } of board.records) counts.set(`${channel} ${labels.state}`, countOf({ counts, channel, state: labels.state }) + 1)
  const records = []
  const list = []
  const outcomes = []
  for (const [position, record] of [...bundle.records].sort(byId).entries()) {
    const planned = migratedRid(record)
    const row = lateRows.find(({ test }) => test({ record, planned, index, counts, caps, guardReason }))
    outcomes.push({ id: record.id, outcome: row.outcome })
    if (row.list) list.push(record.id)
    if (!row.post) continue
    records.push(latePost({ record, position, planned }))
    // A later record of this bundle that plans the same learning, or fills the same slot, sees this one.
    index.standing.add(`${planned.channel} ${planned.rid}`)
    counts.set(`${planned.channel} ${record.state}`, countOf({ counts, channel: planned.channel, state: record.state }) + 1)
  }
  return { records, list, outcomes }
}

// Migrate local (R3.4c). Each machine checks that the board holds its store's records, keeps the
// rest in `local/guide/`, and switches its guidance to devchat. What the board holds is what the
// complete receipts in `sys` say, checked by their digests; guide labels and the shared source list
// never count (guide.json `migration.receipt.parts`).

// The lowercase `<owner>/<repo>` of a project record's github.com identity, or null.
const storeRepoOf = (record) => {
  const repo = githubIdentity.exec(record.identity ?? '')?.[1].slice('github.com/'.length).toLowerCase()
  return isGithubRepo(repo) ? repo : null
}

const isRecordRid = (value) => /^g-[0-9a-f]{32}$/u.test(value)

/**
 * A complete receipt's parts, checked against its labels: `{ plan, sources, lines }`, where
 * `sources` holds the plan's own source IDs (each one it retired or rejected) and `lines` its
 * records lines as `{ channel, rid, state, sources }`, or `{ problem }`, a fixed reason. `replies`
 * are the receipt's replies by its own author, not deleted.
 */
export const receiptPartsOf = ({ labels, replies }) => {
  const sources = replies.filter((reply) => reply.labels?.part === 'source').map(({ text }) => text)
  const records = replies.filter((reply) => reply.labels?.part === 'record')
  const byLine = new Map(records.map((reply) => [reply.labels.line, reply.text]))
  const lines = Array.from({ length: byLine.size }, (_, index) => byLine.get(String(index + 1)))
  if (byLine.size !== records.length || lines.some((line) => typeof line !== 'string') || !sources.every((id) => matches(fieldGuideIdPattern, id))) {
    return { problem: 'holds parts that are not one source ID or one numbered records line each' }
  }
  // The records file the lines rebuild: joined by newlines, with a final one or without (a file bound by hand may lack it).
  const joined = lines.join('\n')
  if (sourceListDigest(sources) !== labels.digest || ![`${joined}${lines.length > 0 ? '\n' : ''}`, joined].some((text) => hex(text) === labels.records)) {
    return { problem: 'is complete, but its parts do not rebuild its digests' }
  }
  const parsed = lines.map((line) => {
    const [channel, rid, state, ...mapped] = line.split(' ')
    const valid = isGuideChannel(channel) && isRecordRid(rid) && ['active', 'candidate'].includes(state) && mapped.length > 0 && mapped.every((id) => matches(fieldGuideIdPattern, id))
    return valid ? { channel, rid, state, sources: mapped } : null
  })
  if (parsed.includes(null)) return { problem: 'holds a records line that is not <channel> <rid> <state> <source>...' }
  return { plan: labels.plan, sources: new Set(sources), lines: parsed }
}

/**
 * Whether the board covers a store record's ID (plan §1 `migrate local`, step 5), from the complete
 * plans' parts: a plan retired it, or maps it in a records line whose channel this machine pulls
 * (`pulledHere`) and whose rid stands there (`records`, the board's records, any state). Anything
 * else is this machine's to keep.
 */
export const coverageOf = ({ plans, records, pulledHere }) => {
  const retired = new Set(plans.flatMap(({ sources }) => [...sources]))
  const standing = new Set(records.map(({ channel, rid }) => `${channel} ${rid}`))
  const mapped = new Set(plans.flatMap(({ lines }) => lines)
    .filter(({ channel, rid }) => pulledHere(channel) && standing.has(`${channel} ${rid}`)).flatMap(({ sources }) => sources))
  return (id) => retired.has(id) || mapped.has(id)
}

/** The channels the complete plans' records lines name that this machine pulls: the only guidance channels `migrate local` reads. */
export const receiptChannels = ({ plans, pulledHere }) => unique(plans.flatMap(({ lines }) => lines.map(({ channel }) => channel))).filter(pulledHere)

/**
 * Where an active or candidate record the board does not cover goes on this machine:
 * `{ record }`, the `local/guide/` record (with `mig.1=<its ID>`), or `{ held }`, a fixed class
 * word that quotes nothing; a held record stays in Field Guide's files.
 */
export const localGuideOf = ({ record, guardReason }) => {
  const repo = record.scope === 'shared' ? null : storeRepoOf(record)
  if (record.scope !== 'shared' && repo === null) return { held: 'not-github' }
  if (record.text.length > maxGuideText) return { held: 'too-long' }
  if (captureTextRefusal(record.text, guardReason) !== null || [record.subject, ...record.triggers].some((text) => guardReason(text) !== null)) return { held: 'guard' }
  const rid = localRidOf({ repo, subject: record.subject, text: record.text })
  const labels = { ...recordLabels({ rid, subject: record.subject, state: record.state, origin: record.origin, created: record.created, triggers: record.triggers }), 'mig.1': record.id }
  if (!isGuideRecordLabels(labels)) return { held: 'labels' }
  return { record: { schema: 1, rid, repo, text: record.text, labels, observations: [] } }
}

/**
 * `switch-store.json`, which `migrate local` writes right before the flag: the Field Guide store
 * it switched from (`guideRoot`), its digest, and each record's ID, fingerprint, and state, so
 * `devchat doctor` can count what changed there since.
 */
export const switchStoreOf = ({ guideRoot, records, at }) => ({
  schema: 1, at, guideRoot, digest: storeDigest(records), records: records.map(({ id, fingerprint, state }) => ({ id, fingerprint, state })).sort(byId),
})

/** Whether a value is a `switch-store.json`. */
export const isSwitchStore = (value) => hasExactly(value, ['schema', 'at', 'guideRoot', 'digest', 'records']) && value.schema === 1
  && typeof value.at === 'string' && typeof value.guideRoot === 'string' && matches(/^[0-9a-f]{64}$/u, value.digest) && Array.isArray(value.records)
  && value.records.every((entry) => hasExactly(entry, ['id', 'fingerprint', 'state']) && matches(fieldGuideIdPattern, entry.id) && matches(fingerprintPattern, entry.fingerprint) && guideStates.includes(entry.state))

/**
 * The lines `migrate local` prints for the manifest's `replay` list, a change `collect --late`
 * found in a record after the first collect. A record now retired or gone retires the board record
 * a complete plan's line maps it to, when that record is active or candidate here, only once every
 * source of the line is retired or gone in the store (`records`); a merged record with a source
 * still live is printed for review instead. Local copies are reconciled apart (`reconciled`, the
 * IDs whose local copy was retired). Any other change only gets a note. Each line is printed once.
 */
export const replayLines = ({ replay, plans, boardRecords, records, reconciled }) => {
  const live = new Map(records.map((record) => [record.id, record.state]))
  const isDead = (id) => !live.has(id) || isRetired(live.get(id))
  const standing = new Map(boardRecords.filter(({ labels }) => ['active', 'candidate'].includes(labels.state)).map(({ channel, rid }) => [`${channel} ${rid}`, rid]))
  return unique(replay.flatMap(({ id, from, to }) => {
    const holders = plans.flatMap(({ lines }) => lines).filter(({ channel, rid, sources }) => sources.includes(id) && standing.has(`${channel} ${rid}`))
    if ((to === null || isRetired(to)) && holders.length > 0) {
      return holders.map(({ channel, rid, sources }) => {
        const others = sources.filter((source) => source !== id && !isDead(source)).length
        return others === 0 ? `devchat guide retire ${rid}`
          : `review: ${rid} in ${channel} merges ${id} with ${others} other source${others === 1 ? '' : 's'} still live in Field Guide: retire it with devchat guide retire ${rid} only if none of its learning still holds`
      })
    }
    if (reconciled.has(id)) return []
    return [`note: ${id} went from ${from} to ${to ?? 'gone'} in Field Guide after collect; no devchat command replays it`]
  }))
}

const pluginIdPattern = /^field-guide@[A-Za-z0-9._-]{1,128}$/u
const claudeScopes = ['user', 'project', 'local']

/**
 * The Field Guide plugins one harness's `plugin list --json` answer holds (`harness` is `claude`
 * or `codex`), as `{ enabled, disabled }`: lists of `{ id, scope?, installed, project }`, where
 * `id` is null for a name that is not a plain plugin ID, so no output prints it, `installed` is
 * whether its install scope turns it on, and `project` whether Claude Code's project settings turn
 * it on here, whatever the install scope says. Null when any entry
 * is not that harness's shape: a string `id` (claude) or `pluginId` (codex), a boolean `enabled`,
 * and for claude a `projectEnabled` that is absent or boolean. The check never passes on a guess.
 */
export const fieldGuidePlugins = ({ harness, answer }) => {
  const entries = harness === 'claude' ? answer : answer?.installed
  const idOf = (entry) => (harness === 'claude' ? entry.id : entry.pluginId)
  const isEntry = (entry) => isPlainObject(entry) && typeof idOf(entry) === 'string' && typeof entry.enabled === 'boolean'
    && (harness !== 'claude' || entry.projectEnabled === undefined || typeof entry.projectEnabled === 'boolean')
  if (!Array.isArray(entries) || !entries.every(isEntry)) return null
  const found = entries.filter((entry) => idOf(entry).startsWith('field-guide@'))
  const isOn = (entry) => entry.enabled || entry.projectEnabled === true
  const plugin = (entry) => ({
    id: pluginIdPattern.test(idOf(entry)) ? idOf(entry) : null,
    ...(harness === 'claude' && claudeScopes.includes(entry.scope) ? { scope: entry.scope } : {}),
    installed: entry.enabled,
    project: entry.projectEnabled === true,
  })
  return { enabled: found.filter(isOn).map(plugin), disabled: found.filter((entry) => !isOn(entry)).map(plugin) }
}
