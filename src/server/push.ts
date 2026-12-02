import { board, type Board } from '@vercel/board'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import webPush from 'web-push'
import { z } from 'zod'
import { channels } from '../shared/layout.ts'
import { createBoardPort } from './board-port.ts'
import { allThreads, findOwn, setLabelsUnlessDeleted } from './writer.ts'

/** The only texts a push carries (§14): never a question, repo, or machine. */
const pushText = {
  blocked: 'An agent is waiting on you',
  /** The T3 token reminder's text (S2.4 sends it). */
  reconnect: 'Reconnect devchat to T3',
} as const
export type PushText = typeof pushText[keyof typeof pushText]

/** The VAPID subject: the public project URL (§14), so a push service can reach the project, not the user. */
const vapidSubject = 'https://github.com/filipgutica/devchat'
export const maxSubscriptions = 20
const maxEndpoint = 2048

/** The push services a browser subscribes with: Apple, Google, Mozilla, and Microsoft. */
const isPushHost = (host: string) => host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
  || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.apple\.com$/.test(host) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com$/.test(host)

/**
 * The endpoint as the URL parser normalizes it, or null unless it is `https` on port 443 at a push
 * service on the list, with no user information, and at most 2,048 characters before and after.
 */
function pushEndpoint(raw: string) {
  if (raw.length > maxEndpoint || !URL.canParse(raw)) return null
  const url = new URL(raw)
  // The parser drops an explicit default port, so an empty port is 443.
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || !isPushHost(url.hostname)) return null
  return url.href.length > maxEndpoint ? null : url.href
}

