import { board, BoardError, type Board } from '@vercel/board'
import { createECDH } from 'node:crypto'
import { Agent, request } from 'node:https'
import webPush from 'web-push'
import { z } from 'zod'
import { channels } from '../shared/layout.ts'
import { createBoardPort } from './board-port.ts'
import { readPrivateFile, writePrivateFile } from './private-file.ts'
import { reminderPrefix } from './t3-port.ts'
import { allThreads, findOwn, setLabelsUnlessDeleted } from './writer.ts'

/** The only texts a push carries (§14): never a question, repo, or machine. */
const pushText = {
  blocked: 'An agent is waiting on you',
  /** The T3 token reminder's text, from 3 days before the token expires. */
  reconnect: 'Reconnect devchat to T3',
} as const
export type PushText = typeof pushText[keyof typeof pushText]

/** The VAPID subject: the public project URL (§14), so a push service can reach the project, not the user. */
const vapidSubject = 'https://github.com/filipgutica/devchat'
export const maxSubscriptions = 20
const maxEndpoint = 2048

/** One or more DNS labels (RFC 1123), then the service's domain. */
const under = (domain: string) => new RegExp(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+${domain.replaceAll('.', '\\.')}$`)
const apple = under('push.apple.com')
const windows = under('notify.windows.com')
/**
 * The push services a browser subscribes with: Apple, Google, Mozilla, and Microsoft. A host name
 * over 253 characters is refused too: web-push's parser drops one, and every send would fail.
 */
const isPushHost = (host: string) => host.length <= 253 && (host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
  || apple.test(host) || windows.test(host))

/**
 * The endpoint as the URL parser normalizes it, or null unless it is `https` on port 443 at a push
 * service on the list, with no user information or fragment, and at most 2,048 characters before
 * and after.
 */
function pushEndpoint(raw: string) {
  if (raw.length > maxEndpoint || !URL.canParse(raw)) return null
  const url = new URL(raw)
  // The parser drops an explicit default port, so an empty port is 443.
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || url.href.includes('#') || !isPushHost(url.hostname)) return null
  return url.href.length > maxEndpoint ? null : url.href
}

const endpoint = z.string().transform((raw, context) => pushEndpoint(raw) ?? (context.addIssue({ code: 'custom', message: 'not a push service endpoint devchat accepts' }), z.NEVER))
/**
 * Unpadded base64url of exactly `bytes` bytes, in its one canonical spelling, as a browser sends it:
 * another spelling of the same bytes would count as another key wherever keys are compared.
 */
const base64url = (bytes: number) => z.string()
  .regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`), `${bytes} bytes of base64url`)
  .refine((key) => Buffer.from(key, 'base64url').toString('base64url') === key, 'canonical base64url')

/** An ECDH key pair to try points against: one not on P-256 fails every send's encryption. */
const curve = createECDH('prime256v1')
curve.generateKeys()
/** Whether the bytes are an uncompressed point on P-256. */
function isP256Point(key: string) {
  const point = Buffer.from(key, 'base64url')
  if (point[0] !== 0x04) return false
  try {
    curve.computeSecret(point)
    return true
  } catch {
    return false
  }
}

/** A browser's `PushSubscription.toJSON()`: the endpoint and its keys, a P-256 point and a 16-byte secret. */
export const pushSubscriptionSchema = z.object({
  endpoint,
  expirationTime: z.number().int().nonnegative().nullable(),
  keys: z.object({ p256dh: base64url(65).refine(isP256Point, 'a P-256 public key'), auth: base64url(16) }).strict(),
}).strict()
export type PushSubscription = z.infer<typeof pushSubscriptionSchema>
export const pushEndpointSchema = z.object({ endpoint }).strict()

const vapidKeys = z.object({ publicKey: z.string().min(1), privateKey: z.string().min(1) }).strict()
type VapidKeys = z.infer<typeof vapidKeys>
/**
 * A subscription as `push.json` keeps it. `delivered` lists the turns it took whose item is not
 * `pushed` yet, so a loop sends each turn only to the subscriptions still missing it.
 */
