import { createHash } from 'node:crypto'
import { fitsGuideText, guideTextMax, isGuideChannelRepo, isStorable, type GuideRecordLabels, type GuideState, type ObservationLabels } from './layout.ts'

/**
 * The guidance contract of release 3 (§2, §4, §6, §9) as code: how a capture names its record, when
 * a record is active, and the label writes of each lifecycle step. Clients post and label in
 * `guide/*` themselves; `fixtures/guide.json` pins every rule here, and filip-stack's tests run it.
 */

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Field Guide's normalization of a learning before it is hashed. */
const normalizeLearning = (text: string) => text
  .normalize('NFC')
  .toLowerCase()
  .replace(/\s+/gu, ' ')
  .trim()
  .replace(/[.!?]+$/u, '')

/**
 * Why a repo has no project guidance channel, or null. Board 0.56.1 channel segments hold no `.` and
 * start with a letter or digit, so such a repo's guidance, captured or migrated, stays local.
 */
export const guideRepoRefusal = (repo: string) => (isGuideChannelRepo(repo.toLowerCase())
  ? null
  : 'Board 0.56.1 channel segments hold only a-z, 0-9, _, and -, starting with a letter or digit: guidance for this repo stays local')

/** The channel of a capture: `guide/global`, the project channel of an allowlisted repo, lowercased, or null when it has none. */
export const guideChannelFor = (repo?: string) => {
  if (repo === undefined) return 'guide/global'
  return guideRepoRefusal(repo) === null ? `guide/gh/${repo.toLowerCase()}` : null
}

/**
 * Field Guide's scope string for a guidance channel: `shared` for `guide/global`, and
 * `project:remote:github.com/<owner>/<repo>` for a project channel, lowercased, since a repo's
 * identity compares without case. Migration hashes an old record with the same string.
 */
export function fingerprintScope(channel: string) {
  if (channel === 'guide/global') return 'shared'
  if (!channel.startsWith('guide/gh/')) throw new Error(`not a guidance channel: ${channel}`)
  return `project:remote:github.com/${channel.slice('guide/gh/'.length).toLowerCase()}`
}

/** Field Guide's fingerprint formula, in hex: the same learning in the same scope and subject gets the same one. */
export const guideFingerprint = ({ channel, subject, text }: { channel: string; subject: string; text: string }) =>
  sha256([1, fingerprintScope(channel), subject, normalizeLearning(text)])

/** A captured record's `rid` and client ID: `g-` and the first 32 hex characters of its fingerprint. */
export const guideRid = (fingerprint: string) => `g-${fingerprint.slice(0, 32)}`

/**
 * A migrated record's channel and `rid`, from the plan's output record: a kept record's own source,
 * or a merged or rewritten record's planned text. It is the rid a fresh capture of that text gets,
 * so a later capture dedupes to it; the sources stay linked through `mig.<n>` and the source list.
 * A line edited in the migration preview keeps this rid; only its text changes. A project record
 * for a repo Board cannot name stays local.
 */
export function migratedRid(planned: { subject: string; text: string } & ({ scope: 'shared' } | { scope: 'project'; repo: string })):
  { channel: string; rid: string } | { refused: string | null } {
  const { subject, text } = planned
  const channel = guideChannelFor(planned.scope === 'shared' ? undefined : planned.repo)
  if (channel === null) return { refused: planned.scope === 'project' ? guideRepoRefusal(planned.repo) : null }
  return { channel, rid: guideRid(guideFingerprint({ channel, subject, text })) }
}

/**
 * Where an observation comes from: a harness session (the router's session key), which promotion
 * counts once, or a manual source with no session key, which it never counts (Field Guide's manual pointer).
 */
export type ObservationSource =
  | { kind: 'session'; harness: string; sessionId: string }
  | { kind: 'manual'; label: string }

/** `src` and `counts` of an observation. `src` hashes the source key, so no session ID reaches the board. */
export function observationSource(source: ObservationSource): Pick<ObservationLabels, 'src' | 'counts'> {
  const identity = source.kind === 'session'
    ? [source.harness, source.sessionId]
    : [source.label.normalize('NFC').trim().toLowerCase()]
  return { src: sha256([1, 'devchat-src', source.kind, ...identity]).slice(0, 32), counts: source.kind === 'session' ? '1' : '0' }
}

/** An observation's client ID: one per record, signal, and source, so a source counts once and a rerun replays. */
export const observationId = ({ rid, signal, src }: { rid: string } & Pick<ObservationLabels, 'signal' | 'src'>) =>
  `obs-${sha256([1, rid, signal, src]).slice(0, 32)}`

