import type { DeliveryState } from '../../src/shared/delivery.ts'
import type { T3State } from '../../src/server/t3-port.ts'
import type { Harness, UserWrite } from '../../src/shared/layout.ts'

/** A board post as the UI route answers it; the fields the UI reads. */
export type Message = {
  id: string
  channel: string
  text: string
  /** The thread's root, or null for a root. */
  re: string | null
  labels: Record<string, string>
  createdAt: string
}
/** A thread at a glance: its root, its reply count, and its newest reply. */
/** `turn` comes with Needs you only: the post the root's `turn` label names, if any. */
export type ThreadSummary = { message: Message; replies: number; last: Message | null; turn?: Message | null }
export type Thread = { root: Message; replies: Message[] }
export type NeedsYou = { open: ThreadSummary[]; answered: ThreadSummary[] }
/** A channel's tabs, each a board channel: Messages lists `msg`. */
export type Tab = 'messages' | 'todos' | 'work'
const tabChannel = { messages: 'msg', todos: 'todos', work: 'work' } as const satisfies Record<Tab, string>
/** Whether the app's T3 token works (§13): `off` while no coordinator is configured. */
export type { T3State }
/** Where a delivery the bridge took up stands (`GET /api/ui/deliveries`, docs/layout.md "UI route"). */
export type { DeliveryState }

/** The host can't be reached: the network failed, or `tailscale serve` found no app behind it. */
export class Unreachable extends Error {
  constructor() {
    super("devchat can't be reached")
  }
}

/** The app answered a read with an error. */
export class ReadError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/**
 * The page is open at an address the app does not answer, such as `localhost` for a host that takes
 * only its tailnet name. `hosts` lists the addresses it does answer, when it says: only the dev host does.
 */
export class WrongHost extends ReadError {
  readonly hosts: string[]
  constructor(hosts: string[] = []) {
    super(403, 'devchat refused a read (403): wrong host')
    this.hosts = hosts
  }
}

const isUnreachable = (status: number) => status === 502 || status === 504