const storedSubscription = pushSubscriptionSchema.extend({ delivered: z.array(z.string()) })
type StoredSubscription = z.infer<typeof storedSubscription>
/**
 * `decided` lists the turns every kept subscription had when push last checked, whose item it has
 * not yet seen marked `pushed`: no subscription is sent them again, whatever enrolls later.
 */
const storeSchema = z.object({ vapid: vapidKeys, subscriptions: z.array(storedSubscription).max(maxSubscriptions), decided: z.array(z.string()) }).strict()
type Store = z.infer<typeof storeSchema>
/** `push.json` as read: a subscription is checked on its own, so one devchat no longer accepts is dropped, not the file. */
const storeFileSchema = storeSchema.extend({ subscriptions: z.array(z.unknown()).max(maxSubscriptions) })

/**
 * The same subscription: its endpoint and both keys. A browser that renews one keeps the endpoint
 * and changes a key, so a send made before the renewal says nothing about the renewed one.
 */
const sameSubscription = (a: PushSubscription, b: PushSubscription) => a.endpoint === b.endpoint && a.keys.p256dh === b.keys.p256dh && a.keys.auth === b.keys.auth

/**
 * Sends one push and answers the push service's HTTP status; rejects when no answer came. `signal`
 * aborts at the send's deadline. Tests pass a fake: nothing in a test reaches a push service.
 */
export type PushSend = (input: { subscription: PushSubscription; text: PushText; vapid: VapidKeys; signal: AbortSignal }) => Promise<number>

/** How long one send may take, start to answer, before push counts it as failed. */
const sendDeadline = 10_000

/**
 * Push's own connections. Node's environment proxy (`NODE_USE_ENV_PROXY` with `HTTPS_PROXY`) applies
 * only to its global agent, so a push goes straight to the push service whatever the environment says.
 */
const direct = new Agent()

/**
 * Sends one push. `web-push` encrypts the text and signs the VAPID header, the only credential; the
 * app makes the one `https` request itself, over `direct`, and follows no redirect. It answers the
 * status once the response's headers arrive and reads no body, so a body that stalls or breaks off
 * holds nothing up, and `signal` ends the request.
 */
export const sendWebPush: PushSend = ({ subscription, text, vapid, signal }) => new Promise((resolve, reject) => {
  const { endpoint, method, headers, body } = webPush.generateRequestDetails(subscription, text, {
    vapidDetails: { subject: vapidSubject, ...vapid },
    TTL: 24 * 60 * 60,
    urgency: 'high',
  })
  const sent = request(endpoint, { method, headers, agent: direct, signal }, (response) => {
    resolve(response.statusCode ?? 0)
    response.destroy()
  })
  sent.on('error', reject)
  sent.end(body ?? undefined)
})

/** Rejects with the signal's reason once it aborts. */
const aborted = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))

/** A push service's answer for a subscription it no longer has (§14): the app deletes it. */
const isGone = (status: number) => status === 404 || status === 410

/** Why a send failed, for the log: a status or an error code, never the endpoint, a key, or a response body. */
const failure = (outcome: number | unknown) => typeof outcome === 'number' ? `status ${outcome}`
  : outcome instanceof Error && 'code' in outcome && typeof outcome.code === 'string' ? outcome.code
    : outcome instanceof Error && outcome.name === 'TimeoutError' ? 'no answer in time' : 'no answer'

/**
 * `push.json`, or null when there is none. It holds the VAPID private key, so it must be a regular
 * file only its owner can read or write (`readPrivateFile`). A refusal stops the app with fixed text.
 */
