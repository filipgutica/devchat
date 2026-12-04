import type { Board, MessageView } from '@vercel/board'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Settings } from '../host/settings.ts'
import { channels, rid, uiRid, userWriteSchema, type GuideWrite, type LaunchWrite, type UserWrite } from '../shared/layout.ts'
import { postRefusals } from '../shared/post-refusals.ts'
import type { Bridge } from './bridge.ts'
import { createBoardPort, type BoardPort } from './board-port.ts'
import type { Guard } from './guard.ts'
import { guideChannels, guideRecords, isListedGuideChannel, writeGuide, type GuideRecord } from './guide-ui.ts'
import { pushEndpointSchema, pushSubscriptionSchema, type Push } from './push.ts'
import { modelHarness, type LaunchRefusal, type SendWork } from './send-work.ts'
import { approvalCode, T3ConnectError, type T3Mcp } from './t3-mcp.ts'
import type { T3Status } from './t3-port.ts'
import { allThreads, findOwn, readWholeThread, withTurn, type StateWriter } from './writer.ts'

export type UiRouteOptions = {
  settings: Pick<Settings, 'login' | 'host' | 'httpsPort' | 'allowlist'>
  /** The server's text guard. Without it the route refuses every write (§5, §12). */
  guard: Guard | undefined
  writer: Pick<StateWriter, 'writeUser' | 'serialize' | 'launch'>
  openBoard: () => Board
  /** Runs after each write the route made: main wakes the ingest loop (§12). */
  onWrite?: () => void
  /** The bridge, when T3 is configured: it takes "Send again" and says where each delivery stands. */
  bridge?: Pick<Bridge, 'resend' | 'stop' | 'deliveries' | 'resends'>
  /** Push (§14): its public key and the browsers' subscriptions. Without it push reads as off. */
  push?: Pick<Push, 'enabled' | 'publicKey' | 'subscribe' | 'unsubscribe' | 'has'>
  /**
   * The T3 connection, when T3 is configured (§13): its state as the bridge last found it, the level an
   * approval code must be for, and the approval. Without it T3 reads as off.
   */
  t3?: { status: () => T3Status; access: T3Mcp['access']; connect: T3Mcp['connect'] }
  /** Send work (hub plan §3.4), when T3 is configured: what the sheet offers, and the check before a launch. Without it Send work reads as off. */
  sendWork?: Pick<SendWork, 'models' | 'machines' | 'projects' | 'check'>
  /**
   * The dev host only (`pnpm dev` on loopback): other names of `settings.host`, such as `localhost`
   * beside `127.0.0.1`, which the route takes at the same port, each with its own origin. A request
   * with any other `Host` is told these addresses, so the page can say which to open: loopback names
   * are no secret. The host app never sets it: there the one `Host` is the tailnet name, which a
   * refusal must not tell a DNS-rebinding page. The route throws if it is set beside a host that is
   * not loopback.
   */
  loopbackAliases?: readonly string[]
}

/** The channels the route reads and writes. No query reaches any other channel. */
const viewChannels = [channels.todos, channels.work, channels.msg] as const
type ViewChannel = typeof viewChannels[number]
const isViewChannel = (value: string | null): value is ViewChannel => viewChannels.some((channel) => channel === value)

/** The HTTP status of each reason a guidance write is refused: see `GuideWriteResult`. */
const guideRefusalStatus = { record: 404, stale: 409, state: 409, wording: 409, text: 400, taken: 409, invalid: 400, incomplete: 409 } as const
const isGuideWrite = (write: UserWrite): write is GuideWrite => write.kind.startsWith('guide-')
/** A record as the Guidance tab reads it: the root's ID, text, labels, and creation time. */
const recordView = ({ message }: GuideRecord) => ({ id: message.id, channel: message.channel, text: message.text, labels: message.labels, createdAt: message.createdAt })
const maxBody = 64 * 1024
const openPageSize = 50
/** Search returns at most this many threads from each view channel, newest activity first. */
const searchLimit = 50
const maxQuery = 200
/** The most deliveries one `deliveries` read asks about. */
const maxDeliveries = 50

/**
 * Why Send work refused, as the route answers it: the HTTP status, and fixed words, never T3's
 * text. A 400 or 409 settles a write in the browser; a 503 leaves it to retry.
 */
