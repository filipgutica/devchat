// devchat guidance (release 3): the guidance contract of @filipgutica/devchat's `src/shared/guide.ts`
// (channels, the fingerprint and rid, observations, promotion, capture, the lifecycle writes, and
// a record's labels), and Field Guide's retrieval ranking. The plugin installs on its own, so this
// is a copy; tests/devchat/guide.test.mjs checks it against the package's `fixtures/guide.json` and
// against Field Guide itself.

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const globalChannel = 'guide/global'
const projectPrefix = 'guide/gh/'

// GitHub's names, as devchat's `src/shared/github.ts`: an owner of 1 to 39 letters, digits, and
// single inner hyphens, and a repo of 1 to 100 letters, digits, `.`, `_`, and `-`, other than `.` and `..`.
const githubRepoPattern = /^(?=[^/]{1,39}\/)[A-Za-z0-9](?:-?[A-Za-z0-9])*\/[A-Za-z0-9._-]{1,100}$/u
export const isGithubRepo = (repo) => typeof repo === 'string' && githubRepoPattern.test(repo) && !/\/\.{1,2}$/u.test(repo)
// A Board 0.56.1 channel segment: `a-z`, `0-9`, `_`, and `-`, starting with a letter or digit.
const channelSegment = /^[a-z0-9][a-z0-9_-]*$/u
/** Whether a repo, already lowercase, has a project guidance channel. */
const isChannelRepo = (repo) => isGithubRepo(repo) && repo === repo.toLowerCase() && repo.split('/').every((part) => channelSegment.test(part))

/** Why `repo` has no project guidance channel, or null: its guidance stays on this machine. */
export const guideRepoRefusal = (repo) => (isChannelRepo(repo.toLowerCase())
  ? null
  : 'Board 0.56.1 channel segments hold only a-z, 0-9, _, and -, starting with a letter or digit: guidance for this repo stays local')

/** The channel of a capture: `guide/global` with no repo, the repo's lowercased project channel, or null when it has none. */
export const guideChannelFor = (repo) => {
  if (repo === undefined) return globalChannel
  return guideRepoRefusal(repo) === null ? `${projectPrefix}${repo.toLowerCase()}` : null
}

/** The repo a project guidance channel names, lowercase `<owner>/<repo>`, or null for any other channel. */
const projectRepoOf = (channel) => {
  const repo = typeof channel === 'string' && channel.startsWith(projectPrefix) ? channel.slice(projectPrefix.length) : null
  return repo !== null && isChannelRepo(repo) ? repo : null
}

/** Whether `channel` is a guidance channel: `guide/global` or a valid project channel. */
export const isGuideChannel = (channel) => channel === globalChannel || projectRepoOf(channel) !== null

// The switch flag (plan §2): `{schema: 1, guidance: "devchat", at, plan}`, which `devchat migrate
// local` writes last. Until it says devchat, Field Guide keeps the guidance and devchat's guide
// commands refuse. A file that is not exactly that shape counts as absent.
const switchFields = ['schema', 'guidance', 'at', 'plan']
const maxSwitchBytes = 4096