async function readStore(file: string): Promise<Store | null> {
  const text = await readPrivateFile(file)
  if (text === null) return null
  // A file that does not parse stops the app: new keys would orphan every subscription. The error
  // is fixed text, since a parse error can quote the file, which holds the private key.
  let parsed: z.infer<typeof storeFileSchema>
  try {
    parsed = storeFileSchema.parse(JSON.parse(text))
  } catch {
    throw new Error(`${file} does not parse: fix or remove it`)
  }
  // A subscription a later release checks more strictly, such as a key off the curve, could never
  // take a push: it goes, so the others still get theirs. The log names none of it.
  const subscriptions = parsed.subscriptions.flatMap((one) => {
    const checked = storedSubscription.safeParse(one)
    return checked.success ? [checked.data] : []
  })
  const dropped = parsed.subscriptions.length - subscriptions.length
  if (dropped > 0) console.error(`devchat: push dropped ${dropped} subscription${dropped === 1 ? '' : 's'} in push.json that devchat no longer accepts`)
  return { ...parsed, subscriptions }
}

/** Writes the store as a new file, mode 600, then renames it into place. */
const writeStore = (file: string, store: Store) => writePrivateFile(file, JSON.stringify(store))

type PushOptions = {
  /** `push.enabled` from the host's settings; off, the app keeps no keys and sends nothing. */
  enabled: boolean
  /** `push.json` in the app's state directory: the VAPID key pair and the subscriptions, mode 600. */
  file: string
  send?: PushSend
  /** Milliseconds one send may take, start to answer; 10 seconds unless a test sets it. */
  deadline?: number
  openBoard?: () => Board
  /**
   * The T3 token reminder due now (§14, P4): its key, `reconnect@<expiresAt>`, from 3 days before the
   * token expires, or null. A new token has a new key, so each token is reminded of once. Without
   * it, as while T3 is off, push sends no reminder and keeps the records of the last one.
   */
  reminder?: () => Promise<string | null>
}

/**
 * Push (§14). With `enabled`, the first start creates a VAPID key pair in `file`, beside which the
 * browsers' subscriptions are kept, at most 20. `run`, started after each state writer pass and
 * not awaited, pushes once for each blocked ask: a work item with `ask=open` whose `turn` post carries
 * `block=1`, and whose `pushed` label is not that turn. Each subscription gets the turn once: a send
 * it took is recorded in its `delivered` right after, and only subscriptions missing the turn are
 * sent to, so one that keeps failing is retried without the others hearing again. `pushed=<turn>`
 * is set once at least one subscription is kept and every one has the turn, a decision `push.json`
 * records before the label is written. A crash between a send and its record
 * sends again to that subscription: a second notification is accepted, a lost one is not. Off, it
 * accepts no subscription and sends nothing.
 *
 * The T3 reminder (`reminder`) rides the same pass and the same records: its key takes the place of a
 * turn in `delivered` and `decided`. Once every kept subscription has it, `decided` holds it and no
 * pass sends it again, also after a restart or a pass with T3 off. The records of a token's key go
 * only once another token's key is due, so turning T3 off and on again with the same token sends no
 * second reminder. The crash rule above holds for it too: a crash between a device's 2xx and its
 * record sends that device one more. No rid holds `@`, so the key never names a turn.
 */