const launchRefusals: Record<LaunchRefusal, [number, string]> = {
  machine: [postRefusals['machine'][0], 'not a machine of the host\'s map'],
  model: [postRefusals['model'][0], 'not one of the host\'s launch models'],
  repo: [postRefusals['repo'][0], 'the project\'s repo is not on the allowlist'],
  project: [postRefusals['project'][0], 'the project is not in the machine\'s T3 project list now'],
  offline: [postRefusals['offline'][0], 'the machine is offline'],
  'link-expired': [postRefusals['link-expired'][0], 'the host\'s link to the machine expired'],
  t3: [postRefusals['t3'][0], 'T3 did not answer'],
}

export const json = (response: ServerResponse, status: number, body: unknown) => void response
  .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  .end(JSON.stringify(body))

/** A header's one value, or undefined when it is missing or sent more than once. */
export const header = (request: IncomingMessage, name: string) => {
  const values = request.headersDistinct[name]
  return values?.length === 1 ? values[0] : undefined
}

/** A request's body as text, or null past 64 KiB. */
export async function readBody(request: IncomingMessage) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maxBody) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A thread whose root is not deleted: Board answers a deleted root as a tombstone with no labels. */
const isLive = ({ message }: { message: MessageView }) => !message.deleted

/**
 * Threads of the view channels that match any of `labels`, each thread once. A label is Board's
 * `key=value`, or `key` for any value.
 */
async function viewThreads(port: BoardPort, labels: string[]) {
  const found = new Map<string, Awaited<ReturnType<typeof allThreads>>[number]>()
  for (const channel of viewChannels) {
    for (const label of labels) {
      for (const thread of await allThreads(port, { channel, label: [label] })) found.set(thread.message.id, thread)
    }
  }
  return [...found.values()]
}

const isOpen = (status: string | undefined) => status === undefined || status === 'open' || status === 'blocked'

/**
 * A page of a channel's open threads. A root with no `status` yet is open (§2), and Board can't
 * query a missing label, so this reads the channel's threads and keeps the open ones, reading on
 * until it has a page's worth or reaches the end.
 */
async function openThreads(port: BoardPort, { channel, repo, before }: { channel: ViewChannel; repo: string | null; before: string | undefined }) {
  const threads = []
  let older: string | null = before ?? null
  do {
    const page = await port.threads({ channel, limit: openPageSize, ...(repo ? { label: [`repo=${repo}`] } : {}), ...(older ? { before: older } : {}) })
    threads.push(...page.threads.filter((thread) => isLive(thread) && isOpen(thread.message.labels.status)))
    older = page.older ?? null
  } while (older !== null && threads.length < openPageSize)
  return { threads, older }
}

/**
 * The read endpoints of the views (§12), as the board answers them, through the owner. Each reads
 * only `todos`, `work`, and `msg`.
 */
