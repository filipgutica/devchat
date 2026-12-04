import { z } from 'zod'
import { isGithubRepo } from './github.ts'

export { attachmentOf, groupOf, isItemLaunch, isUiNamespace, itemGroups, type ItemGroup } from './items.ts'

export const channels = {
  inbox: 'inbox',
  todos: 'todos',
  work: 'work',
  msg: 'msg',
  sched: 'sched',
  out: 'out',
  sys: 'sys',
  guideGlobal: 'guide/global',
  dream: 'dream',
} as const

/** The board marker in `sys`, posted once by host setup with `epoch=1`. */
export const boardMarker = { id: 'board', channel: channels.sys } as const

/** The app marker in `inbox`: its `applied` label is the message ID of the last `inbox` post the app handled. */
export const appMarker = { id: 'app', channel: channels.inbox } as const

/** The values of `refused` on an `inbox` post the app rejected; docs/layout.md says what each means. */
export const refusalReasons = ['reply', 'json', 'deferred', 'invalid', 'rid', 'guard', 'repo', 'root', 'profile', 'pr', 'pending', 'ack', 'update', 'attached', 'starting'] as const
export type RefusalReason = typeof refusalReasons[number]

export const labelKeys = [
  'rid', 'status', 'host', 'repo', 'work', 'kind', 'issue', 'machine', 'env',
  'thread', 'ask', 'turn', 'pushed', 'by', 'fwd', 'dest', 'every', 'last', 'src',
  'root', 're', 'date', 'to', 'done', 'refused', 'applied', 'state', 'act',
  'subject', 'origin', 'generic', 'created', 'linked', 'superseded-by', 'pin',
  'signal', 'ctx', 'counts', 'run', 'epoch', 'migrating', 'mode', 'synced',
  'private', 'block', 'react', 'digest', 'nonce', 'undeliverable', 'unconfirmed',
  'plan', 'sources', 'listed', 'edit', 'records', 'harness', 'title', 'via',
  'mv', 'project', 'model', 'admitted', 'canonical', 'item', 'stage', 'req', 'local', 'att', 'att.machine', 'att.env', 'att.thread', 'att.harness', 'att.title',
] as const

export const labelKeyPrefixes = ['pr.', 'trigger.', 'used.', 'mig.'] as const

export const release1IntentKinds = ['todo', 'work', 'note', 'ask', 'done', 'drop'] as const
/**
 * The kinds release 1 refused as `deferred`. Release 2 accepts `msg`, `queue`, and `ack`, and `react`
 * stays UI-only, so an intent with it is `invalid`: none is deferred now. Older `inbox` posts keep
 * their `refused=deferred` label.
 */
export const deferredIntentKinds = [] as const

// A canonical Board client ID adds the four-character app: prefix to the intent's rid. A rid is
// also a label value and a label-query term, so it excludes `|`, which Board reads as OR.
export const rid = z.string().max(196).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'A rid uses letters, digits, and . _ : -')
/** The two reactions the UI offers (§13). */
export const reactions = ['up', 'down'] as const
export type Reaction = typeof reactions[number]
/**
 * The rids the web UI makes: `ui-` and a lowercase UUID. The app refuses an intent whose rid starts
 * with `ui-`, ignoring case, so no agent can claim or forge a UI post's rid.
 */
export const uiRid = z.string().regex(/^ui-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'A UI rid is ui-<lowercase UUID>')
const isoDate = /^(\d{4})-(\d{2})-(\d{2})$/
const isCalendarDate = (value: string) => {
  const [, year, month, day] = isoDate.exec(value) ?? []
  if (year === undefined || month === undefined || day === undefined) return false
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  return date.toISOString().startsWith(value)
}

/** What a delivery ID names (§13): a message by its `rid`, a day's morning summary, or a schedule's occurrence (release 4). */
export type DeliveryTarget =
  | { kind: 'message'; rid: string }
  | { kind: 'summary'; date: string }
  | { kind: 'schedule'; rid: string; date: string }

/**
 * Parses a delivery ID: `<rid>`, `summary@<YYYY-MM-DD>`, or `<rid>@<YYYY-MM-DD>`. A `rid` holds no
 * `@`, so no message's ID equals a summary's or a schedule's. The record's client ID `out:<id>` must
 * fit Board's 200 characters, so a schedule's `rid` is at most 185. Null for anything else.
 */