/** Whether this machine's guidance moved to devchat: the switch flag in `stateDir`, read through one descriptor. */
export const guidanceSwitched = (stateDir) => {
  let descriptor
  try {
    descriptor = openSync(join(stateDir, 'switch.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.size > maxSwitchBytes) return false
    const flag = JSON.parse(readFileSync(descriptor, 'utf8'))
    return typeof flag === 'object' && flag !== null && !Array.isArray(flag)
      && Object.keys(flag).length === switchFields.length && switchFields.every((key) => Object.hasOwn(flag, key))
      && flag.schema === 1 && flag.guidance === 'devchat' && typeof flag.at === 'string' && typeof flag.plan === 'string'
  } catch {
    return false
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Field Guide's `normalizeLearning`: NFC, lowercase, one space for each whitespace run, trimmed,
// without trailing sentence punctuation.
const normalizeLearning = (learning) => learning.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim().replace(/[.!?]+$/u, '')

/**
 * Field Guide's scope string: `shared` with no repo (`guide/global`), else
 * `project:remote:github.com/<owner>/<repo>`, lowercase, since a repo's identity compares without case.
 */
const scopeString = (repo) => (repo === null ? 'shared' : `project:remote:github.com/${repo.toLowerCase()}`)

/** The repo a record's scope names, lowercase, or null for shared guidance: a local record's `repo`, or its channel's. */
const recordRepo = (record) => (record.repo !== undefined ? record.repo : projectRepoOf(record.channel))

/** Field Guide's fingerprint, in hex: the SHA-256 of `[1, scope, subject, normalized learning]` as JSON. */
export const fingerprintOf = ({ channel, subject, text }) => {
  if (!isGuideChannel(channel)) throw new Error(`not a guidance channel: ${channel}`)
  return sha256([1, scopeString(channel === globalChannel ? null : projectRepoOf(channel)), subject, normalizeLearning(text)])
}

/** A record's `rid` and client ID: `g-` and the first 32 hex characters of its fingerprint. */
export const ridOf = (record) => `g-${fingerprintOf(record).slice(0, 32)}`

/**
 * A migrated record's channel and `rid` (the contract's `migratedRid`): the rid a fresh capture of
 * its planned text gets in its channel, so a later capture dedupes to it. `planned` is
 * `{scope: 'shared' | 'project', repo?, subject, text}`. A line edited in the migration preview
 * keeps this rid; only its text changes. A project record for a repo Board cannot name returns
 * `{ refused }` and stays local.
 */
export const migratedRid = ({ scope, repo, subject, text }) => {
  const channel = guideChannelFor(scope === 'shared' ? undefined : repo)
  if (channel === null) return { refused: guideRepoRefusal(repo) }
  return { channel, rid: ridOf({ channel, subject, text }) }
}

/**
 * The rid of a record this machine keeps (`repo` lowercase `<owner>/<repo>`, or null for shared
 * guidance): the rid a capture in the repo's channel gets, also for a repo Board cannot name.
 */
export const localRidOf = ({ repo, subject, text }) => `g-${sha256([1, scopeString(repo), subject, normalizeLearning(text)]).slice(0, 32)}`

/**
 * An observation's `src` and `counts`. `src` hashes the source, so no session ID reaches the
 * board: a harness session (`{kind: 'session', harness, sessionId}`) counts, and a manual source
 * (`{kind: 'manual', label}`, compared after NFC, trim, and lowercase) never does.
 */
export const observationSource = (source) => {
  const identity = source.kind === 'session' ? [source.harness, source.sessionId] : [source.label.normalize('NFC').trim().toLowerCase()]
  return { src: sha256([1, 'devchat-src', source.kind, ...identity]).slice(0, 32), counts: source.kind === 'session' ? '1' : '0' }
}

/** An observation's client ID: one per record, signal, and source, so a source counts once and a rerun replays. */
export const observationId = ({ rid, signal, src }) => `obs-${sha256([1, rid, signal, src]).slice(0, 32)}`

/** An observation reply under the record `rid`; a miss has the fixed text `miss`. */
export const observationPost = ({ rid, signal, text, source, ctx }) => {
  const { src, counts } = observationSource(source)
  return { id: observationId({ rid, signal, src }), text: signal === 'miss' ? 'miss' : text, labels: { signal, src, ctx, counts } }
}

/**
 * The state a capture gives its record, in Field Guide's order: an active record stays active; an
 * explicit capture is active at once, a refine or contradict among them; any other refine or
 * contradict stays a candidate. Otherwise an inferred project record needs 2 counted observations
 * from distinct sources, and an inferred global one `generic` and counted observations from 2 `ctx`.
 */
export const promotedState = ({ current, explicit, relationship, channel, generic, observations }) => {
  if (current === 'active' || explicit) return 'active'
  if (relationship === 'refines' || relationship === 'contradicts') return 'candidate'
  const counted = observations.filter(({ signal, counts }) => signal === 'support' && counts === '1')
  if (channel !== globalChannel) return new Set(counted.map(({ src }) => src)).size >= 2 ? 'active' : 'candidate'
  return generic && new Set(counted.map(({ ctx }) => ctx)).size >= 2 ? 'active' : 'candidate'
}

export const maxGuideText = 400

/** Whether Board 0.56.1 stores `value` in a text or label: no NUL and no lone surrogate. */
const isStorable = (value) => !value.includes('\0') && value.isWellFormed()

/**
 * Why a capture's text is refused, or null: over 400 UTF-16 code units, a NUL or lone surrogate,
 * the reserved marker `[confirmed]` (only a confirmation on this device grants it, §6), nothing
 * left after normalization, or the strict `general` guard (`guard` returns its reason or null).
 */
export const captureTextRefusal = (text, guard) => {
  if (text.length > maxGuideText) return `over ${maxGuideText} characters`
  if (!isStorable(text)) return 'holds a NUL character or a lone surrogate'
  if (text.includes('[confirmed]')) return 'holds the reserved marker [confirmed]'
  if (normalizeLearning(text) === '') return 'no learning in the text'
  return guard(text)
}

/** A lifecycle write: raises `act` by one from the value read, and holds on the `state` and `act` read. */
const lifecycleWrite = (labels, set, unset = []) => ({
  set: { ...set, act: String(Number(labels.act ?? '0') + 1) },
  ...(unset.length > 0 ? { unset } : {}),
  if: { state: labels.state, act: labels.act ?? null },
})

const unsetReplacement = (labels) => (labels['superseded-by'] === undefined ? [] : ['superseded-by'])

/** When the user acts on an existing record: active and explicit, `act` raised, `superseded-by` cleared. */
const explicitActivation = (labels) => lifecycleWrite(labels, { state: 'active', origin: 'explicit' }, unsetReplacement(labels))

const retiredStates = new Set(['superseded', 'withdrawn', 'archived'])

/**
 * The label write of each lifecycle step, or null when the record's state does not allow it:
 * promote (candidate to active), retire (active or candidate to withdrawn), undo (a retired record
 * back to active, without `superseded-by`), and supersede (active or candidate to superseded).
 */
export const guideLifecycle = {
  promote: (labels) => (labels.state === 'candidate' ? lifecycleWrite(labels, { state: 'active' }) : null),
  retire: (labels) => (labels.state === 'active' || labels.state === 'candidate' ? lifecycleWrite(labels, { state: 'withdrawn' }) : null),
  undo: (labels) => (retiredStates.has(labels.state) ? lifecycleWrite(labels, { state: 'active' }, unsetReplacement(labels)) : null),
  supersede: (labels, replacement) => (labels.state === 'active' || labels.state === 'candidate'
    ? lifecycleWrite(labels, { state: 'superseded', 'superseded-by': replacement })
    : null),
}

/** `labels` after `change`: its `set` written, its `unset` removed. */
export const applyChange = (labels, change) => {
  const after = { ...labels, ...change.set }
  for (const key of change.unset ?? []) delete after[key]
  return after
}

/** Whether `labels` already hold what `change` writes: a 409 on such a write means it landed before. */
export const changeHeld = (labels, change) => Object.entries(change.set ?? {}).every(([key, value]) => labels[key] === value)
  && (change.unset ?? []).every((key) => !Object.hasOwn(labels, key))

/** A pin or unpin: no `act` change and no condition, since a pin grants nothing (§6). */
export const pinChange = (pin) => (pin ? { set: { pin: '1' } } : { unset: ['pin'] })

/**
 * What a capture does when a record already has its `rid`: a candidate or active record gains an
 * observation, and an explicit capture of a candidate or of a record not yet explicit then
 * `activate`s it; a retired record stays retired, except that an explicit capture reactivates an
 * archived one. A user's retire outranks an agent's capture, so a withdrawn record sends the agent to the user.
 */
export const recapture = ({ labels, explicit }) => {
  const { rid, state } = labels
  if (state === 'candidate' || state === 'active') {
    return { outcome: 'observe', activate: explicit && (state === 'candidate' || labels.origin !== 'explicit') ? explicitActivation(labels) : null }
  }
  if (state === 'withdrawn') return { outcome: 'refused', message: `${rid} was retired by the user; ask the user whether to restore it` }
  if (state === 'superseded') return { outcome: 'refused', message: `${rid} is superseded by ${labels['superseded-by'] ?? 'another record'}, and a capture does not restore it` }
  if (state === 'archived') {
    return explicit
      ? { outcome: 'reactivate', change: explicitActivation(labels) }
      : { outcome: 'refused', message: `${rid} is archived, and only an explicit capture restores it` }
  }
  return { outcome: 'refused', message: `${rid} has state ${String(state)}, which is not a guidance state, so a capture leaves it as it is` }
}

/** The root a capture posts, with client ID equal to its `rid`. `state` comes from `promotedState`. */
export const captureRecord = ({ channel, subject, text, ...rest }) => {
  const rid = ridOf({ channel, subject, text })
  return { channel, id: rid, text, labels: recordLabels({ rid, subject, ...rest }) }
}

/** A new record's labels: an active one starts at `act=1`, a candidate with none. */
export const recordLabels = ({ rid, subject, state, origin, generic, created, linked = [], triggers = [] }) => ({
  rid,
  state,
  ...(state === 'active' ? { act: '1' } : {}),
  subject,
  origin,
  ...(generic ? { generic: '1' } : {}),
  created,
  ...(linked.length > 0 ? { linked: linked.join(',') } : {}),
  ...Object.fromEntries(triggers.map((event) => [`trigger.${event}`, '1'])),
})

// A guidance record's labels, as devchat's `guideRecordLabels` takes them (§2), within Board
// 0.56.1's limits: a key is 1 to 64 of a-z, 0-9, `.`, `_`, and `-`, outside `board.`, and a value
// 1 to 256 UTF-16 code units with no control character or lone surrogate.
const isLabelKey = (key) => key.length <= 64 && /^[a-z0-9][a-z0-9_.-]*$/u.test(key) && !key.startsWith('board.') && !Object.hasOwn(Object.prototype, key) && key !== 'prototype'
export const isLabelValue = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 256 && !/\p{Cc}/u.test(value) && value.isWellFormed()
/** A subject key: Field Guide's portable slug, at most 128 characters. */
export const isSubject = (value) => typeof value === 'string' && value.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value)
const isRecordRid = (value) => /^g-[0-9a-f]{32}$/u.test(value)
export const isDay = (value) => {
  const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value) ?? []
  return year !== undefined && new Date(Date.UTC(Number(year), Number(month) - 1, Number(day))).toISOString().startsWith(value)
}
const isLinked = (value) => {
  const subjects = value.split(',')
  return subjects.length <= 16 && new Set(subjects).size === subjects.length && subjects.every(isSubject)
}
const fixedRecordLabels = {
  rid: isRecordRid,
  state: (value) => ['candidate', 'active', ...retiredStates].includes(value),
  act: (value) => /^[1-9][0-9]{0,8}$/u.test(value),
  subject: isSubject,
  origin: (value) => value === 'explicit' || value === 'inferred',
  generic: (value) => value === '1',
  created: isDay,
  linked: isLinked,
  'superseded-by': isRecordRid,
  pin: (value) => value === '1',
  edit: (value) => /^ui-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value),
}
const requiredRecordLabels = ['rid', 'state', 'subject', 'origin', 'created']
const prefixedRecordLabels = [
  { prefix: 'trigger.', key: isSubject, value: (value) => value === '1' },
  { prefix: 'used.', key: (key) => key.length > 0, value: isDay },
  { prefix: 'mig.', key: (key) => /^[1-9][0-9]{0,3}$/u.test(key), value: (value) => /^guidance:v1:[0-9a-f]{64}$/u.test(value) },
]

/** Whether `labels` are a guidance record's: the required keys, and every key and value the contract allows. */
export const isGuideRecordLabels = (labels) => typeof labels === 'object' && labels !== null && !Array.isArray(labels)
  && requiredRecordLabels.every((key) => Object.hasOwn(labels, key))
  && Object.entries(labels).every(([key, value]) => {
    if (!isLabelKey(key) || !isLabelValue(value)) return false
    if (Object.hasOwn(fixedRecordLabels, key)) return fixedRecordLabels[key](value)
    const prefixed = prefixedRecordLabels.find(({ prefix }) => key.startsWith(prefix))
    return prefixed !== undefined && prefixed.key(key.slice(prefixed.prefix.length)) && prefixed.value(value)
  })

/** Whether `labels` are an observation's: `signal`, `src`, `ctx` (`work` or a lowercase repo), and `counts`, and no others. */
export const isObservationLabels = (labels) => typeof labels === 'object' && labels !== null && !Array.isArray(labels)
  && Object.keys(labels).length === 4
  && ['support', 'miss'].includes(labels.signal) && typeof labels.src === 'string' && /^[0-9a-f]{32}$/u.test(labels.src)
  && (labels.ctx === 'work' || (isGithubRepo(labels.ctx) && labels.ctx === labels.ctx.toLowerCase()))
  && ['0', '1'].includes(labels.counts)

// Retrieval ranking (Field Guide's `rankGuidance` and `fitWholeRecords`), over snapshot records.
// The stopword list repeats Field Guide's on purpose: copied from Field Guide at filip-stack a11347b2.
// fallow-ignore-next-line code-duplication
const retrievalStopwords = new Set([
  'and', 'are', 'but', 'capture', 'correction', 'corrections', 'durable', 'field',
  'for', 'from', 'guidance', 'guide', 'into', 'learning', 'memory', 'preference',
  'preferences', 'project', 'remember', 'repository', 'shared', 'that', 'the',
  'their', 'them', 'then', 'these', 'this', 'those', 'use', 'used', 'uses',
  'using', 'was', 'were', 'will', 'with', 'would', 'your',
  'about', 'after', 'again', 'all', 'also', 'another', 'any', 'before', 'being',
  'both', 'can', 'could', 'does', 'each', 'either', 'every', 'has', 'have', 'how',
  'its', 'just', 'may', 'more', 'most', 'not', 'only', 'other', 'our', 'out',
  'over', 'own', 'same', 'should', 'some', 'such', 'than', 'too', 'under', 'what',
  'when', 'where', 'whether', 'which', 'who', 'why', 'you',
])

const relevanceTerms = (value) => new Set(normalizeLearning(value ?? '')
  .split(/[^\p{L}\p{N}]+/u)
  .filter((term) => term.length >= 3 && !retrievalStopwords.has(term)))

const linkedOf = (record) => (record.labels.linked ?? '').split(',').filter(Boolean)

// The number of query terms a record shares: at least 2, or 1 for a one-term query; else 0.
const applicabilityScore = ({ record, query }) => {
  const requested = relevanceTerms(query)
  if (requested.size === 0) return 0
  const available = relevanceTerms([record.labels.subject, ...linkedOf(record), record.text].join(' '))
  const overlap = [...requested].filter((term) => available.has(term)).length
  return overlap >= (requested.size === 1 ? 1 : 2) ? overlap : 0
}

/** Whether a record is a project record: of a repo, not global. */
export const isProject = (record) => recordRepo(record) !== null

/** Newest `created` first, then by rid: Field Guide's order by update time, then by ID. */
export const newestFirst = (left, right) => (right.labels.created ?? '').localeCompare(left.labels.created ?? '') || left.rid.localeCompare(right.rid)

/** The first copy of each rid, in order: the board's before this machine's, as `get` shows one. */
export const uniqueByRid = (records) => records.filter((record, index) => records.findIndex(({ rid }) => rid === record.rid) === index)

/**
 * Field Guide's `applicableGuidance`: the active records, global or of `repo` (null outside a
 * github.com checkout), without a global record whose text a project record repeats.
 */
export const applicableGuidance = ({ records, repo }) => {
  const applicable = records.filter((record) => record.labels.state === 'active' && (recordRepo(record) === null || recordRepo(record) === repo))
  const repeated = new Set(applicable.filter(isProject).map(({ text }) => normalizeLearning(text)))
  return applicable.filter((record) => isProject(record) || !repeated.has(normalizeLearning(record.text)))
}

/** The applicable records with a `trigger.<event>` label for any of `events`: project first, then newest first. */
export const eventTagged = ({ records, repo, events }) => applicableGuidance({ records, repo })
  .filter(({ labels }) => events.some((event) => labels[`trigger.${event}`] === '1'))
  .sort((left, right) => Number(isProject(right)) - Number(isProject(left)) || newestFirst(left, right))

/**
 * The active records `get` returns for `repo` (null outside an allowlisted repo), in Field Guide's
 * order: this subject in the project, then shared; a linked subject; then by query overlap. With
 * `event`, the records that carry its `trigger.<event>` label instead, project before shared. A
 * shared record whose text a project record repeats is left out.
 */
export const rankGuidance = ({ records, repo, subject, query, event }) => {
  if (event !== undefined) return eventTagged({ records, repo, events: [event] })
  const visible = applicableGuidance({ records, repo })
  const linked = new Set(visible.filter(({ labels }) => labels.subject === subject).flatMap(linkedOf))
  const ranked = visible.flatMap((record) => {
    if (record.labels.subject === subject) return [{ record, rank: isProject(record) ? 0 : 1, score: 0 }]
    if (linked.has(record.labels.subject)) return [{ record, rank: 2, score: 0 }]
    const score = applicabilityScore({ record, query })
    return score === 0 ? [] : [{ record, rank: 3, score }]
  })
  ranked.sort((left, right) => left.rank - right.rank
    || right.score - left.score
    || Number(isProject(right.record)) - Number(isProject(left.record))
    || newestFirst(left.record, right.record))
  return ranked.map(({ record }) => record)
}

/** A prompt's distinct retrieval terms as one query: the whole prompt counts, but a long paste costs no more than its vocabulary. */
export const promptQuery = (prompt) => [...relevanceTerms(prompt)].join(' ')

/**
 * The copies of the one rid that starts with `prefix` (`g-` and 4 to 32 hex characters), as
 * `{ found }`, or `{ problem }` when the prefix is malformed or names no rid or more than one.
 */
export const matchRid = ({ prefix, records }) => {
  if (!/^g-[0-9a-f]{4,32}$/u.test(prefix)) return { problem: 'give the rid as devchat guide list prints it: g- and at least 4 of its hex characters' }
  const found = records.filter(({ rid }) => rid.startsWith(prefix))
  const rids = new Set(found.map(({ rid }) => rid))
  if (rids.size === 0) return { problem: `no guidance record has a rid that starts with ${prefix}: find it with devchat guide list` }
  if (rids.size > 1) return { problem: `${rids.size} guidance records have a rid that starts with ${prefix}: give more of it` }
  return { found }
}

/**
 * Field Guide's `fitWholeRecords`: whole records, in order, while the count and the JSON size fit.
 * `measure` picks what of each record counts toward the size (by default the whole record).
 */
export const fitWholeRecords = ({ records, maxRecords, maxBytes, measure = (record) => record }) => {
  const included = []
  for (const record of records) {
    if (included.length >= maxRecords || Buffer.byteLength(JSON.stringify([...included, record].map(measure))) > maxBytes) continue
    included.push(record)
  }
  return { records: included, omittedCount: records.length - included.length }
}