const reads: Record<string, (port: BoardPort, query: URLSearchParams) => Promise<[number, unknown]>> = {
  // Needs you: open questions and blocked items, then the threads waiting for an agent. A user
  // answer moves a blocked item to the second list: `ask=answered` wins over `status=blocked`. The
  // second read runs last, so a thread answered between the two reads shows only there.
  async 'needs-you'(port) {
    const candidates = await viewThreads(port, ['ask=open', 'status=blocked'])
    const answered = await viewThreads(port, ['ask=answered'])
    const answeredIds = new Set(answered.map(({ message }) => message.id))
    // A candidate's own snapshot can say `ask=answered` too, when it was resolved before the second read.
    const open = candidates.filter(({ message }) => message.labels.ask !== 'answered' && !answeredIds.has(message.id))
    return [200, { open: await withTurn(port, open), answered: await withTurn(port, answered) }]
  },
  // The project channels: every repo a todo, work item, or message names.
  async channels(port) {
    const repos = new Set((await viewThreads(port, ['repo'])).flatMap(({ message }) => message.labels.repo ?? []))
    return [200, { repos: [...repos].sort() }]
  },
  async items(port, query) {
    const repo = query.get('repo')
    const q = query.get('q')?.trim() ?? ''
    if (q.length > maxQuery) return [400, { error: `q must be at most ${maxQuery} characters` }]
    const threads = await allThreads(port, { channel: channels.work, ...(q ? { text: q } : {}) })
    const scoped = repo === null ? threads : threads.filter(({ message }) => (message.labels.repo ?? '').toLowerCase() === repo.toLowerCase())
    return [200, { threads: q ? scoped.slice(0, searchLimit) : scoped }]
  },
  // One channel's open threads, or with `resolved=1` its resolved ones, a page at a time: pass
  // `older` back as `before` until it is null.
  async threads(port, query) {
    const channel = query.get('channel')
    if (!isViewChannel(channel)) return [400, { error: 'channel must be todos, work, or msg' }]
    const repo = query.get('repo')
    const before = query.get('before') ?? undefined
    if (query.get('resolved') === '1') {
      const page = await port.threads({ channel, label: ['status=done|dropped', ...(repo ? [`repo=${repo}`] : [])], ...(before ? { before } : {}) })
      return [200, { threads: page.threads.filter(isLive), older: page.older ?? null }]
    }
    return [200, await openThreads(port, { channel, repo, before })]
  },
  // Search (§12): the board's text filter over a view channel's threads, open and resolved alike,
  // or over every view channel without `channel`. It matches a thread's root or its replies.
  async search(port, query) {
    const q = query.get('q')?.trim() ?? ''
    if (q.length === 0 || q.length > maxQuery) return [400, { error: `q must be 1 to ${maxQuery} characters` }]
    const channel = query.get('channel')
    if (channel !== null && !isViewChannel(channel)) return [400, { error: 'channel must be todos, work, or msg' }]
    const threads = []
    for (const one of channel === null ? viewChannels : [channel]) {
      const page = await port.threads({ channel: one, text: q, limit: searchLimit })
      threads.push(...page.threads.filter(isLive))
    }
    return [200, { threads }]
  },
  // One thread by its root's rid, with every reply.
  async thread(port, query) {
    const parsed = rid.safeParse(query.get('rid'))
    const root = parsed.success ? await findOwn(port, `app:${parsed.data}`) : null
    if (!root || root.deleted || root.re !== null || !isViewChannel(root.channel)) return [404, { error: 'no such thread' }]
    // The root can be deleted after the lookup above: check the snapshot the read returns.
    const thread = await readWholeThread(port, root.id)
    return thread.root.deleted ? [404, { error: 'no such thread' }] : [200, thread]
  },
}

/** The UI write a request's JSON body holds, once the guard passes every string it writes, or why not. */
function readWrite(body: unknown, guard: Guard): { write: UserWrite } | { status: number; error: object } {
  const parsed = userWriteSchema.safeParse(body)
  if (!parsed.success) return { status: 400, error: { error: 'invalid write', issues: parsed.error.issues } }
  // Every string the request writes to the board, its `repo` too.
  const reason = Object.values(parsed.data).flatMap((value) => (typeof value === 'string' ? guard(value) ?? [] : []))[0]
  if (reason) return { status: postRefusals.guard[0], error: { error: `the guard refused the text: ${reason}`, refused: 'guard' } }
  return { write: parsed.data }
}

/**
 * The first check of every request the tailnet sends the app's routes, the UI route's and `/mcp`:
 * `tailscale serve` is the only way in, and it forwards the client's `Host` unchanged, `<host>:<https
 * port>`, or `<host>` on 443, and sets `Tailscale-User-Login`. So a request must carry exactly that
 * `Host` and the configured login, each once; only the dev host also takes its `loopbackAliases`
 * (see `UiRouteOptions`). Answers the refusal, or null when the request passes.
 */
export function tailnetGate({ settings, loopbackAliases = [] }: { settings: Pick<Settings, 'login' | 'host' | 'httpsPort'>; loopbackAliases?: readonly string[] }) {
  if (loopbackAliases.length > 0 && !['127.0.0.1', 'localhost'].includes(settings.host.toLowerCase())) {
    throw new Error(`loopbackAliases need a loopback host, 127.0.0.1 or localhost, not ${settings.host}`)
  }
  const port = settings.httpsPort === 443 ? '' : `:${settings.httpsPort}`
  /** The `Host` values the route takes: the one host, and in the dev host its loopback aliases too. */
  const authorities = [settings.host, ...loopbackAliases].map((name) => `${name.toLowerCase()}${port}`)
  const wrongHost = loopbackAliases.length > 0 ? { error: 'wrong host', hosts: authorities } : { error: 'wrong host' }
  return (request: IncomingMessage): { status: number; body: object } | null => {
    const host = header(request, 'host')
    if (host === undefined || !authorities.includes(host)) return { status: 403, body: wrongHost }
    if (header(request, 'tailscale-user-login')?.toLowerCase() !== settings.login) return { status: 403, body: { error: 'wrong login' } }
    return null
  }
}