/** One read under `/api/ui/`. */
export async function read<T>(path: string): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api/ui/${path}`, { headers: { Accept: 'application/json' }, cache: 'no-store' })
  } catch {
    throw new Unreachable()
  }
  if (isUnreachable(response.status)) throw new Unreachable()
  if (!response.ok) {
    const body = await errorBody(response)
    if (response.status === 403 && body.error === 'wrong host') throw new WrongHost(body.hosts)
    throw new ReadError(response.status, `devchat refused a read (${response.status}): ${body.error ?? (response.statusText || 'no reason given')}`)
  }
  return response.json() as Promise<T>
}

/** An error answer's reason, and the addresses a `wrong host` refusal names, as far as the body says. */
async function errorBody(response: Response): Promise<{ error?: string; hosts?: string[] }> {
  try {
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null || !('error' in body) || typeof body.error !== 'string') return {}
    const hosts = 'hosts' in body && Array.isArray(body.hosts) ? body.hosts.filter((host): host is string => typeof host === 'string') : undefined
    return { error: body.error, ...(hosts ? { hosts } : {}) }
  } catch {
    // A body that is not JSON, such as a proxy's error page, says nothing more than the status.
    return {}
  }
}

const errorText = async (response: Response) => (await errorBody(response)).error ?? (response.statusText || 'no reason given')

/** One thread, or null when the board has no thread with this rid. */
export async function readThread(rid: string): Promise<Thread | null> {
  try {
    return await read<Thread>(`thread?rid=${encodeURIComponent(rid)}`)
  } catch (error) {
    if (error instanceof ReadError && error.status === 404) return null
    throw error
  }
}

/**
 * The app's T3 connection (`GET /api/ui/t3`): its state, when its token expires, and the level an
 * approval code must be for. `off` while T3 and the coordinator are not both configured.
 */
export type T3Info = { state: T3State; expiresAt?: string; access?: string; reason?: 'unanswered' }

export async function readT3State(): Promise<T3Info> {
  const body = await read<{ state?: unknown; expiresAt?: unknown; access?: unknown; reason?: unknown }>('t3')
  const state = body.state === 'connected' || body.state === 'not-connected' || body.state === 'mode-denied' ? body.state : 'off'
  return {
    state,
    ...(typeof body.expiresAt === 'string' && !Number.isNaN(Date.parse(body.expiresAt)) ? { expiresAt: body.expiresAt } : {}),
    ...(typeof body.access === 'string' ? { access: body.access } : {}),
    ...(state === 'not-connected' && body.reason === 'unanswered' ? { reason: 'unanswered' as const } : {}),
  }
}

/** Hands the app an approval code T3 made (P4). Null once it connected, else what to tell the user; no message repeats the code. */
export async function connectT3(code: string): Promise<string | null> {
  let response: Response
  try {
    response = await fetch('/api/ui/t3/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ code }),
      cache: 'no-store',
      // The code goes to this route alone: a redirect would carry it, body and all, somewhere else.
      redirect: 'error',
    })
  } catch {
    return "devchat can't be reached. Try again when it's back."
  }
  if (response.ok) return null
  if (response.status === 400) return 'T3 refused this code. Make a new one at the level shown, and paste it within 5 minutes: each code works once.'
  if (response.status === 404) return 'T3 is off on this host.'
  if (response.status === 503) return "T3 didn't finish the approval. Check that T3 is running, then try again with a new code."
  if (isUnreachable(response.status) || response.status >= 500) return 'devchat had an error. Try again with a new code.'
  return `devchat refused it (${response.status}).`
}

/** The most messages one deliveries read asks about, as the UI route allows. */
export const maxDeliveries = 50

/**
 * Each delivery's state by message rid, for the messages the bridge took up (the others are
 * absent), and how many Send again requests the bridge has sent for each held one.
 */
export type DeliveryRead = { deliveries: Record<string, DeliveryState>; resends: Record<string, number> }

/** Read with no rids too: the answer adds the deliveries that show asked or not, such as a watched one whose message has `fwd`. */
export async function readDeliveries(rids: string[]): Promise<DeliveryRead> {
  const query = new URLSearchParams(rids.slice(0, maxDeliveries).map((rid) => ['rid', rid]))
  const body = await read<Partial<DeliveryRead>>(`deliveries?${query}`)
  return { deliveries: body.deliveries ?? {}, resends: body.resends ?? {} }
}

/** Up to this many pages of a channel list, 50 threads each. */
const maxPages = 10

/**
 * A channel's open or resolved threads in one tab. #global (`repo` null) is the threads with no
 * `repo` label: Board can't query a missing label, so this reads the tab's pages and keeps those.
 */
export async function readChannel({ tab, repo, resolved }: { tab: Tab; repo: string | null; resolved: boolean }) {
  const threads: ThreadSummary[] = []
  let before: string | null = null
  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams({ channel: tabChannel[tab] })
    if (repo) query.set('repo', repo)
    if (resolved) query.set('resolved', '1')
    if (before) query.set('before', before)
    const body: { threads: ThreadSummary[]; older: string | null } = await read(`threads?${query}`)
    threads.push(...body.threads)
    before = body.older
    if (!before) break
  }
  return repo ? threads : threads.filter(({ message }) => !message.labels.repo)
}

/** A UI write without its rid: the rid belongs to the write's lifetime, not its content. */
export type Draft = UserWrite extends infer W ? (W extends unknown ? Omit<W, 'rid'> : never) : never

/**
 * A new rid in the UI namespace: `ui-` and a lowercase version 4 UUID. `crypto.randomUUID` needs a
 * secure context, which a dev server on a tailnet address is not, so this builds it from random bytes.
 */
export function newRid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `ui-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * What a write came to. `written` is false when the board certainly holds nothing for this rid, so
 * a new attempt may take a new one; it is unknown after a network failure or a server error, when
 * only a retry with the same rid and body is safe.
 */
/**
 * A write's answer. `settled` is set only when the answer proves this rid's fate: 200 or 201 wrote
 * it, and 400, 409, or 422 refused this very body, so it can never be written. Anything else, such
 * as a network failure, a 503, or another server error, leaves the outcome unknown.
 */
export type WriteOutcome =
  /** `state` is what the app says came of it, such as `used` for a Send again already sent. */
  | { ok: true; state?: string }
  | { ok: false; settled: boolean; message: string }

/** The answers that refuse a body for good: an invalid write, a rid conflict, or the text guard. */
const settles = new Set([400, 409, 422])