const endpoint = z.string().transform((raw, context) => pushEndpoint(raw) ?? (context.addIssue({ code: 'custom', message: 'not a push service endpoint devchat accepts' }), z.NEVER))
/** Base64url of exactly `bytes` bytes, unpadded or padded. */
const base64url = (bytes: number) => {
  const length = Math.ceil((bytes * 4) / 3)
  return z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${length}}={0,${(3 - (bytes % 3)) % 3}}$`), `${bytes} bytes of base64url`)
}

/** A browser's `PushSubscription.toJSON()`: the endpoint and its keys, a P-256 point and a 16-byte secret. */
export const pushSubscriptionSchema = z.object({
  endpoint,
  expirationTime: z.number().int().nonnegative().nullable(),
  keys: z.object({ p256dh: base64url(65), auth: base64url(16) }).strict(),
}).strict()
export type PushSubscription = z.infer<typeof pushSubscriptionSchema>
export const pushEndpointSchema = z.object({ endpoint }).strict()

const vapidKeys = z.object({ publicKey: z.string().min(1), privateKey: z.string().min(1) }).strict()
type VapidKeys = z.infer<typeof vapidKeys>
const storeSchema = z.object({ vapid: vapidKeys, subscriptions: z.array(pushSubscriptionSchema).max(maxSubscriptions) }).strict()
type Store = z.infer<typeof storeSchema>

/**
 * Sends one push and answers the push service's HTTP status; rejects when no answer came. Tests
 * pass a fake: nothing in a test reaches a push service.
 */
export type PushSend = (input: { subscription: PushSubscription; text: PushText; vapid: VapidKeys }) => Promise<number>

/**
 * `web-push`'s send, with the VAPID header as its only credential. It makes one `https` request and
 * follows no redirect: any answer outside 2xx is the status it returns.
 */
const sendWebPush: PushSend = async ({ subscription, text, vapid }) => {
  try {
    const { statusCode } = await webPush.sendNotification(subscription, text, {
      vapidDetails: { subject: vapidSubject, ...vapid },
      TTL: 24 * 60 * 60,
      urgency: 'high',
      // A socket idle this long fails the send, so a stalled push service cannot hold up the app's loop.
      timeout: 10_000,
    })
    return statusCode
  } catch (error) {
    if (error instanceof webPush.WebPushError) return error.statusCode
    throw error
  }
}

/** A push service's answer for a subscription it no longer has (§14): the app deletes it. */
const isGone = (status: number) => status === 404 || status === 410

/** Why a send failed, for the log: a status or an error code, never the endpoint, a key, or a response body. */
const failure = (outcome: number | unknown) => typeof outcome === 'number' ? `status ${outcome}`
  : outcome instanceof Error && 'code' in outcome && typeof outcome.code === 'string' ? outcome.code : 'no answer'

async function readStore(file: string): Promise<Store | null> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  // A file that does not parse stops the app: new keys would orphan every subscription. The error
  // is fixed text, since a parse error can quote the file, which holds the private key.
  try {
    return storeSchema.parse(JSON.parse(text))
  } catch {
    throw new Error(`${file} does not parse: fix or remove it`)
  }
}

/** Writes the store as a new file, mode 600, then renames it into place. */
async function writeStore(file: string, store: Store) {
  const temporary = `${file}.tmp`
  await rm(temporary, { force: true })
  await writeFile(temporary, JSON.stringify(store), { mode: 0o600, flag: 'wx' })
  await rename(temporary, file)
}

type PushOptions = {
  /** `push.enabled` from the host's settings; off, the app keeps no keys and sends nothing. */
  enabled: boolean
  /** `push.json` in the app's state directory: the VAPID key pair and the subscriptions, mode 600. */
  file: string
  send?: PushSend
  openBoard?: () => Board
}

/**
 * Push (§14). With `enabled`, the first start creates a VAPID key pair in `file`, beside which the
 * browsers' subscriptions are kept, at most 20. `run`, in the state writer's loop after each pass,
 * pushes once for each blocked ask: a work item with `ask=open` whose `turn` post carries
 * `block=1`, and whose `pushed` label is not that turn. It sends first and sets `pushed=<turn>`
 * after, so a crash between the two sends again: a second notification is accepted, a lost one is
 * not. Off, it accepts no subscription and sends nothing.
 */
export async function createPush({ enabled, file, send = sendWebPush, openBoard = () => board() }: PushOptions) {
  let store: Store | null = null
  if (enabled) {
    store = await readStore(file)
    if (!store) {
      store = { vapid: webPush.generateVAPIDKeys(), subscriptions: [] }
      await writeStore(file, store)
    }
  }
  // Store changes run one at a time, so a subscribe and a removal never write over each other.
  let queue: Promise<unknown> = Promise.resolve()
  function change<T>(task: (current: Store) => { next: Store | null; result: T }): Promise<T> {
    const run = queue.then(async () => {
      if (!store) throw new Error('push is off')
      const { next, result } = task(store)
      if (next) {
        await writeStore(file, next)
        store = next
      }
      return result
    })
    queue = run.catch(() => {})
    return run
  }

  /** Adds a subscription, or replaces the one with its endpoint: `added`, `replaced`, or `full` at 20. */
  const subscribe = (subscription: PushSubscription) => change((current) => {
    const others = current.subscriptions.filter(({ endpoint }) => endpoint !== subscription.endpoint)
    if (others.length === current.subscriptions.length && others.length >= maxSubscriptions) return { next: null, result: 'full' as const }
    return { next: { ...current, subscriptions: [...others, subscription] }, result: others.length === current.subscriptions.length ? 'added' as const : 'replaced' as const }
  })

  /** Deletes the subscription with this endpoint, if there is one. */
  const unsubscribe = (endpoint: string) => change((current) => {
    const subscriptions = current.subscriptions.filter((one) => one.endpoint !== endpoint)
    return { next: subscriptions.length === current.subscriptions.length ? null : { ...current, subscriptions }, result: undefined }
  })

  /**
   * Sends `text` to every subscription. True when each took it or is gone; a gone one is deleted.
   * False with no subscription, or when any send failed, so the caller tries again next loop.
   */
  async function notify(text: PushText) {
    if (!store || store.subscriptions.length === 0) return false
    const { vapid, subscriptions } = store
    const outcomes = await Promise.all(subscriptions.map((subscription) => send({ subscription, text, vapid }).catch((error: unknown) => error)))
    const gone = subscriptions.filter((_, index) => typeof outcomes[index] === 'number' && isGone(outcomes[index]))
    const failed = outcomes.filter((outcome) => typeof outcome !== 'number' || ((outcome < 200 || outcome > 299) && !isGone(outcome)))
    for (const outcome of failed) console.error(`devchat: push send failed: ${failure(outcome)}`)
    if (gone.length > 0) {
      // Only the subscription that was sent to: one the browser renewed since keeps its new keys.
      await change((current) => ({
        next: { ...current, subscriptions: current.subscriptions.filter((one) => !gone.some((dead) => dead.endpoint === one.endpoint && dead.keys.p256dh === one.keys.p256dh)) },
        result: undefined,
      }))
      console.error(`devchat: push removed ${gone.length} subscription${gone.length === 1 ? '' : 's'} the push service no longer has`)
    }
    return failed.length === 0
  }

  /** One push for each blocked ask not pushed yet (see above), from the folded root labels. */
  async function run() {
    if (!store || store.subscriptions.length === 0) return
    const port = createBoardPort(openBoard())
    for (const { message: root } of await allThreads(port, { channel: channels.work, label: ['status=blocked'] })) {
      const { ask, turn, pushed } = root.labels
      if (ask !== 'open' || turn === undefined || pushed === turn) continue
      const question = await findOwn(port, `app:${turn}`)
      if (!question || question.deleted || question.re !== root.id || question.labels.kind !== 'ask' || question.labels.block !== '1') continue
      if (await notify(pushText.blocked)) await setLabelsUnlessDeleted(port, root.id, { set: { pushed: turn } })
    }
  }

  return {
    enabled,
    /** The VAPID public key a browser subscribes with, or null while push is off. */
    publicKey: store?.vapid.publicKey ?? null,
    subscribe,
    unsubscribe,
    run,
  }
}
export type Push = Awaited<ReturnType<typeof createPush>>