export function parseDeliveryId(value: string): DeliveryTarget | null {
  if (value.length > 196) return null
  const at = value.indexOf('@')
  if (at === -1) return rid.safeParse(value).success ? { kind: 'message', rid: value } : null
  const name = value.slice(0, at)
  const date = value.slice(at + 1)
  if (!isCalendarDate(date) || !rid.safeParse(name).success) return null
  return name === 'summary' ? { kind: 'summary', date } : { kind: 'schedule', rid: name, date }
}

/** A delivery ID (`parseDeliveryId`): the one parser for the record, the envelope, and the ack. */
export const deliveryId = z.string().refine((value) => parseDeliveryId(value) !== null, 'A delivery ID is <rid>, summary@<YYYY-MM-DD>, or <rid>@<YYYY-MM-DD>')
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
// Fields the app copies into labels must fit Board's label values: 1 to 256 characters, with no
// control characters and no lone surrogates. The host's settings use it for the machine map too.
export const labelValue = z.string().min(1).max(256)
  .refine((value) => !/\p{Cc}/u.test(value), 'A label value has no control characters')
  .refine((value) => !loneSurrogate.test(value), 'A label value has no lone surrogates')
// Board 0.56.1 stores a message text of at most 10,000 characters, not blank, with no NUL and no
// lone surrogate: anything else it refuses after the intent was accepted.
/** Whether Board 0.56.1 stores `value` in a text or label: no NUL and no lone surrogate. */
export const isStorable = (value: string) => !value.includes('\0') && !loneSurrogate.test(value)
/** The most characters Board 0.56.1 stores in a message text. */
export const boardTextLimit = 10_000
const text = z.string().max(boardTextLimit)
  .refine((value) => value.trim().length > 0, 'Post text is required')
  .refine(isStorable, 'Post text has no NUL and no lone surrogates')
const base = {
  v: z.literal(1),
  rid,
  by: labelValue.refine((profile) => profile !== 'user', 'The user profile is reserved'),
}
/** The harnesses a root's origin names (contract 4): Claude Code, Codex, or T3 Code. */
export const harnesses = ['claude', 'codex', 't3'] as const
export type Harness = typeof harnesses[number]
const provenance = {
  repo: labelValue.optional(),
  machine: labelValue.optional(),
  thread: labelValue.optional(),
  // Contract 4: the harness the client's session runs in. The app copies it into a label, as `machine`.
  harness: z.enum(harnesses).optional(),
}
const reply = {
  ...base,
  root: rid,
  re: rid.optional(),
}
// At ingest the app refuses a `repo` that is no GitHub `<owner>/<repo>` name or whose owner is off
// the allowlist (refused `repo`), and a profile other than `coordinator` where only it may write
// (refused `profile`); the schema checks only that each field fits a label value.

// A work-lane todo (`work: 1`, release 3) comes from a repo the router keeps off the board (§5):
// it names no `repo`, `thread`, `machine` (so the app derives no `env`), or `harness`, so nothing of
// that repo, its session, or the work machine reaches the board.
const todoIntent = z.strictObject({
  ...base,
  ...provenance,
  kind: z.literal('todo'),
  channel: z.literal(channels.todos),
  text,
  work: z.literal(1).optional(),
}).refine((todo) => todo.work === undefined || (todo.repo === undefined && todo.thread === undefined && todo.machine === undefined && todo.harness === undefined),
  'A work-lane todo has no repo, thread, machine, or harness')

export const intentSchema = z.discriminatedUnion('kind', [
  todoIntent,
  z.strictObject({
    ...base,
    kind: z.literal('item'),
    channel: z.literal(channels.work),
    text,
    repo: provenance.repo,
    issue: labelValue.optional(),
    machine: provenance.machine,
    harness: provenance.harness,
    work: z.literal(1).optional(),
  }).refine((item) => item.work === undefined || (item.repo === undefined && item.issue === undefined && item.machine === undefined && item.harness === undefined),
    'A work-lane item has no repo, issue, machine, or harness'),
  z.strictObject({
    ...base,
    ...provenance,
    kind: z.literal('work'),
    channel: z.literal(channels.work),
    text,
    issue: labelValue.optional(),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('start'),
    root: rid,
    machine: provenance.machine,
    thread: provenance.thread,
    harness: provenance.harness,
  }),
  z.strictObject({
    ...reply,
    kind: z.literal('note'),
    text,
    // The app copies it into a `pr.<n>` label.
    pr: labelValue.pipe(z.url()).optional(),
  }),
  z.strictObject({
    ...reply,
    kind: z.literal('ask'),
    text,
    block: z.literal(1).optional(),
  }),
  z.strictObject({
    ...reply,
    kind: z.literal('done'),
    // Empty, or the coordinator's closing text under a message root (`msg reply --done`).
    text: z.union([z.literal(''), text]),
  }),
  z.strictObject({
    ...reply,
    kind: z.literal('drop'),
    text: z.literal(''),
  }),
  // A message root from the coordinator; `summary: 1` marks the morning summary (§13).
  z.strictObject({
    ...base,
    kind: z.literal('msg'),
    channel: z.literal(channels.msg),
    text,
    repo: labelValue.optional(),
    summary: z.literal(1).optional(),
  }),
  // The coordinator queues a user's message for the repo in `dest`, or the root's own (§13, Queue).
  z.strictObject({
    ...base,
    kind: z.literal('queue'),
    root: rid,
    dest: labelValue.optional(),
    text: z.literal(''),
  }),
  // The coordinator's ack of a delivery it verified: no post, `done=1` on the record (§13).
  z.strictObject({
    ...base,
    kind: z.literal('ack'),
    delivery: deliveryId,
    nonce: z.string().regex(/^[0-9a-f]{32}$/, 'A nonce is 32 lowercase hex characters'),
    thread: labelValue,
  }),
])