/** What each refusal tells the user. None repeats the refused text: it may hold a secret. */
const refusals: Record<string, string> = {
  conflict: 'Not saved: an earlier send of this message may already be on the board. Check the thread, then send again.',
  repo: "Not saved: devchat takes only a GitHub repo name whose owner is on the host's allowlist.",
  re: 'Not saved: the question changed while you wrote. Read the new question, then send again.',
  root: 'Not saved: this thread is no longer on the board.',
  invalid: 'Not saved: the board refused this text.',
  delivery: 'Not sent again: this message is no longer waiting to be sent again.',
  stop: 'Not stopped: this message is no longer paused or waiting on a check.',
}

/**
 * What each Send work refusal tells the user, by the route's `refused` (docs/layout.md "UI route").
 * None quotes T3: the route answers in fixed words.
 */
const launchRefusals: Record<string, string> = {
  machine: 'Not started: that machine is no longer in the host\'s machine map. Pick another.',
  offline: 'Not started: the machine went offline. Pick another, or try again when it\'s back.',
  'link-expired': 'Not started: the host\'s link to the machine expired. Link it again in T3 Code on the host.',
  project: 'Not started: the repo is no longer in that machine\'s T3 projects. Pick the repo again.',
  repo: 'Not started: that repo\'s owner is not on the host\'s allowlist.',
  model: 'Not started: that model is no longer offered. Pick another.',
  conflict: 'Not started: an earlier send of this work may already be on the board. Check the Work tab, then send again.',
}