export async function createPush({ enabled, file, send = sendWebPush, deadline = sendDeadline, openBoard = () => board(), reminder }: PushOptions) {
  let store: Store | null = null
  if (enabled) {
    store = await readStore(file)
    if (!store) {
      store = { vapid: webPush.generateVAPIDKeys(), subscriptions: [], decided: [] }
      await writeStore(file, store)
    }
  }
  // Store changes run one at a time, so a subscribe and a removal never write over each other.
  let queue: Promise<unknown> = Promise.resolve()
  /** Runs `task` alone: no store change starts until it ends. */
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }
  const change = <T>(task: (current: Store) => { next: Store | null; result: T }) => exclusive(async () => {
    if (!store) throw new Error('push is off')
    const { next, result } = task(store)
    if (next) {
      await writeStore(file, next)
      store = next
    }
    return result
  })

  /** Rewrites the subscriptions with `edit`, which returns each one it leaves alone as it was; writes only on a change. */
  const editSubscriptions = (edit: (subscriptions: StoredSubscription[]) => StoredSubscription[]) => change((current) => {
    const subscriptions = edit(current.subscriptions)
    const unchanged = subscriptions.length === current.subscriptions.length && subscriptions.every((one, index) => one === current.subscriptions[index])
    return { next: unchanged ? null : { ...current, subscriptions }, result: undefined }
  })

  /**
   * Adds a subscription, or replaces the one with its endpoint: `added`, `replaced`, or `full` at 20.
   * The same subscription sent again, as the page may, keeps its `delivered`; one with other keys
   * is a new subscription and starts with none.
   */
  const subscribe = (subscription: PushSubscription) => change((current) => {
    const known = current.subscriptions.find(({ endpoint }) => endpoint === subscription.endpoint)
    if (!known && current.subscriptions.length >= maxSubscriptions) return { next: null, result: 'full' as const }
    const others = current.subscriptions.filter((one) => one !== known)
    const delivered = known && sameSubscription(known, subscription) ? known.delivered : []
    return { next: { ...current, subscriptions: [...others, { ...subscription, delivered }] }, result: known ? 'replaced' as const : 'added' as const }
  })

  /** Deletes the subscription with this endpoint, if there is one. */
  const unsubscribe = (endpoint: string) => editSubscriptions((subscriptions) => subscriptions.filter((one) => one.endpoint !== endpoint))

  /**
   * Sends the blocked text to each subscription that has not taken `turn`, at once, and records each
   * answer as it comes: a 2xx adds the turn to that subscription's `delivered`, a 404 or 410 deletes
   * it, anything else leaves it for the next pass. A send gets `deadline` milliseconds, then counts as
   * failed whatever its connection does. An endpoint in `failing` already failed in this pass and is
   * skipped, so a stalled push service costs a pass one deadline, not one per blocked item. It
   * returns once every send it started settled, and rejects when a record could not be written.
   */
  async function pushTurn(turn: string, text: PushText, failing: Set<string>) {
    if (!store) return
    const { vapid } = store
    let gone = 0
    const targets = store.subscriptions.filter(({ endpoint, delivered }) => !delivered.includes(turn) && !failing.has(endpoint))
    const settled = await Promise.allSettled(targets.map(async ({ delivered: _, ...subscription }) => {
      const signal = AbortSignal.timeout(deadline)
      const outcome = await Promise.race([send({ subscription, text, vapid, signal }), aborted(signal)]).catch((error: unknown) => error)
      // Only the subscription that was sent to: one renewed since keeps its new keys and has not taken the turn.
      if (typeof outcome === 'number' && isGone(outcome)) {
        gone++
        await editSubscriptions((subscriptions) => subscriptions.filter((one) => !sameSubscription(one, subscription)))
      } else if (typeof outcome === 'number' && outcome >= 200 && outcome <= 299) {
        await editSubscriptions((subscriptions) => subscriptions.map((one) => sameSubscription(one, subscription) && !one.delivered.includes(turn) ? { ...one, delivered: [...one.delivered, turn] } : one))
      } else {
        failing.add(subscription.endpoint)
        console.error(`devchat: push send failed: ${failure(outcome)}`)
      }
    }))
    if (gone > 0) console.error(`devchat: push removed ${gone} subscription${gone === 1 ? '' : 's'} the push service no longer has`)
    const unwritten = settled.find((one) => one.status === 'rejected')
    if (unwritten) throw unwritten.reason
  }

  /**
   * Records `turn` in `decided` if it is there already, or if at least one subscription is kept and
   * every one has the turn. True when it is decided. The check and the record are one store change,
   * so a subscription saved or renewed after it is a device that enrolled after the push, which gets
   * no earlier turn; the board's label then needs no lock on the store.
   */
  const decide = (turn: string) => change((current) => {
    if (current.decided.includes(turn)) return { next: null, result: true }
    if (current.subscriptions.length === 0 || !current.subscriptions.every(({ delivered }) => delivered.includes(turn))) return { next: null, result: false }
    return { next: { ...current, decided: [...current.decided, turn] }, result: true }
  })

  /**
   * One push for each blocked ask not pushed yet (see above), from the folded root labels, then the
   * T3 reminder while it is due and not yet decided.
   */
  async function pass() {
    if (!store || store.subscriptions.length === 0) return
    const port = createBoardPort(openBoard())
    const waiting = new Set<string>()
    const failing = new Set<string>()
    const due = await reminder?.() ?? null
    const waitsOn = (labels: Record<string, string>, turn: string) => labels.status === 'blocked' && labels.ask === 'open' && labels.turn === turn && labels.pushed !== turn
    for (const { message: root } of await allThreads(port, { channel: channels.work, label: ['status=blocked'] })) {
      const { rid, turn } = root.labels
      if (turn === undefined || !waitsOn(root.labels, turn)) continue
      const question = await findOwn(port, `app:${turn}`)
      if (!question || question.deleted || question.re !== root.id || question.labels.kind !== 'ask' || question.labels.block !== '1') continue
      // The writer runs beside push, and an earlier item's sends take time: read the root again just
      // before sending, so an item answered or resolved meanwhile sends nothing.
      const live = rid === undefined ? null : await findOwn(port, `app:${rid}`)
      if (!live || live.deleted || !waitsOn(live.labels, turn)) continue
      // A decided turn is only labeled: a crash or a failed label before left it so.
      if (!store.decided.includes(turn)) await pushTurn(turn, pushText.blocked, failing)
      if (!await decide(turn)) {
        waiting.add(turn)
        continue
      }
      // Only while the root still waits on this turn: a root the writer moved on during the sends keeps its labels.
      try {
        await setLabelsUnlessDeleted(port, root.id, { set: { pushed: turn }, if: { status: 'blocked', ask: 'open', turn } })
      } catch (error) {
        if (!(error instanceof BoardError && error.code === 'label_conflict')) throw error
      }
    }
    if (due !== null && !store.decided.includes(due)) {
      await pushTurn(due, pushText.reconnect, failing)
      await decide(due)
    }
    // Only a turn some subscription still waits for needs its record. This drops the turns of items
    // now pushed, no longer blocked, or gone, so `delivered` holds at most one turn per waiting item.
    // Every decided turn still waiting was labeled above, so `decided` empties. A reminder's key stays
    // in both, since it has no label to hold its decision, until another token's key is due: a pass
    // with T3 off or no reminder due yet can't tell that its token changed, so it drops nothing.
    const reminderKept = (key: string) => key.startsWith(reminderPrefix) && (due === null || key === due)
    const kept = (key: string) => waiting.has(key) || reminderKept(key)
    await change((current) => {
      const subscriptions = current.subscriptions.map((one) => {
        const delivered = one.delivered.filter(kept)
        return delivered.length === one.delivered.length ? one : { ...one, delivered }
      })
      const decided = current.decided.filter(reminderKept)
      const unchanged = decided.length === current.decided.length && subscriptions.every((one, index) => one === current.subscriptions[index])
      return { next: unchanged ? null : { ...current, subscriptions, decided }, result: undefined }
    })
  }

  /**
   * Runs one push pass, unless one is in flight: then it starts none and resolves at once. The app's
   * loop starts it without waiting, so push runs beside the writer, one pass at a time.
   */
  let inFlight = false
  async function run() {
    if (inFlight) return
    inFlight = true
    try {
      await pass()
    } finally {
      inFlight = false
    }
  }

  return {
    enabled,
    /** The VAPID public key a browser subscribes with, or null while push is off. */
    publicKey: store?.vapid.publicKey ?? null,
    subscribe,
    unsubscribe,
    /** Whether this exact subscription, its endpoint and both keys, is kept. */
    has: (subscription: PushSubscription) => store?.subscriptions.some((one) => sameSubscription(one, subscription)) ?? false,
    run,
  }
}
export type Push = Awaited<ReturnType<typeof createPush>>