/** An observation reply under the record `rid`. A miss has the fixed text `miss` and no other words. */
export function observationPost(input: { rid: string; source: ObservationSource; ctx: ObservationLabels['ctx'] }
  & ({ signal: 'support'; text: string } | { signal: 'miss' })) {
  const { src, counts } = observationSource(input.source)
  return {
    id: observationId({ rid: input.rid, signal: input.signal, src }),
    text: input.signal === 'miss' ? 'miss' : input.text,
    labels: { signal: input.signal, src, ctx: input.ctx, counts } satisfies ObservationLabels,
  }
}

/**
 * The state a capture gives its record, in Field Guide's order: an active record stays active; an
 * explicit capture is active at once, a refine or contradict among them; any other refine or
 * contradict stays a candidate. Otherwise an inferred project record needs 2 counted observations
 * from distinct sources, and an inferred global one `generic` and counted observations from 2 `ctx`.
 */
export function promotedState({ current, explicit, relationship, channel, generic, observations }: {
  current: 'candidate' | 'active' | null
  explicit: boolean
  relationship: 'reinforces' | 'refines' | 'contradicts' | null
  channel: string
  generic: boolean
  observations: readonly ObservationLabels[]
}): 'candidate' | 'active' {
  if (current === 'active' || explicit) return 'active'
  if (relationship === 'refines' || relationship === 'contradicts') return 'candidate'
  const counted = observations.filter(({ signal, counts }) => signal === 'support' && counts === '1')
  if (channel !== 'guide/global') return new Set(counted.map(({ src }) => src)).size >= 2 ? 'active' : 'candidate'
  return generic && new Set(counted.map(({ ctx }) => ctx)).size >= 2 ? 'active' : 'candidate'
}

/**
 * Why a capture's text is refused, or null: over 400 UTF-16 code units, a NUL or lone surrogate
 * (Board stores neither), the reserved marker `[confirmed]` (§6), nothing left after
 * normalization, or the strict `general` guard.
 */
export function captureTextRefusal(text: string, guard: (text: string) => string | null): string | null {
  if (!fitsGuideText(text)) return `over ${guideTextMax} characters`
  if (!isStorable(text)) return 'holds a NUL character or a lone surrogate'
  if (text.includes('[confirmed]')) return 'holds the reserved marker [confirmed]'
  if (normalizeLearning(text) === '') return 'no learning in the text'
  return guard(text)
}

/**
 * Why Board 0.56.1 would not store `text` as written, or null. Board settles each mention when a
 * message is written: an `@handle` naming one actor it can see becomes `@[actor-id]`, which can
 * lengthen the text past 400 code units and change its fingerprint, and `@[…]` names an actor.
 * Board reads a mention where an `@` follows no word character, `@`, `.`, or `-` and starts a name
 * or `[`, outside code spans and fences (its `src/contract/mentions.ts`). This refuses every such
 * `@`, a superset of what Board rewrites, so guidance a UI edit writes is stored as the user wrote it.
 * The pattern keeps Board's flags, `i` without `u`: with both, `\w` also matches the Kelvin sign
 * (U+212A) and long s (U+017F), so `\u212A@user` would pass here while Board rewrites its mention.
 */