/** Sends one UI write (§12, docs/layout.md "UI route"). The browser adds `Origin` and `Sec-Fetch-Site`. */
export async function sendWrite(body: UserWrite): Promise<WriteOutcome> {
  const kept = body.kind === 'react' ? 'Your answer' : 'Your text'
  let response: Response
  try {
    response = await fetch('/api/ui/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    })
  } catch {
    return { ok: false, settled: false, message: `Not sent: devchat can't be reached. ${kept} is kept; retry when it's back.` }
  }
  if (response.status === 200 || response.status === 201) {
    const body: unknown = await response.json().catch(() => null)
    const state = typeof body === 'object' && body !== null && 'state' in body && typeof body.state === 'string' ? body.state : undefined
    return { ok: true, ...(state ? { state } : {}) }
  }
  const launch = body.kind === 'launch'
  if (launch && (response.status === 503 || response.status === 404)) {
    const why = response.status === 404 ? 'T3 is off on this host' : 'T3 didn\'t answer'
    return { ok: false, settled: false, message: `Not started: ${why}. ${kept} is kept; retry to send it once.` }
  }
  if (response.status === 503) {
    return { ok: false, settled: false, message: `Not sent: devchat's text guard isn't loaded, so it refuses every write until the host is fixed. ${kept} is kept; retry then.` }
  }
  if (isUnreachable(response.status) || response.status >= 500) {
    return { ok: false, settled: false, message: `Not sent: devchat had an error. ${kept} is kept; retry to send it once.` }
  }
  const reason = await refusalOf(response)
  if (response.status === 422) {
    const why = reason.detail ? ` (${reason.detail})` : ''
    return { ok: false, settled: true, message: `Not saved: the text guard refused this text${why}. Remove that part and send again.` }
  }
  // A Stop trying the bridge refuses is not a Send again: its own words.
  const refused = body.kind === 'stop' && reason.refused === 'delivery' ? 'stop' : reason.refused
  const message = (refused && (launch ? launchRefusals : refusals)[refused]) ?? `Not saved: devchat refused this write (${response.status}).`
  return { ok: false, settled: settles.has(response.status), message }
}

/** The route's refusal and, for the guard, its reason, such as "credential assignment". */
async function refusalOf(response: Response): Promise<{ refused?: string; detail?: string }> {
  try {
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return {}
    const refused = 'refused' in body && typeof body.refused === 'string' ? body.refused : undefined
    const error = 'error' in body && typeof body.error === 'string' ? body.error : ''
    // The guard's error is "the guard refused the text: <reason>"; the reason names a kind, never the text.
    const detail = refused === 'guard' ? error.split(': ').at(-1) : undefined
    return { ...(refused ? { refused } : {}), ...(detail ? { detail } : {}) }
  } catch {
    return {}
  }
}

/** Whether the host sends push notifications, and the VAPID key a browser subscribes with (§14). */
export type PushInfo = { enabled: true; publicKey: string } | { enabled: false; publicKey: null }

export const readPush = () => read<PushInfo>('push')

/** Whether the app still keeps this browser's push subscription, with the same keys; null when it can't say. */
export async function isPushSubscribed(body: PushSubscriptionJSON, signal?: AbortSignal): Promise<boolean | null> {
  try {
    const response = await fetch('/api/ui/push/subscribed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) return null
    const { subscribed } = (await response.json()) as { subscribed?: unknown }
    return typeof subscribed === 'boolean' ? subscribed : null
  } catch {
    return null
  }
}

/**
 * Hands the app a browser's push subscription, or asks it to drop one. Null when the app took it,
 * else what to tell the user; no message repeats the endpoint.
 */
export async function sendPushSubscription(method: 'POST' | 'DELETE', body: PushSubscriptionJSON | { endpoint: string }): Promise<string | null> {
  let response: Response
  try {
    response = await fetch('/api/ui/push/subscriptions', {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    })
  } catch {
    return "devchat can't be reached. Try again when it's back."
  }
  if (response.ok) return null
  if (isUnreachable(response.status) || response.status >= 500) return 'devchat had an error. Try again.'
  if (response.status === 404) return 'Notifications are off on this host.'
  if (response.status === 409) return 'This host already sends notifications to 20 devices. Turn them off on one you no longer use.'
  if (response.status === 400) return "This browser's push service isn't one devchat sends to."
  return `devchat refused it (${response.status}).`
}

/** A guidance record as `GET /api/ui/guide` answers it: the record's root (D3.2, docs/layout.md "Guidance writes"). */
export type GuideRecord = { id: string; channel: string; text: string; labels: Record<string, string>; createdAt: string }
/** The listed guidance channels, the one read, and its records, one per `rid`. */
export type GuideRead = { channels: string[]; channel: string; records: GuideRecord[] }

export const readGuide = (channel: string | null) =>
  read<GuideRead>(`guide${channel ? `?channel=${encodeURIComponent(channel)}` : ''}`)

/** A guidance write. */
export type GuideWriteBody = Extract<UserWrite, { kind: 'guide-edit' | 'guide-retire' | 'guide-undo' | 'guide-pin' }>

/**
 * What a guidance write came to: the record it acted on, or why not. `refused` is the route's
 * reason, and `record` the record as it is now when the write met a newer one (`stale`) or a state
 * that does not allow it (`state`). `settled` as for `WriteOutcome`: only an unsettled write may be
 * retried, with the same rid.
 */
export type GuideOutcome =
  | { ok: true; record: GuideRecord }
  | { ok: false; settled: boolean; message: string; refused?: string; record?: GuideRecord }

/** What each guidance refusal tells the user. None repeats the text: it may hold a secret. */
const guideRefusals: Record<string, string> = {
  stale: 'Not saved: this guidance changed since it loaded. It now shows the current version.',
  state: 'Not saved: this guidance is no longer in a state that allows it. It now shows the current version.',
  record: 'Not saved: this guidance is no longer on the board.',
  channel: "Not saved: devchat doesn't list this guidance channel.",
  wording: 'Not saved: another record already holds this learning in other words. Reword the edit, then save again.',
  taken: 'Not saved: the board keeps a deleted record with this wording. Reword the edit, then save again.',
  invalid: 'Not saved: the board refused this text.',
  incomplete: 'Saved only in part: check both records below.',
}

/** Why the route refused an edit's text, from its reason, which names a kind, never the text. */
function textRefusal(error: string) {
  if (error.includes('over 400')) return 'Not saved: the text is over 400 characters. Shorten it, then save again.'
  if (error.includes('[confirmed]')) return 'Not saved: guidance can’t hold the marker [confirmed]. Remove it, then save again.'
  if (error.includes('as it was')) return 'Not saved: the edit changes only case, spacing, or end punctuation. Change the wording, then save again.'
  if (error.includes('no learning')) return 'Not saved: the text is empty.'
  return 'Not saved: the board can’t store this text.'
}

/**
 * How long a guidance write may take, its answer's body included. The Guidance tab holds every
 * action while one is in flight, so a request that never settles must not hold them for good.
 */
export const guideWriteDeadline = 30_000

/** Sends one guidance write through `POST /api/ui/posts`, and reads the record the answer carries. */
export async function sendGuideWrite(body: GuideWriteBody): Promise<GuideOutcome> {
  // A timer, not `AbortSignal.timeout`, so a test's fake clock reaches it.
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), guideWriteDeadline)
  let response: Response
  let answer: { record?: GuideRecord; refused?: string; error?: string }
  try {
    response = await fetch('/api/ui/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: deadline.signal,
    })
    answer = await response.json().catch(() => {
      if (deadline.signal.aborted) throw deadline.signal.reason
      return {}
    })
  } catch {
    // Unsettled either way: the write may have landed, so a retry sends the same rid.
    return deadline.signal.aborted
      ? { ok: false, settled: false, message: "Not saved: devchat didn't answer in time. Retry to send it once." }
      : { ok: false, settled: false, message: "Not saved: devchat can't be reached. Retry when it's back." }
  } finally {
    clearTimeout(timer)
  }
  if (response.status === 200 || response.status === 201) {
    return answer.record ? { ok: true, record: answer.record } : { ok: false, settled: false, message: 'devchat answered without the record. Reload to check.' }
  }
  if (response.status === 503) return { ok: false, settled: false, message: "Not saved: devchat's text guard isn't loaded. Retry once the host is fixed." }
  if (isUnreachable(response.status) || response.status >= 500) return { ok: false, settled: false, message: 'Not saved: devchat had an error. Retry to send it once.' }
  const record = answer.record ? { record: answer.record } : {}
  const refused = answer.refused ? { refused: answer.refused } : {}
  if (response.status === 422) {
    // The guard's error is "the guard refused the text: <reason>"; the reason names a kind, never the text.
    const why = answer.error?.split(': ').at(-1)
    return { ok: false, settled: true, message: `Not saved: the text guard refused this text${why ? ` (${why})` : ''}. Remove that part and save again.`, ...refused }
  }
  const message = (answer.refused === 'text' ? textRefusal(answer.error ?? '') : answer.refused && guideRefusals[answer.refused])
    ?? `Not saved: devchat refused this write (${response.status}).`
  return { ok: false, settled: settles.has(response.status) || response.status === 404, message, ...refused, ...record }
}