/**
 * The UI route (§12): the browser's one way to write, and the reads its views need, under
 * `/api/ui/`. `tailscale serve` is the only way in, and it forwards the browser's `Host` unchanged:
 * `<host>:<https port>`, or `<host>` on 443. So every request must carry exactly that `Host` and the
 * configured `Tailscale-User-Login`, each once; only the dev host also takes its `loopbackAliases`. A
 * write must also be a same-origin JSON POST whose `Origin` is the devchat origin at that `Host`. Each write is guarded, then made by the state writer with `by=user`.
 *
 * Write contract (`userWriteSchema`): the browser makes a new rid, `ui-<lowercase UUID>`, for each
 * write and resends the same body with it on a retry. A retry of a write the app already made
 * answers 200 with the same `{rid, state}` and writes nothing; a new write answers 201. The same rid
 * with another body answers 409 `conflict`. Refusals: 400 for an invalid body, `repo`, `re`, or
 * `invalid`; 404 `root`; 422 `guard`; 503 while the guard is missing. A guidance write (`guide-*`)
 * is the exception: it binds no rid, and its replay is found on the record (see `guideWrite`).
 *
 * Any host process can forge these headers on loopback; spec §13 accepts that (agent error, not
 * an attacker), and the client CLI holds no code that calls this route.
 */