export function mentionRefusal(text: string): string | null {
  const prose = text.replace(/```[\s\S]*?```/gu, ' ').replace(/`[^`\n]*`/gu, ' ')
  return /(?<![\w@.-])@(?:\[|[a-z0-9])/i.test(prose) ? 'holds an @mention, which the board would rewrite' : null
}

const retiredStates: ReadonlySet<GuideState> = new Set(['superseded', 'withdrawn', 'archived'])

/**
 * What a capture does when a record already has its `rid`, as Field Guide does today. A candidate
 * or active record gains an observation (`promotedState` then decides an inferred capture's state).
 * Explicit means explicit on every path: an explicit capture of a candidate, or of an active record
 * that is not yet explicit, then makes it active and explicit by `explicitActivation`. A
 * retired record stays retired (§6): a withdrawn one tells the agent to ask the user (only the user's `guide undo` restores it), a superseded one names its
 * replacement, and an archived one returns to active only for an explicit capture, by `explicitActivation`.
 */
export function recapture({ labels, explicit }: { labels: LifecycleLabels & { rid: string; origin?: string | undefined }; explicit: boolean }):
  | { outcome: 'observe'; activate: GuideLabelChange | null }
  | { outcome: 'reactivate'; change: GuideLabelChange }
  | { outcome: 'refused'; message: string } {
  const { rid, state } = labels
  if (state === 'candidate' || state === 'active') {
    return { outcome: 'observe', activate: explicit && (state === 'candidate' || labels.origin !== 'explicit') ? explicitActivation(labels) : null }
  }
  if (state === 'withdrawn') return { outcome: 'refused', message: `${rid} was retired by the user; ask the user whether to restore it` }
  if (state === 'superseded') {
    return { outcome: 'refused', message: `${rid} is superseded by ${labels['superseded-by'] ?? 'another record'}, and a capture does not restore it` }
  }
  if (state === 'archived') {
    if (explicit) return { outcome: 'reactivate', change: explicitActivation(labels) }
    return { outcome: 'refused', message: `${rid} is archived, and only an explicit capture restores it` }
  }
  // Unreachable for a typed caller; a record whose labels were not parsed could still hold another state.
  return { outcome: 'refused', message: `${rid} has state ${String(state)}, which is not a guidance state, so a capture leaves it as it is` }
}

/**
 * The write when the user acts on an existing record: an explicit capture of a candidate, an
 * inferred active record, or an archived record, or a UI edit whose text reaches a record. It makes the record active and
 * `origin=explicit`, raises `act`, unsets `superseded-by`, and sets `extra`, on the condition of the
 * `state` and `act` read.
 */
function explicitActivation(labels: LifecycleLabels, extra: Record<string, string> = {}): GuideLabelChange {
  return lifecycleWrite(labels, { state: 'active', origin: 'explicit', ...extra }, labels['superseded-by'] === undefined ? [] : ['superseded-by'])
}

type EditedRecord = { channel: string; labels: LifecycleLabels & { rid: string; subject: string; edit?: string } & Record<string, string | undefined> }

/**
 * A UI edit of a record's text. Its `rid` is the one a capture of the edited text gets, and the
 * user's edit is explicit. `request` is the UI write's `ui-` ID and the edited record's `act` when
 * the user began the edit. `existing` is the record that already has the edit's rid, as read now
 * (its text and labels), or null. The writes run in order, each with `if` on the labels read, and
 * each sets `edit=<request ID>` on the record it writes:
 * 1. `post`, a new active record with `origin=explicit` and the edited record's subject, `generic`,
 *    `linked`, and triggers, when no record has the rid; otherwise `activate`, the
 *    `explicitActivation` of the existing record, whatever its state, unless this request already
 *    wrote it. Unlike an agent's capture, an edit reactivates a withdrawn or superseded record too:
 *    an edit back to an older wording finds the record the earlier edit superseded.
 * 2. `supersede`, the edited record superseded by the rid.
 * A retry of the same request rereads both records: a write that landed is not repeated, and once
 * both have, it is `unchanged`. A retry whose replacement is no longer active (another writer
 * retired it after this request wrote it) is a `conflict`, so the edited record stays in force. A `conflict` writes nothing: the edited record's `act` moved since
 * the user saw it (another write, or a later edit, came first), or the existing record's text is
 * another learning than the edit's (a migrated record that a preview edit reworded keeps its
 * planned rid). Refused: an edit of a record that is not active or a candidate, text a capture
 * refuses, and an edit that leaves the learning as it was, whose rid is the edited record's own.
 */
export function uiEdit({ request, edited, text, existing, created, guard }: {
  request: { id: string; act: string | null }
  edited: EditedRecord
  text: string
  existing: { text: string; labels: LifecycleLabels & { rid: string; edit?: string } } | null
  created: string
  guard: (text: string) => string | null
}):
  | { outcome: 'edit'; rid: string; post: ReturnType<typeof captureRecord> | null; activate: GuideLabelChange | null; supersede: GuideLabelChange }
  | { outcome: 'unchanged'; rid: string }
  | { outcome: 'conflict'; message: string }
  | { outcome: 'refused'; message: string } {
  const { channel, labels } = edited
  const refused = captureTextRefusal(text, guard)
  if (refused !== null) return { outcome: 'refused', message: `the edited text is refused: ${refused}` }
  const rid = guideRid(guideFingerprint({ channel, subject: labels.subject, text }))
  if (rid === labels.rid) return { outcome: 'refused', message: `the edit leaves the learning of ${rid} as it was` }
  if (existing !== null && normalizeLearning(existing.text) !== normalizeLearning(text)) {
    return { outcome: 'conflict', message: `${rid} holds other wording than this edit: nothing is written` }
  }
  if (labels.edit === request.id && labels.state === 'superseded' && labels['superseded-by'] === rid) return { outcome: 'unchanged', rid }
  // A retry after this request's first write: its replacement must still be in force. Another
  // writer may have retired it since, and superseding the edited record then would leave neither.
  if (existing !== null && existing.labels.edit === request.id && existing.labels.state !== 'active') {
    return { outcome: 'conflict', message: `${rid} is ${existing.labels.state} since this edit wrote it: nothing is written` }
  }
  if ((labels.act ?? null) !== request.act) {
    return { outcome: 'conflict', message: `${labels.rid} changed since the edit began (act ${labels.act ?? 'unset'}, the edit saw ${request.act ?? 'unset'}): nothing is written` }
  }
  const supersede = guideLifecycle.supersede(labels, rid)
  if (supersede === null) return { outcome: 'refused', message: `${labels.rid} is ${labels.state}, and only an active or candidate record can be edited` }
  const stamped = { ...supersede, set: { ...supersede.set, edit: request.id } }
  if (existing !== null) {
    const activate = existing.labels.edit === request.id ? null : explicitActivation(existing.labels, { edit: request.id })
    return { outcome: 'edit', rid, post: null, activate, supersede: stamped }
  }
  const post = captureRecord({
    channel,
    subject: labels.subject,
    text,
    state: 'active',
    origin: 'explicit',
    generic: labels.generic === '1',
    created,
    linked: labels.linked === undefined ? [] : labels.linked.split(','),
    triggers: Object.keys(labels).filter((key) => key.startsWith('trigger.')).map((key) => key.slice('trigger.'.length)),
  })
  return { outcome: 'edit', rid, post: { ...post, labels: { ...post.labels, edit: request.id } }, activate: null, supersede: stamped }
}

/** The root a capture posts, with client ID equal to its `rid`. `state` comes from `promotedState`. */
export function captureRecord({ channel, subject, text, state, origin, generic, created, linked = [], triggers = [] }: {
  channel: string
  subject: string
  text: string
  state: 'candidate' | 'active'
  origin: 'explicit' | 'inferred'
  generic: boolean
  created: string
  linked?: readonly string[]
  triggers?: readonly string[]
}) {
  const rid = guideRid(guideFingerprint({ channel, subject, text }))
  const labels: GuideRecordLabels = {
    rid,
    state,
    ...(state === 'active' ? { act: '1' } : {}),
    subject,
    origin,
    ...(generic ? { generic: '1' } : {}),
    created,
    ...(linked.length > 0 ? { linked: linked.join(',') } : {}),
    ...Object.fromEntries(triggers.map((event) => [`trigger.${event}`, '1'])),
  }
  return { channel, id: rid, text, labels }
}

/**
 * A Board label write. `if` holds the labels as the writer read them, a value or null for unset,
 * so a write from a stale read answers 409 `label_conflict` and changes nothing.
 */
export type GuideLabelChange = { set?: Record<string, string>; unset?: string[]; if?: Record<string, string | null> }

type LifecycleLabels = { state: GuideState; act?: string | undefined; 'superseded-by'?: string | undefined }

/** Each lifecycle write raises `act` by one, from the value it read, and holds on `state` and `act` (§6, §7). */
function lifecycleWrite(labels: LifecycleLabels, set: Record<string, string>, unset: string[] = []): GuideLabelChange {
  return {
    set: { ...set, act: String(Number(labels.act ?? '0') + 1) },
    ...(unset.length > 0 ? { unset } : {}),
    if: { state: labels.state, act: labels.act ?? null },
  }
}

/**
 * The label write of each lifecycle step, or null when the record's state does not allow it.
 * - `promote`: candidate to active.
 * - `retire`: active or candidate to withdrawn.
 * - `undo`: a retired record (superseded, withdrawn, archived) back to active, without `superseded-by`.
 * - `supersede`: active or candidate to superseded, with `superseded-by` naming the replacement.
 */
export const guideLifecycle = {
  promote: (labels: LifecycleLabels) => (labels.state === 'candidate' ? lifecycleWrite(labels, { state: 'active' }) : null),
  retire: (labels: LifecycleLabels) =>
    (labels.state === 'active' || labels.state === 'candidate' ? lifecycleWrite(labels, { state: 'withdrawn' }) : null),
  undo: (labels: LifecycleLabels) => (retiredStates.has(labels.state)
    ? lifecycleWrite(labels, { state: 'active' }, labels['superseded-by'] === undefined ? [] : ['superseded-by'])
    : null),
  supersede: (labels: LifecycleLabels, replacement: string) => (labels.state === 'active' || labels.state === 'candidate'
    ? lifecycleWrite(labels, { state: 'superseded', 'superseded-by': replacement })
    : null),
} as const

/** A pin or unpin: no `act` change and no condition, since a pin grants nothing (§6). */
export const pinChange = (pin: boolean): GuideLabelChange => (pin ? { set: { pin: '1' } } : { unset: ['pin'] })