/** A machine Send work can start a thread on, and whether T3 reaches it now (`GET /api/ui/send-work`). */
export type LaunchMachine = { name: string; state: 'reachable' | 'offline' | 'link-expired' }
/** A model Send work offers, `<provider instance>/<model>`, and the harness it runs in. */
export type LaunchModel = { model: string; harness: Harness }
/** A T3 project on a machine whose repo may appear on the board (`GET /api/ui/send-work/projects`). */
export type LaunchProject = { projectId: string; title: string; repo: string }
/** A Send work read: its value, or why not, with the route's `refused` when it gave one. */
export type LaunchRead<T> = { ok: true; value: T } | { ok: false; refused: string | undefined }

/** One Send work read. Unlike `read`, a refusal is an answer the sheet shows in place, not a page error. */
async function readLaunch<T>(path: string): Promise<LaunchRead<T>> {
  let response: Response
  try {
    response = await fetch(`/api/ui/${path}`, { headers: { Accept: 'application/json' }, cache: 'no-store' })
  } catch {
    return { ok: false, refused: 'unreachable' }
  }
  if (response.ok) return { ok: true, value: await response.json() as T }
  if (isUnreachable(response.status)) return { ok: false, refused: 'unreachable' }
  return { ok: false, refused: (await refusalOf(response)).refused }
}

/** The machines of the host's map, each with its state, and the launch models, in order. */
export const readSendWork = () => readLaunch<{ machines: LaunchMachine[]; models: LaunchModel[] }>('send-work')
/** The projects Send work can start a thread in on a machine. */
export const readLaunchProjects = async (machine: string): Promise<LaunchRead<LaunchProject[]>> => {
  const read = await readLaunch<{ projects: LaunchProject[] }>(`send-work/projects?machine=${encodeURIComponent(machine)}`)
  return read.ok ? { ok: true, value: read.value.projects } : read
}