export type Intent = z.infer<typeof intentSchema>

// Release 3: guidance on the board (§2, §6, §9). Clients post and label in `guide/*` themselves,
// only under `contract` 3; `fixtures/guide.json` pins every shape below with examples.

/** A guidance record's lifecycle states, Field Guide's five (§2). */
export const guideStates = ['candidate', 'active', 'superseded', 'withdrawn', 'archived'] as const
export type GuideState = typeof guideStates[number]
/** The longest learning a guidance record holds (§2), in UTF-16 code units: `text.length`, the unit of Board's own text limit. */
export const guideTextMax = 400
/** Whether a learning fits a guidance record: the one length check for a capture and a UI edit. */
export const fitsGuideText = (text: string) => text.length <= guideTextMax
/** A Field Guide guidance ID: `mig.<n>` labels and the migration source list name records by it (§9). */
export const fieldGuideId = z.string().regex(/^guidance:v1:[0-9a-f]{64}$/, 'A Field Guide ID is guidance:v1:<64 hex>')
/** A guidance record's `rid`: `g-` and 32 lowercase hex characters, a captured and a migrated record alike (`guideRid` in `guide.ts`). */
export const guideRecordRid = z.string().regex(/^g-[0-9a-f]{32}$/, 'A guidance record rid is g-<32 hex>')
/** A subject key, Field Guide's portable slug. The hook renders it, so it holds no markup (§6). */
export const subjectKey = z.string().max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'A subject is a lowercase slug')
const day = z.string().refine(isCalendarDate, 'A date is YYYY-MM-DD')
const counter = z.string().regex(/^[1-9][0-9]{0,8}$/, 'act is a positive integer')
/** An allowlisted repo as guidance names it: GitHub's `<owner>/<repo>`, lowercased, so its case never splits a scope. */
const guideRepo = z.string().refine((repo) => isGithubRepo(repo) && repo === repo.toLowerCase(), 'A guidance repo is a lowercase <owner>/<repo>')
/** A Board 0.56.1 channel segment: `a-z`, `0-9`, `_`, and `-`, starting with a letter or digit. No `.`. */
const boardChannelSegment = /^[a-z0-9][a-z0-9_-]*$/
/** Whether a lowercase repo maps to a project guidance channel: each half must be a Board channel segment. */
export const isGuideChannelRepo = (repo: string) => guideRepo.safeParse(repo).success && repo.split('/').every((part) => boardChannelSegment.test(part))
/** `guide/global`, or `guide/gh/<owner>/<repo>` with the repo lowercased and a valid Board channel. */
export const guideChannel = z.union([
  z.literal('guide/global'),
  z.string().refine((channel) => channel.startsWith('guide/gh/') && isGuideChannelRepo(channel.slice('guide/gh/'.length)),
    'A project guidance channel is guide/gh/<owner>/<repo>, lowercased, with no `.`'),
])

/**
 * A label key as Board 0.56.1 takes it: 1 to 64 lowercase letters, digits, `.`, `_`, and `-`,
 * starting with a letter or digit, outside Board's own `board.` namespace. So a `trigger.<event>`
 * event is at most 56 characters, and a `used.<machine>` machine at most 59, in that alphabet.
 */
