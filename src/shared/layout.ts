import { z } from 'zod'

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
export const refusalReasons = ['reply', 'json', 'deferred', 'invalid', 'rid', 'repo', 'root', 'profile', 'pr', 'pending', 'ack'] as const
export type RefusalReason = typeof refusalReasons[number]

export const labelKeys = [
  'rid', 'status', 'host', 'repo', 'work', 'kind', 'issue', 'machine', 'env',
  'thread', 'ask', 'turn', 'pushed', 'by', 'fwd', 'dest', 'every', 'last', 'src',
  'root', 're', 'date', 'to', 'done', 'refused', 'applied', 'state', 'act',
  'subject', 'origin', 'generic', 'created', 'linked', 'superseded-by', 'pin',
  'signal', 'ctx', 'counts', 'run', 'epoch', 'migrating', 'mode', 'synced',
  'private', 'block', 'react', 'digest', 'nonce', 'undeliverable', 'unconfirmed',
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
export const isUiNamespace = (value: string) => /^ui-/i.test(value)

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
const text = z.string().max(10_000)
  .refine((value) => value.trim().length > 0, 'Post text is required')
  .refine((value) => !value.includes('\0') && !loneSurrogate.test(value), 'Post text has no NUL and no lone surrogates')
const base = {
  v: z.literal(1),
  rid,
  by: labelValue.refine((profile) => profile !== 'user', 'The user profile is reserved'),
}
const provenance = {
  repo: labelValue.optional(),
  machine: labelValue.optional(),
  thread: labelValue.optional(),
}
const reply = {
  ...base,
  root: rid,
  re: rid.optional(),
}
// At ingest the app refuses a `repo` that is no GitHub `<owner>/<repo>` name or whose owner is off
// the allowlist (refused `repo`), and a profile other than `coordinator` where only it may write
// (refused `profile`); the schema checks only that each field fits a label value.

// Work-lane todos (`work: 1`) arrive in release 3; release 1 refuses the field.
const todoIntent = z.strictObject({
  ...base,
  ...provenance,
  kind: z.literal('todo'),
  channel: z.literal(channels.todos),
  text,
})

export const intentSchema = z.discriminatedUnion('kind', [
  todoIntent,
  z.strictObject({
    ...base,
    ...provenance,
    kind: z.literal('work'),
    channel: z.literal(channels.work),
    text,
    issue: labelValue.optional(),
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
  z.strictObject({ kind: z.enum(['todo', 'work', 'msg']), rid: uiRid, text, repo: labelValue.optional() }),
  z.strictObject({ kind: z.literal('answer'), rid: uiRid, root: rid, re: rid.optional(), text }),
  z.strictObject({ kind: z.literal('done'), rid: uiRid, root: rid }),
  z.strictObject({ kind: z.literal('react'), rid: uiRid, root: rid, re: rid, react: z.enum(reactions) }),
  // "Send again" for a delivery the bridge holds because a send's fate is unknown (§13): no post,
  // a new attempt for the same record. Only the user's own messages are delivered, so `delivery` is a UI rid.
  z.strictObject({ kind: z.literal('resend'), rid: uiRid, delivery: uiRid }),
  // "Stop trying" for a delivery T3 refuses: no post; the record gets `undeliverable=given-up` and its thread goes on.
  z.strictObject({ kind: z.literal('stop'), rid: uiRid, delivery: uiRid }),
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
/** A UI write the state writer makes as a post: every kind but `resend` and `stop`, which go to the bridge. */
export type UserPostWrite = Exclude<UserWrite, { kind: 'resend' | 'stop' }>