export function createUiRoute({ settings, guard, writer, openBoard, onWrite, bridge, push, t3, sendWork, loopbackAliases = [] }: UiRouteOptions) {
  const gate = tailnetGate({ settings, loopbackAliases })

  /**
   * The checks every write passes after the Host and login: a same-origin request from the devchat
   * page at the address the request names, so its Origin is that `Host`'s, with a JSON body of at
   * most 64 KiB. Its parsed body, or undefined once it has answered.
   */
  async function guardWrite(request: IncomingMessage, response: ServerResponse): Promise<{ body: unknown } | undefined> {
    if (header(request, 'sec-fetch-site') !== 'same-origin' || header(request, 'origin') !== `https://${header(request, 'host')}`) {
      return json(response, 403, { error: 'cross-origin request' })
    }
    if (header(request, 'content-type')?.split(';')[0]?.trim() !== 'application/json') {
      return json(response, 415, { error: 'send application/json' })
    }
    const text = await readBody(request)
    if (text === null) return json(response, 413, { error: 'request body too large' })
    try {
      return { body: JSON.parse(text) }
    } catch {
      return json(response, 400, { error: 'invalid JSON' })
    }
  }

  async function write(request: IncomingMessage, response: ServerResponse) {
    const guarded = await guardWrite(request, response)
    if (!guarded) return
    if (!guard) return json(response, 503, { error: 'the text guard is not loaded' })
    const parsed = readWrite(guarded.body, guard)
    if (!('write' in parsed)) return json(response, parsed.status, parsed.error)
    if (parsed.write.kind === 'resend') {
      // No post: the bridge sends the held delivery again, once per request rid, with a new try.
      const outcome = bridge ? await bridge.resend(parsed.write.delivery, parsed.write.rid) : 'refused'
      if (outcome === 'refused' || outcome === 'conflict') {
        return json(response, 409, { error: 'refused', refused: outcome === 'refused' ? 'delivery' : 'conflict' })
      }
      // A replay answers what came of the request: still queued, already sent again, or delivered.
      json(response, outcome === 'resend' ? 201 : 200, { rid: parsed.write.rid, delivery: parsed.write.delivery, state: outcome === 'queued' ? 'resend' : outcome })
      return void onWrite?.()
    }
    if (parsed.write.kind === 'stop') {
      // No post: the bridge gives the delivery up (`undeliverable=given-up`), and its thread goes on.
      const outcome = bridge ? await bridge.stop(parsed.write.delivery, parsed.write.rid) : 'refused'
      if (outcome === 'refused' || outcome === 'conflict') {
        return json(response, 409, { error: 'refused', refused: outcome === 'refused' ? 'delivery' : 'conflict' })
      }
      json(response, outcome === 'stopped' ? 201 : 200, { rid: parsed.write.rid, delivery: parsed.write.delivery, state: outcome })
      return void onWrite?.()
    }
    if (isGuideWrite(parsed.write)) return guideWrite(parsed.write, guard, response)
    if (parsed.write.kind === 'launch') return launch(parsed.write, response)
    const result = await writer.writeUser(parsed.write)
    if ('refused' in result) return json(response, postRefusals[result.refused][0], { error: 'refused', refused: result.refused })
    const { replayed, ...written } = result
    json(response, replayed ? 200 : 201, written)
    onWrite?.()
  }

  /**
   * Send work (hub plan §3.4), once the guard passed its text: the writer posts the work root after
   * the server's check (`SendWork['check']`) finds the model among the host's, the machine in the map
   * and reachable, and the project in that machine's T3 list now, with an allowlisted repo. `201`
   * `{rid, state}`, `200` for a replay, which the board answers with no T3 read. Refused: 404 while T3
   * is off, `launchRefusals`, and the writer's `conflict` (409) or `invalid` (400).
   */
  async function launch(write: LaunchWrite, response: ServerResponse) {
    if (!sendWork) return json(response, 404, { error: 'T3 is off', refused: 't3' })
    const result = await writer.launch(write, () => sendWork.check(write))
    if ('refused' in result) {
      const { refused } = result
      const error = refused in launchRefusals ? launchRefusals[refused as LaunchRefusal][1] : 'refused'
      return json(response, postRefusals[refused][0], { error, refused })
    }
    const { replayed, ...written } = result
    json(response, replayed ? 200 : 201, written)
    onWrite?.()
  }

  /**
   * What the Send work sheet offers (hub plan §3.4): the host's machine map, in name order, each with
   * whether T3 can reach it now (`reachable`, `offline`, `link-expired`), and the host's launch models
   * in order, each with its harness. One links read. 404 while T3 is off; 503 `t3` when T3 did not
   * list the links.
   */
  async function sendWorkInfo(): Promise<[number, unknown]> {
    if (!sendWork) return [404, { error: 'T3 is off', refused: 't3' }]
    const listed = await sendWork.machines()
    if (!listed) return [503, { error: launchRefusals.t3[1], refused: 't3' }]
    return [200, {
      machines: listed.machines.map(({ name, state }) => ({ name, state })),
      models: sendWork.models.map((model) => ({ model, harness: modelHarness(model) })),
    }]
  }

  /**
   * The projects Send work can start a thread in on one machine (`machine`, a name of the map): those
   * whose repo may appear on the board, by repo, each `{projectId, title, repo}`; read only from a
   * machine T3 reaches now. Refused as `launchRefusals` says; 404 while T3 is off.
   */
  async function sendWorkProjects(_port: BoardPort, query: URLSearchParams): Promise<[number, unknown]> {
    if (!sendWork) return [404, { error: 'T3 is off', refused: 't3' }]
    const machine = query.get('machine') ?? ''
    const read = await sendWork.projects(machine)
    if ('refused' in read) {
      const [status, error] = launchRefusals[read.refused]
      return [status, { error, refused: read.refused }]
    }
    return [200, { machine, projects: read.projects }]
  }

  /** The eligible GitHub repos across the host's reachable T3 machines, for Capture. */
  async function itemProjects(): Promise<[number, unknown]> {
    const listed = await sendWork?.machines()
    if (!listed || !sendWork) return [200, { repos: [] }]
    const projects = await Promise.all(listed.machines.filter(({ state }) => state === 'reachable')
      .map(({ name }) => sendWork.projects(name)))
    return [200, { repos: [...new Set(projects.flatMap((result) => 'projects' in result ? result.projects.map(({ repo }) => repo) : []))].sort() }]
  }

  /**
   * A write on a guidance record (D3.2): only in a listed channel, `guide/global` or a project channel
   * whose owner is allowlisted, and in the writer's queue. `201` with `{rid, record}` once written;
   * `200` with the same for a replay; refusals carry `refused`, and `stale` and `state` the record as
   * it is now, so the page shows what changed.
   */
  async function guideWrite(write: GuideWrite, textGuard: Guard, response: ServerResponse) {
    if (!isListedGuideChannel(write.channel, settings.allowlist)) {
      return json(response, 400, { error: 'not a guidance channel devchat lists', refused: 'channel' })
    }
    const result = await writer.serialize(() => writeGuide(createBoardPort(openBoard()), write, textGuard))
    if (result.outcome === 'refused') {
      const { refused, message, record, replacement } = result
      return json(response, guideRefusalStatus[refused], {
        error: message, refused, ...(record ? { record: recordView(record) } : {}), ...(replacement ? { replacement: recordView(replacement) } : {}),
      })
    }
    json(response, result.outcome === 'written' ? 201 : 200, { rid: write.rid, record: recordView(result.record) })
    onWrite?.()
  }

  /**
   * The Guidance tab's read (D3.2): the guidance channels the UI lists and one channel's records,
   * the oldest root of each `rid` only. `channel` defaults to `guide/global`; a channel the list does
   * not hold is refused.
   */
  async function guide(port: BoardPort, query: URLSearchParams): Promise<[number, unknown]> {
    const listed = await guideChannels(port, settings.allowlist)
    const channel = query.get('channel') ?? channels.guideGlobal
    if (!listed.includes(channel)) return [400, { error: 'channel must be a guidance channel devchat lists' }]
    return [200, { channels: listed, channel, records: (await guideRecords(port, channel)).map(recordView) }]
  }

  /**
   * A browser's push subscription (§14): POST adds it, or replaces the one with its endpoint, and
   * DELETE removes it. Refused: 404 while push is off, 400 for an endpoint off the push services'
   * list or malformed keys, and 409 `full` for a 21st endpoint.
   */
  async function subscription(request: IncomingMessage, response: ServerResponse) {
    const guarded = await guardWrite(request, response)
    if (!guarded) return
    if (!push?.enabled) return json(response, 404, { error: 'push is off' })
    if (request.method === 'DELETE') {
      const parsed = pushEndpointSchema.safeParse(guarded.body)
      if (!parsed.success) return json(response, 400, { error: 'invalid push endpoint' })
      await push.unsubscribe(parsed.data.endpoint)
      return json(response, 200, { subscribed: false })
    }
    const parsed = pushSubscriptionSchema.safeParse(guarded.body)
    // The issues would quote the endpoint: the answer names none of it.
    if (!parsed.success) return json(response, 400, { error: 'invalid push subscription' })
    const outcome = await push.subscribe(parsed.data)
    if (outcome === 'full') return json(response, 409, { error: 'this host already has the most push subscriptions it keeps', refused: 'full' })
    json(response, outcome === 'added' ? 201 : 200, { subscribed: true })
  }

  /**
   * Whether the app keeps this browser's subscription (§14), so the page can tell a device the app
   * forgot: POST its `toJSON()`, answered `{subscribed}`, true only for the same endpoint and keys.
   * It writes nothing and names no other device. Refused: 404 while push is off, 400 for a malformed
   * subscription.
   */
  async function subscribed(request: IncomingMessage, response: ServerResponse) {
    const guarded = await guardWrite(request, response)
    if (!guarded) return
    if (!push?.enabled) return json(response, 404, { error: 'push is off' })
    const parsed = pushSubscriptionSchema.safeParse(guarded.body)
    if (!parsed.success) return json(response, 400, { error: 'invalid push subscription' })
    json(response, 200, { subscribed: push.has(parsed.data) })
  }

  /**
   * Where the user's messages stand with the bridge, by rid, for the delivery lines (§12): those with
   * a record, and of them the held, resent, and undeliverable ones. A message with no state here was
   * never taken up by the bridge, such as one from before it was on. Empty without a bridge.
   */
  async function deliveries(_port: BoardPort, query: URLSearchParams): Promise<[number, unknown]> {
    const rids = query.getAll('rid')
    // None asked is allowed: the answer still holds the deliveries that show asked or not, such as a watched one.
    if (rids.length > maxDeliveries || !rids.every((one) => uiRid.safeParse(one).success)) {
      return [400, { error: `rid must name 0 to ${maxDeliveries} UI messages` }]
    }
    return [200, bridge ? { deliveries: await bridge.deliveries(rids), resends: await bridge.resends() } : { deliveries: {}, resends: {} }]
  }

  /**
   * The approval that connects the app to T3 (P4 Q2): the user pastes a one-use code T3 made, and the
   * app exchanges it for a token, which only the app's account can read. Answers `{state, expiresAt}`.
   * Refused: 404 while T3 is off, 400 `code` for a malformed code or one T3 refused, such as a code for
   * another level than `access`, and 503 `t3` when T3 did not complete it. No answer or log quotes the
   * code or the token. The old token stays until T3 issues a new one.
   */
  async function connectT3(request: IncomingMessage, response: ServerResponse) {
    const guarded = await guardWrite(request, response)
    if (!guarded) return
    if (!t3) return json(response, 404, { error: 'T3 is off' })
    const parsed = z.object({ code: approvalCode }).strict().safeParse(guarded.body)
    // The issues would quote the code: the answer names none of it.
    if (!parsed.success) return json(response, 400, { error: 'that is not a T3 approval code', refused: 'code', access: t3.access })
    try {
      const { expiresAt } = await t3.connect(parsed.data.code)
      json(response, 200, { state: 'connected', expiresAt })
    } catch (error) {
      if (!(error instanceof T3ConnectError)) throw error
      return error.reason === 'code'
        ? json(response, 400, { error: error.message, refused: 'code', access: t3.access })
        : json(response, 503, { error: error.message, refused: 't3' })
    }
    // The next run checks the new token, so the page reads the new state soon after.
    onWrite?.()
  }

  /** The T3 connection as the bridge last found it, and the level an approval code must be for (§13). */
  async function t3Info(): Promise<[number, unknown]> {
    return [200, t3 ? { ...t3.status(), access: t3.access } : { state: 'off' }]
  }

  /** Whether push is on, and the VAPID public key a browser subscribes with (§14). */
  async function pushInfo(): Promise<[number, unknown]> {
    return [200, push?.enabled ? { enabled: true, publicKey: push.publicKey } : { enabled: false, publicKey: null }]
  }

  /** Answers a request under `/api/ui/`. */
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    const refused = gate(request)
    if (refused) return json(response, refused.status, refused.body)
    const name = url.pathname.slice('/api/ui/'.length)
    if (name === 'posts') {
      if (request.method !== 'POST') return void response.writeHead(405, { Allow: 'POST' }).end()
      return write(request, response)
    }
    if (name === 'push/subscribed') {
      if (request.method !== 'POST') return void response.writeHead(405, { Allow: 'POST' }).end()
      return subscribed(request, response)
    }
    if (name === 't3/connect') {
      if (request.method !== 'POST') return void response.writeHead(405, { Allow: 'POST' }).end()
      return connectT3(request, response)
    }
    if (name === 'push/subscriptions') {
      if (request.method !== 'POST' && request.method !== 'DELETE') return void response.writeHead(405, { Allow: 'POST, DELETE' }).end()
      return subscription(request, response)
    }
    const read = name === 'deliveries' ? deliveries : name === 'guide' ? guide : name === 'push' ? pushInfo : name === 't3' ? t3Info
      : name === 'item-projects' ? itemProjects
      : name === 'send-work' ? sendWorkInfo : name === 'send-work/projects' ? sendWorkProjects
      : Object.hasOwn(reads, name) ? reads[name] : undefined
    if (!read) return void response.writeHead(404).end()
    if (request.method !== 'GET') return void response.writeHead(405, { Allow: 'GET' }).end()
    // Only the devchat origin's own page reads through the user's browser (devchat#6): another
    // tailnet host is same-site. A client that sends no Fetch Metadata, such as curl, still reads,
    // since the login header guards the route; a header sent twice is refused.
    const site = request.headersDistinct['sec-fetch-site']
    if (site !== undefined && !(site.length === 1 && (site[0] === 'same-origin' || site[0] === 'none'))) {
      return json(response, 403, { error: 'cross-site request' })
    }
    const [status, body] = await read(createBoardPort(openBoard()), url.searchParams)
    json(response, status, body)
  }
}