export const boardLabelKey = z.string().max(64).regex(/^[a-z0-9][a-z0-9_.-]*$/, 'A label key is 1 to 64 of a-z, 0-9, ., _, and -')
  .refine((key) => !key.startsWith('board.') && !Object.hasOwn(Object.prototype, key) && key !== 'prototype', 'A label key Board reserves')

/** The labels with a key prefix, and the value each takes; `boardLabelKey` bounds the whole key. */
const guidePrefixedLabels = [
  { prefix: 'trigger.', key: subjectKey, value: z.literal('1') },
  { prefix: 'used.', key: z.string().min(1), value: day },
  { prefix: 'mig.', key: z.string().regex(/^[1-9][0-9]{0,3}$/), value: fieldGuideId },
] as const
const guideRecordFixedLabels = {
  rid: guideRecordRid,
  state: z.enum(guideStates),
  // Unset reads as 0; every write that sets `state=active`, and every later lifecycle write, raises it by one (§2, §6).
  act: counter.optional(),
  subject: subjectKey,
  origin: z.enum(['explicit', 'inferred']),
  generic: z.literal('1').optional(),
  created: day,
  // Linked subject keys, comma-separated, as Field Guide's linkedSubjects (at most 16), within Board's 256-character value.
  linked: labelValue.refine((value) => {
    const subjects = value.split(',')
    return subjects.length <= 16 && new Set(subjects).size === subjects.length && subjects.every((subject) => subjectKey.safeParse(subject).success)
  }, 'linked is up to 16 distinct subject keys, comma-separated').optional(),
  'superseded-by': guideRecordRid.optional(),
  pin: z.literal('1').optional(),
  // The UI edit request that last wrote the record, so a retry of that request does not write it again.
  edit: uiRid.optional(),
}
/** A guidance record root's labels (§2): the fixed keys above, plus `trigger.<event>`, `used.<machine>`, and `mig.<n>`. */
export const guideRecordLabels = z.looseObject(guideRecordFixedLabels).superRefine((labels, context) => {
  for (const [key, value] of Object.entries(labels)) {
    if (!boardLabelKey.safeParse(key).success || !labelValue.safeParse(value).success) {
      context.addIssue({ code: 'custom', path: [key], message: `${key} is not a label Board 0.56.1 stores` })
      continue
    }
    if (Object.hasOwn(guideRecordFixedLabels, key)) continue
    const prefixed = guidePrefixedLabels.find(({ prefix }) => key.startsWith(prefix))
    if (!prefixed || !prefixed.key.safeParse(key.slice(prefixed.prefix.length)).success || !prefixed.value.safeParse(value).success) {
      context.addIssue({ code: 'custom', path: [key], message: `${key} is not a guidance label` })
    }
  }
})
export type GuideRecordLabels = z.infer<typeof guideRecordLabels>

/**
 * An observation's labels (§2, §4): `src`, the hash of its source key; `ctx`, the lowercase repo it
 * came from or `work` from a work lane; `counts=1` when promotion counts it (a session key), else 0.
 */
export const observationLabels = z.strictObject({
  signal: z.enum(['support', 'miss']),
  src: z.string().regex(/^[0-9a-f]{32}$/, 'src is 32 lowercase hex characters'),
  ctx: z.union([z.literal('work'), guideRepo]),
  counts: z.enum(['0', '1']),
})
export type ObservationLabels = z.infer<typeof observationLabels>

/**
 * One machine's migration bundle (§9), a copy of its old Field Guide store, and nothing else. A
 * record's `text` is the old learning, which may be over 400 characters: `migrate plan` rewrites or
 * rejects those. `digest` hashes the ID, fingerprint, and state of every record in the old store,
 * bundled or not; the client computes and compares it.
 */
export const migrationBundle = z.strictObject({
  schema: z.literal(1),
  machine: labelValue,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  records: z.array(z.strictObject({
    id: fieldGuideId,
    fingerprint: z.string().regex(/^fingerprint:v1:[0-9a-f]{64}$/),
    scope: z.enum(['shared', 'project']),
    subject: subjectKey,
    text: z.string().min(1).max(4096),
    state: z.enum(guideStates),
    origin: z.enum(['explicit', 'inferred']),
    created: day,
    triggers: z.array(subjectKey),
    repo: guideRepo.optional(),
  }).refine((record) => (record.scope === 'project') === (record.repo !== undefined), 'A project record names its repo; a shared one does not')),
  index: z.array(z.strictObject({ id: fieldGuideId, fingerprint: z.string().regex(/^fingerprint:v1:[0-9a-f]{64}$/) })),
})
export type MigrationBundle = z.infer<typeof migrationBundle>

/**
 * A write the user makes in the web UI, as the UI route takes it (§12). The browser makes the
 * post's `rid` once per write, in the UI namespace, and sends the same body with it on every retry;
 * the app adds `by=user`. A new todo, work item, or message takes the `repo` of the project channel
 * in view, or none in #global; the writer refuses one GitHub would not name, or off the allowlist,
 * as `repo`, so the UI can say why. An answer carries `re`, the `turn` the UI showed, while the root has
 * `ask=open` (§2, DC-40); it goes under a work item or a message. A reaction names its thread's
 * root and the post it reacts to (`re`), the root or a reply an agent wrote (§13).
 */
export const userWriteSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['todo', 'work', 'msg', 'item']), rid: uiRid, text, repo: labelValue.optional() }),
  z.strictObject({ kind: z.literal('comment'), rid: uiRid, root: rid, text }),
  z.strictObject({ kind: z.literal('edit'), rid: uiRid, root: rid, base: rid, text }),
  z.strictObject({ kind: z.enum(['start', 'reopen']), rid: uiRid, root: rid }),
  z.strictObject({ kind: z.literal('answer'), rid: uiRid, root: rid, re: rid.optional(), item: z.literal(1).optional(), text }),
  z.strictObject({ kind: z.literal('done'), rid: uiRid, root: rid }),
  z.strictObject({ kind: z.literal('react'), rid: uiRid, root: rid, re: rid, react: z.enum(reactions) }),
  // "Send again" for a delivery the bridge holds because a send's fate is unknown (§13): no post,
  // a new attempt for the same record. Only the user's own messages are delivered, so `delivery` is a UI rid.
  z.strictObject({ kind: z.literal('resend'), rid: uiRid, delivery: uiRid }),
  // "Stop trying" for a delivery T3 refuses: no post; the record gets `undeliverable=given-up` and its thread goes on.
  z.strictObject({ kind: z.literal('stop'), rid: uiRid, delivery: uiRid }),
  // Send work (hub plan §3.4): a new work item that the bridge starts as a T3 thread, with the user's
  // text as its first message, on a machine of the host's map (`machine`), in one of that machine's
  // T3 projects (`project`, its ID), with one of the host's launch models (`model`). The route checks
  // all three against T3 and the host's settings before the writer posts the root.
  z.strictObject({ kind: z.literal('launch'), rid: uiRid, machine: labelValue, project: labelValue, model: labelValue, item: rid.optional(), text: text.optional() })
    .refine(({ item, text }) => item !== undefined || text !== undefined, 'Send work requires text'),
  // The Guidance tab (D3.2): the user's writes on a guidance record, named by its channel and `rid`
  // (`target`). `act` is the record's `act` as the UI showed it, null while unset; a pin carries none (§6).
  z.strictObject({ kind: z.literal('guide-edit'), rid: uiRid, channel: guideChannel, target: guideRecordRid, act: counter.nullable(), text }),
  z.strictObject({ kind: z.enum(['guide-retire', 'guide-undo']), rid: uiRid, channel: guideChannel, target: guideRecordRid, act: counter.nullable() }),
  z.strictObject({ kind: z.literal('guide-pin'), rid: uiRid, channel: guideChannel, target: guideRecordRid, pin: z.union([z.literal(0), z.literal(1)]) }),
])

/**
 * A reaction's text (§13). On a question it says what the user approved, so the agent reads the same
 * answer whether or not the app accepted it; on any other post it is the emoji.
 */
export function reactionText(react: Reaction, onAsk: boolean) {
  if (!onAsk) return react === 'up' ? '👍' : '👎'
  return react === 'up' ? 'The user reacted 👍: yes, do your recommendation' : 'The user reacted 👎: no, not your recommendation'
}

export type UserWrite = z.infer<typeof userWriteSchema>
/** A UI write on a guidance record: the app writes it in `guide/*`, as `fixtures/guide.json` gives. */
export type GuideWrite = Extract<UserWrite, { kind: 'guide-edit' | 'guide-retire' | 'guide-undo' | 'guide-pin' }>
/** Send work: the UI route checks it against T3 before the state writer posts it (`StateWriter['launch']`). */
export type LaunchWrite = Extract<UserWrite, { kind: 'launch' }>
/** A UI write the state writer makes as a post: every kind but `resend` and `stop`, which go to the bridge, `launch`, and the guidance writes. */
export type UserPostWrite = Exclude<UserWrite, { kind: 'resend' | 'stop' | 'launch' } | GuideWrite>
