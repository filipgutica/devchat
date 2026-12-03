import { createHash, randomBytes } from 'node:crypto'
import { Agent, request as httpRequest } from 'node:http'
import { z } from 'zod'
import { t3Access, t3Origin } from '../host/settings.ts'
import { readPrivateFile, writePrivateFile } from './private-file.ts'
import { reconnectBefore, reminderPrefix, T3Error, type T3Link, type T3Message, type T3Port, type T3Project, type T3Status } from './t3-port.ts'

/**
 * The only tools the app calls (§13): start, send, and show a thread, and list the host's links and a
 * machine's projects. Nothing else reaches T3 but `initialize` and `ping`.
 */
export const t3Tools = {
  launch: 't3_thread_launch', send: 't3_thread_send', read: 't3_thread_read', links: 't3_environment_links', projects: 't3_project_list',
} as const

const protocolVersion = '2025-06-18'
/**
 * The `redirect_uri` the app registers. Nothing listens there and nothing goes there: T3 answers the
 * approval with JSON `{redirectTo}`, and the app reads `code` from it (P4 Q2).
 */
export const redirectUri = 'http://127.0.0.1:9/devchat-callback'
/** A bearer token's characters (RFC 6750 `b64token`): nothing that could end a header line. */
const b64token = z.string().max(8192).regex(/^[A-Za-z0-9._~+/-]+=*$/)
/** An approval code as the user pastes it: T3's `AUTO-…` codes, or a `t3 auth pairing create` token. */
export const approvalCode = z.string().trim().regex(/^[A-Za-z0-9._~+/=-]{4,512}$/)

/** `t3.json`: the token, with the origin and level it was approved for. Only the app's account reads it. */
const tokenFileSchema = z.object({ origin: z.string(), access: z.string(), token: b64token, expiresAt: z.iso.datetime() }).strict()
type TokenFile = z.infer<typeof tokenFileSchema>

/** Why a connect failed, in fixed words: `code`, T3 refused the code; `t3`, anything else. No error here quotes T3's answer. */
export class T3ConnectError extends Error {
  readonly reason: 'code' | 't3'
  constructor(reason: 'code' | 't3') {
    super(reason === 'code' ? 'T3 refused the approval code' : 'T3 did not complete the approval')
    this.name = 'T3ConnectError'
    this.reason = reason
  }
}

/** The MCP session T3 dropped, as after a restart: the client starts a new one (P4 Q5). */
class SessionGone extends Error {}

/**
 * A failure after T3 dropped the session in the middle of a call. T3 can answer 404 after the call
 * ran (its pre-response hook), so nothing that follows proves it did not act: a refusal of the new
 * session or of the call again, even a 401, is `uncertain`. It keeps its `state`, so a lost token
 * still stops the run.
 */
function afterLostSession(error: unknown) {
  if (error instanceof SessionGone) return new T3Error('T3 dropped the MCP session again', { kind: 'uncertain' })
  if (!(error instanceof T3Error) || error.kind === 'uncertain') return error
  const { state, reason } = error
  return new T3Error(error.message, { kind: 'uncertain', ...(state ? { state } : {}), ...(reason === 'unanswered' ? { reason } : {}) })
}

const definite = (message: string, state?: T3Status['state']) => new T3Error(message, { kind: 'definite', ...(state ? { state } : {}) })
const uncertain = (message: string) => new T3Error(message, { kind: 'uncertain' })
/** The request's deadline passed, before the answer's headers or while its body was read. */
const timedOut = () => new T3Error('T3 did not answer in time', { kind: 'uncertain', reason: 'timeout' })

/**
 * One HTTP answer, as the client reads it: its status, each value a header came with (a header sent
 * twice has two, never joined), and its body's bytes, which `close` stops.
 */
export type T3Answer = { status: number; headers: (name: string) => string[]; body: AsyncIterable<Uint8Array>; close: () => void }
/** Posts `body` and answers once the headers arrive; `signal` ends the request, answer included. Tests pass a fake. */
type T3Post = (url: string, headers: Record<string, string>, body: string, signal: AbortSignal) => Promise<T3Answer>

/**
 * The client's own connections. Node's environment proxy (`NODE_USE_ENV_PROXY` with `HTTP_PROXY`)
 * applies to `fetch` and the global agent, and a proxy on loopback would see the approval code and the
 * token, so every request goes straight to T3 over this agent. `node:http` follows no redirect.
 */
const direct = new Agent()

/**
 * One request over `direct`, answered once the headers arrive: never through a proxy, never past a
 * redirect. `devchat-host t3-connect` sends its own requests to T3 and the app this way too.
 */
export const requestDirect = (method: 'GET' | 'POST', url: string, headers: Record<string, string>, body: string, signal: AbortSignal) => new Promise<T3Answer>((resolve, reject) => {
  const sent = httpRequest(url, { method, headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) }, agent: direct, signal }, (response) => {
    resolve({
      status: response.statusCode ?? 0,
      headers: (name) => response.headersDistinct[name] ?? [],
      body: response,
      close: () => response.destroy(),
    })
  })
  sent.on('error', reject)
  sent.end(body)
})

const postDirect: T3Post = (url, headers, body, signal) => requestDirect('POST', url, headers, body, signal)

/**
 * A request that failed before an answer. A refused connection reached nothing; a timeout or a reset
 * may have reached T3 after it acted.
 */
function connectionFailure(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return timedOut()
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (code === 'ECONNREFUSED') return new T3Error('T3 refused the connection', { kind: 'definite', state: 'not-connected', reason: 'unanswered' })
  return uncertain('the connection to T3 failed')
}

/**
 * T3's tool failures (P4 Q4): a declared failure arrives as its message alone, or as JSON with its
 * `code` and `message`. Only these prove T3 refused before acting: a thread above the token's level,
 * which only the code `runtime_mode_escalation_denied` says (P6: its wording changes), a thread that
 * does not exist, and an archived thread, which T3's `sendToThread` refuses before anything else
 * (`ThreadManagementThreadArchivedError`, mapped to `thread_not_sendable`).
 */
const missingThread = (message: string, threadId: string) =>
  ['The thread was not found.', `Thread ${threadId} was not found.`, `Thread ${threadId} is no longer available.`].some((start) => message.startsWith(start))
/** T3's whole text for an archived thread, and nothing else: a longer message is not this refusal. */
const archivedThread = (message: string, threadId: string) => message === `Thread ${threadId} is archived and cannot receive messages.`
/**
 * T3's words for a linked machine that did not answer (T3 0.1.14 `PeerMcpClient`): its reachability
 * check, after the machine's name and address; the session it did not start; or a tunnel or proxy in
 * front of it that answered a gateway timeout (504, or Cloudflare's 524) for it. T3's code for these
 * is the generic `orchestration_error`, so only the words tell them apart.
 */
const unansweredMachine = (message: string) =>
  message.includes(' It may be offline or asleep, or its address may have changed, and the call did not run there.')
  || message.startsWith('The linked environment answered a reachability check, then did not start a session.')
  || ['504', '524'].some((status) => message.startsWith(`The linked environment's address answered HTTP ${status} instead of T3 Code.`))

/**
 * T3's words (0.1.14 `requireAdvertisedModel`, code `model_unavailable`) for a launch model the
 * machine's provider does not offer, or offers only in a newer version. T3 checks the model before it
 * makes the thread (`mcp.validateLaunchModelSelection`), and sends a failure with a message as that
 * text alone (`declaredFailureResult`), so only the words, for this call's model, tell it apart.
 */
const unavailableModel = (message: string, { instanceId, model }: ModelSelection) =>
  message.startsWith(`Model ${model} is not advertised by provider ${instanceId}.`) || message.startsWith(`Model ${model} needs provider ${instanceId} at `)

/** A launch's model, as T3 takes it: the provider instance and the model apart. */
type ModelSelection = { instanceId: string; model: string }

/**
 * A tool's failure as a `T3Error`, in fixed words: T3's text can quote what the call carried, so it
 * only decides the kind and never reaches a message or a log. A failure T3 says it refused before
 * acting is `definite`; any other, an internal error included, is `uncertain`, since T3 may have
 * acted before it failed and a retry after a re-approval would send the message again.
 */
function toolFailure({ text, structured, threadId, modelSelection }: { text: string; structured: unknown; threadId: string | undefined; modelSelection: ModelSelection | undefined }) {
  let code = declaredCode(structured)
  let message = text
  try {
    const encoded: unknown = JSON.parse(text)
    if (typeof encoded === 'object' && encoded !== null && 'message' in encoded && typeof encoded.message === 'string') {
      message = encoded.message
      code ??= declaredCode(encoded)
    }
  } catch {
    // Plain text: the usual form.
  }
  if (code === 'runtime_mode_escalation_denied') return definite('T3 refused the call: the thread runs above devchat\'s access level', 'mode-denied')
  if (modelSelection !== undefined && (code === 'model_unavailable' || unavailableModel(message, modelSelection))) {
    return new T3Error('T3 refused the launch: the model is not available on that machine', { kind: 'definite', reason: 'model-unavailable' })
  }
  const gone = threadId !== undefined && (missingThread(message, threadId) || (code === 'thread_not_found' && message !== 'The calling thread was not found.'))
  if (gone) return new T3Error('T3 refused the call: the thread does not exist', { kind: 'definite', reason: 'thread-missing' })
  // Archived, not gone: T3 can unarchive it, so the send is refused, and the user may stop trying.
  if (threadId !== undefined && archivedThread(message, threadId)) return definite('T3 refused the call: the thread is archived')
  // A machine that stopped answering costs the run one wait, as a call of devchat's own that ran out of time does.
  if (unansweredMachine(message)) return new T3Error('T3 did not reach the linked machine in time', { kind: 'uncertain', reason: 'timeout' })
  return uncertain('T3 answered the call with an error')
}

/** The `code` of a failure T3 declared as an object, if it names one. */
const declaredCode = (value: unknown) =>
  (typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : undefined)

/**
 * JSON-RPC errors a server answers before it runs the method: the request did not parse, is not a
 * request, names no method it has, or has arguments it refuses. Any other, such as -32603 (internal
 * error), may come after the tool acted.
 */
const refusedBeforeRunning = new Set([-32700, -32600, -32601, -32602])

/**
 * Reads an event stream (WHATWG `text/event-stream`): `feed` takes each decoded chunk and returns the
 * data of each event it completed, in order. Lines end in CRLF, LF, or CR alone, also with a CRLF
 * split across chunks; each chunk is scanned once, so a long stream costs its length, not its square.
 */
function eventStream() {
  let line = ''
  let data: string[] = []
  let type = ''
  let afterCR = false
  return (chunk: string) => {
    const events: string[] = []
    // A chunk that decoded to nothing, such as the first byte of a character, leaves a pending CR as it was.
    if (chunk === '') return events
    let text = afterCR && chunk.startsWith('\n') ? chunk.slice(1) : chunk
    afterCR = text.endsWith('\r')
    for (let end = text.search(/[\r\n]/); end !== -1; end = text.search(/[\r\n]/)) {
      const full = line + text.slice(0, end)
      line = ''
      text = text.slice(text.startsWith('\r\n', end) ? end + 2 : end + 1)
      if (full === '') {
        // Only a `message` event, named or not, carries JSON-RPC; another type is skipped.
        if (data.length > 0 && (type === '' || type === 'message')) events.push(data.join('\n'))
        data = []
        type = ''
        continue
      }
      const colon = full.indexOf(':')
      if (colon === 0) continue
      const field = colon === -1 ? full : full.slice(0, colon)
      const value = colon === -1 ? '' : full.slice(full.startsWith(': ', colon) ? colon + 2 : colon + 1)
      if (field === 'data') data.push(value)
      else if (field === 'event') type = value
    }
    line += text
    return events
  }
}

const maxAnswer = 4 * 1024 * 1024
/** An OAuth answer is a small JSON object: anything larger is not one. */
const maxOAuthAnswer = 64 * 1024
const rpcAnswer = z.object({ jsonrpc: z.literal('2.0'), id: z.number().int(), result: z.unknown().optional(), error: z.object({ code: z.number().int() }).loose().optional() })

/** Each chunk of `answer`'s body, in order, while the bytes so far stay within `cap`; `tooLarge` past it. */
async function* capped(answer: T3Answer, cap: number, tooLarge: () => Error) {
  let bytes = 0
  for await (const chunk of answer.body) {
    bytes += chunk.byteLength
    if (bytes > cap) throw tooLarge()
    yield chunk
  }
}

/** The whole body as text, up to `cap` bytes; it rejects past it. */
export async function readText(answer: T3Answer, cap: number, tooLarge: () => Error) {
  const chunks: Uint8Array[] = []
  for await (const chunk of capped(answer, cap, tooLarge)) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The JSON-RPC answer with `id` in `text`, or none. A message with `method` is T3's own request or
 * notification, whatever its id, and an answer holds exactly one of `result` and `error`.
 */
function rpcMessage(text: string, id: number) {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || 'method' in value || ('result' in value) === ('error' in value)) return undefined
  const message = rpcAnswer.safeParse(value)
  return message.success && message.data.id === id ? message.data : undefined
}

/**
 * The JSON-RPC answer with `id`, from a JSON body or an event stream, read up to 4 MiB. The stream may
 * carry other messages first; it is closed once the answer is in.
 */
async function readAnswer(answer: T3Answer, id: number) {
  const tooLarge = () => uncertain('T3 sent an answer too large to read')
  try {
    // The media type exactly, in any case, with any parameters: `text/event-stream; charset=utf-8`.
    const types = answer.headers('content-type')
    const media = types.length === 1 ? types[0]?.split(';', 1)[0]?.trim().toLowerCase() : undefined
    if (media !== 'text/event-stream') {
      const message = rpcMessage(await readText(answer, maxAnswer, tooLarge), id)
      if (message) return message
      throw uncertain('T3 sent an answer devchat cannot read')
    }
    const decoder = new TextDecoder()
    const feed = eventStream()
    for await (const chunk of capped(answer, maxAnswer, tooLarge)) {
      for (const data of feed(decoder.decode(chunk, { stream: true }))) {
        const message = rpcMessage(data, id)
        if (message) return message
      }
    }
    throw uncertain('T3 ended the stream without an answer')
  } catch (error) {
    throw error instanceof T3Error ? error : uncertain('T3 broke off its answer')
  } finally {
    answer.close()
  }
}

const toolResult = z.object({
  isError: z.boolean().nullish(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() }).loose()).default([]),
  structuredContent: z.unknown().optional(),
})
/** `runId` and `status` (P4): the turn the first message starts; T3 may answer null for either. */
const launched = z.object({ threadId: z.string().min(1), runId: z.string().min(1).nullish(), status: z.string().nullish() })
/** `runId` and `status` (P4): the turn the message starts or waits for; optional, so a peer that leaves them out still sends. */
const sent = z.object({ messageId: z.string().min(1), runId: z.string().min(1).nullish(), status: z.string().nullish() })
const readPage = z.object({
  items: z.array(z.object({
    itemId: z.string(), position: z.number().int(), type: z.string(), text: z.string().nullable(), textTruncated: z.boolean(), updatedAt: z.string(),
    runId: z.string().min(1).nullish(),
  })),
  /** The thread's newest runs, newest first (P4); missing from a peer that does not list them. */
  recentRuns: z.array(z.object({ runId: z.string().min(1), status: z.string() })).optional(),
  /** Null when nothing is older than the page; missing from peers that only read forward. */
  earlierPosition: z.number().int().nullable().optional(),
  /** The thread's own fields (P4: 36 of them); only its title and provider are read, and only when both are there, and its project when it names one. */
  thread: z.unknown().optional(),
})
const threadFields = z.object({ title: z.string(), providerInstanceId: z.string(), projectId: z.string().min(1).optional().catch(undefined) })
const linkList = z.object({
  environmentId: z.string().min(1),
  links: z.array(z.object({
    environmentId: z.string().min(1), label: z.string(), status: z.enum(['reachable', 'unreachable', 'expired']), access: z.string(), expiresAt: z.string(),
  })),
})
const projectPage = z.object({
  projects: z.array(z.object({
    id: z.string().min(1),
    title: z.string(),
    repositoryIdentity: z.object({ canonicalKey: z.string(), owner: z.string().nullish(), name: z.string().nullish(), displayName: z.string().nullish() }).nullish(),
  })),
  nextCursor: z.number().int().nonnegative().nullable(),
})
/** Pages of 100 one project list reads at most: a machine with more projects lists its first 1,000. */
const projectPages = 10

type T3McpOptions = {
  /** `t3.origin` from the host's settings: `http://127.0.0.1:<port>`, and no other. */
  origin: string
  /** `t3.access`: the level the app asks for. A code for another level fails (P4 Q2). */
  access: z.infer<typeof t3Access>
  /** `t3.json` in the app's state directory. */
  tokenFile: string
  /** The app's version, which `initialize` names. */
  version: string
  /** Tests only: what sends each request, in place of the direct connection. */
  post?: T3Post
  now?: () => Date
  /** Milliseconds each request may take, start to end. */
  timeout?: number
  /**
   * The `client_name` the approval registers, which T3 labels the token's session with: `devchat` for
   * the app. The hub proof scripts pass a per-run tag, so they can revoke their own session by it.
   */
  clientName?: string
}

/**
 * The app's T3 connection over MCP (§13, P4): a `T3Port`, the approval that gets its token, and the
 * reconnect reminder. Every request goes to `origin` on 127.0.0.1 and follows no redirect. A minimal
 * JSON-RPC client: Streamable HTTP with JSON or event-stream answers, one session that it starts
 * again when T3 answers 404 or 400 for it, as after a T3 restart. A 401 is `not-connected`; a send
 * to a thread above the token's level is `mode-denied`. No error or log holds the token or a code.
 */
export function createT3Mcp({ origin: configured, access, tokenFile, version, post: send = postDirect, now = () => new Date(), timeout = 20_000, clientName = 'devchat' }: T3McpOptions) {
  // In canonical form, as T3 writes it: on port 80, `http://127.0.0.1`, so `iss` and `resource` match T3's.
  const origin = new URL(t3Origin.parse(configured)).origin
  const endpoint = `${origin}/mcp`
  /** The MCP session, with the token that started it: a session belongs to that token alone. */
  let session: { token: string; id: Promise<string | null> } | null = null
  let nextId = 0
  let logged = ''

  /** The saved token, when it was approved for this origin and level; another one is never sent. */
  async function savedToken(): Promise<TokenFile | null> {
    let saved: TokenFile | undefined
    try {
      const text = await readPrivateFile(tokenFile)
      if (text === null) return null
      saved = tokenFileSchema.safeParse(JSON.parse(text)).data
    } catch (error) {
      // `readPrivateFile` refuses in fixed text that names the file; a parse error could quote the token.
      return unusable(error instanceof Error && error.message.startsWith(tokenFile) ? error.message : `${tokenFile} cannot be read or does not parse`)
    }
    if (!saved) return unusable(`${tokenFile} does not parse`)
    // Never sent: the token was approved for another T3 or another level than the settings now name.
    return saved.origin === origin && saved.access === access ? saved : unusable(`${tokenFile} was approved for another T3 origin or access level`)
  }

  /** No token: the file can't be used. Logged once per problem, not on every status check. */
  function unusable(problem: string) {
    if (problem !== logged) console.error(`devchat: t3: ${problem}; connect again to replace it`)
    logged = problem
    return null
  }

  /** One POST, with the whole request and its answer within `timeout`. A failure before an answer throws as it came. */
  const post = (url: string, headers: Record<string, string>, body: string) => {
    const signal = AbortSignal.timeout(timeout)
    return { signal, answer: send(url, headers, body, signal) }
  }

  /** One JSON-RPC request or notification under `sessionId`; the answer's result, or none for a notification. */
  async function request(token: TokenFile, sessionId: string | null, method: string, params: object, notification = false) {
    const id = ++nextId
    const { signal, answer: sending } = post(endpoint, {
      authorization: `Bearer ${token.token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId === null ? {} : { 'mcp-session-id': sessionId, 'mcp-protocol-version': protocolVersion }),
    }, JSON.stringify({ jsonrpc: '2.0', method, params, ...(notification ? {} : { id }) }))
    let response: T3Answer
    try {
      response = await sending
    } catch (error) {
      throw connectionFailure(error, signal)
    }
    const { status } = response
    const ok = status >= 200 && status <= 299
    if (!ok || notification) response.close()
    if (status === 401) throw definite('T3 refused the token', 'not-connected')
    if (sessionId !== null && (status === 404 || status === 400)) throw new SessionGone()
    if (status >= 500) throw uncertain(`T3 answered HTTP ${status}`)
    if (!ok) throw definite(`T3 refused the call: HTTP ${status}`)
    if (notification) return { response, result: undefined }
    // The deadline covers the answer's body too, as when T3 opens a stream and sends no result in time.
    const answer = await readAnswer(response, id).catch((error: unknown) => {
      throw signal.aborted ? timedOut() : error
    })
    // The error's message could quote the request: only its code is kept, and only a refusal before
    // the method ran is definite.
    if (answer.error) {
      const said = `T3 answered JSON-RPC error ${answer.error.code}`
      throw refusedBeforeRunning.has(answer.error.code) ? definite(said) : uncertain(said)
    }
    return { response, result: answer.result }
  }

  /** A new MCP session: `initialize`, then `notifications/initialized`. T3 names the session in a header. */
  async function initialize(token: TokenFile) {
    const { response } = await request(token, null, 'initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'devchat', version } })
    // One visible-ASCII value, as MCP defines it, or none: a session ID goes back to T3 in a header.
    const ids = response.headers('mcp-session-id')
    const [sessionId = null] = ids
    if (ids.length > 1 || (sessionId !== null && !/^[\x21-\x7e]{1,1024}$/.test(sessionId))) throw definite('T3 sent an MCP session ID devchat does not accept')
    await request(token, sessionId, 'notifications/initialized', {}, true)
    return sessionId
  }

  /**
   * A call in the current session, in a new one when T3 dropped it; only that once. T3 may have run
   * the call it dropped, so whatever the second go meets is uncertain (`afterLostSession`).
   */
  async function rpc(token: TokenFile, method: string, params: object) {
    for (let retry = false; ; retry = true) {
      const current = sessionFor(token)
      try {
        return (await request(token, await current.id, method, params)).result
      } catch (error) {
        if (retry) throw afterLostSession(error)
        if (!(error instanceof SessionGone)) throw error
        if (session === current) session = null
      }
    }
  }

  /**
   * The session for `token`: the current one when that token started it, else a new one, which
   * replaces it. A session that fails to start goes, unless a newer one took its place meanwhile.
   */
  function sessionFor(token: TokenFile) {
    if (session?.token === token.token) return session
    const started = { token: token.token, id: initialize(token) }
    session = started
    started.id.catch(() => {
      if (session === started) session = null
    })
    return started
  }

  /** The token to send: a definite `not-connected` without one, or once it expired. */
  async function liveToken() {
    const token = await savedToken()
    if (!token) throw definite('devchat has no T3 token: connect it in devchat', 'not-connected')
    if (Date.parse(token.expiresAt) <= now().getTime()) throw definite('the T3 token expired: connect again in devchat', 'not-connected')
    return token
  }

  /** One tool call and its structured result, read with `schema`; a T3 failure is a `T3Error`. */
  async function tool<T>(name: string, args: { threadId?: string; modelSelection?: ModelSelection; [field: string]: unknown }, schema: z.ZodType<T>): Promise<T> {
    const result = toolResult.safeParse(await rpc(await liveToken(), 'tools/call', { name, arguments: args }))
    if (!result.success) throw uncertain(`T3's answer to ${name} is not a tool result`)
    const text = result.data.content.flatMap((part) => (part.type === 'text' && part.text !== undefined ? [part.text] : [])).join('\n')
    if (result.data.isError) throw toolFailure({ text, structured: result.data.structuredContent, threadId: args.threadId, modelSelection: args.modelSelection })
    let structured = result.data.structuredContent
    try {
      structured ??= JSON.parse(text)
    } catch {
      // No structured result: below.
    }
    const parsed = schema.safeParse(structured)
    if (!parsed.success) throw uncertain(`T3's answer to ${name} is not one devchat reads`)
    return parsed.data
  }

  /** `environmentId` as T3 takes it: left out for the host's own machine. */
  const on = (environmentId: string | undefined) => (environmentId === undefined ? {} : { environmentId })

  const port: T3Port = {
    async launch({ title, projectId, model, message, clientRequestId, environmentId, runtimeMode }) {
      // The settings hold `<provider instance>/<model>`; T3 takes them apart.
      const at = model.indexOf('/')
      const modelSelection = { instanceId: model.slice(0, at), model: model.slice(at + 1) }
      // No `workspaceStrategy`: a worktree we name needs a `baseRef` (P8), and `t3_project_list` names no
      // default branch. Without one, T3 applies the project's own default (T3 0.1.14 `launch`): a new
      // worktree when the project's thread mode is worktree, else the project's checkout.
      const { threadId, runId, status } = await tool(t3Tools.launch, { title, projectId, modelSelection, message, clientRequestId, ...on(environmentId), ...(runtimeMode ? { runtimeMode } : {}) }, launched)
      return { threadId, ...(runId ? { runId } : {}), ...(status ? { status } : {}) }
    },
    async send({ threadId, message, clientRequestId, environmentId }) {
      // `queue`: never steer or restart the coordinator's turn in progress.
      const { messageId, runId, status } = await tool(t3Tools.send, { threadId, message, mode: 'queue', clientRequestId, ...on(environmentId) }, sent)
      return { messageId, ...(runId ? { runId } : {}), ...(status ? { status } : {}) }
    },
    async read({ threadId, limit, beforePosition, environmentId, runLimit }) {
      const { items, earlierPosition, thread, recentRuns } = await tool(t3Tools.read, {
        threadId, view: 'messages', limit, maxCharsPerItem: 20_000, ...(beforePosition === undefined ? {} : { beforePosition }),
        ...(runLimit === undefined ? {} : { runLimit }), ...on(environmentId),
      }, readPage)
      const fields = threadFields.safeParse(thread)
      const messages = items.map(({ itemId, position, type, text, textTruncated, updatedAt, runId }): T3Message => ({
        // Only these two types are messages; any other item, such as a proposed plan, is never an answer.
        id: itemId, position, role: type === 'user_message' ? 'user' : type === 'assistant_message' ? 'assistant' : 'other', text: text ?? '', createdAt: updatedAt,
        // An envelope's attempt key is its last line, which a cut text may have lost.
        ...(text === null || textTruncated ? { truncated: true as const } : {}),
        ...(runId ? { runId } : {}),
      }))
      return {
        messages: messages.sort((a, b) => a.position - b.position),
        ...(earlierPosition === undefined ? {} : { earlierPosition }),
        ...(fields.success ? { thread: { title: fields.data.title, providerInstanceId: fields.data.providerInstanceId, ...(fields.data.projectId ? { projectId: fields.data.projectId } : {}) } } : {}),
        ...(recentRuns ? { runs: recentRuns.map(({ runId, status }) => ({ runId, status })) } : {}),
      }
    },
    async links() {
      const { environmentId, links } = await tool(t3Tools.links, {}, linkList)
      return { environmentId, links: links.map(({ environmentId: id, label, status, access, expiresAt }): T3Link => ({ environmentId: id, label, status, access, expiresAt })) }
    },
    async projects({ environmentId }) {
      const projects: T3Project[] = []
      let cursor: number | null = 0
      for (let page = 0; page < projectPages && cursor !== null; page += 1) {
        const answer: z.infer<typeof projectPage> = await tool(t3Tools.projects, { limit: 100, ...(cursor === 0 ? {} : { cursor }), ...on(environmentId) }, projectPage)
        for (const { id, title, repositoryIdentity: identity } of answer.projects) {
          const repository = identity && {
            canonicalKey: identity.canonicalKey,
            ...(identity.owner == null ? {} : { owner: identity.owner }),
            ...(identity.name == null ? {} : { name: identity.name }),
            ...(identity.displayName == null ? {} : { displayName: identity.displayName }),
          }
          projects.push({ projectId: id, title, ...(repository ? { repository } : {}) })
        }
        cursor = answer.nextCursor
      }
      return projects
    },
    async status() {
      const token = await savedToken()
      if (!token) return { state: 'not-connected' }
      const { expiresAt } = token
      if (Date.parse(expiresAt) <= now().getTime()) return { state: 'not-connected', expiresAt }
      try {
        await rpc(token, 'ping', {})
        return { state: 'connected', expiresAt }
      } catch (error) {
        if (!(error instanceof T3Error)) throw error
        // T3 refused the token (a 401), or the level: its own answer about the token.
        if (error.state !== undefined && error.reason !== 'unanswered') return { state: error.state, expiresAt }
        // Anything else, such as a refused connection, an HTTP 500, or no answer: nothing works now,
        // but the token may still be good, so no new code is asked for.
        return { state: 'not-connected', expiresAt, reason: 'unanswered' }
      }
    },
  }

  /**
   * One OAuth request's JSON answer, read up to 64 KiB. A 4xx from the decision means T3 refused the
   * code; anything else odd is `t3`.
   */
  async function oauth(path: string, body: string, contentType: string, refusal: T3ConnectError['reason'] = 't3'): Promise<unknown> {
    let status: number
    let text: string
    try {
      const response = await post(`${origin}${path}`, { 'content-type': contentType, accept: 'application/json' }, body).answer
      status = response.status
      try {
        text = await readText(response, maxOAuthAnswer, () => new T3ConnectError('t3'))
      } finally {
        response.close()
      }
    } catch {
      throw new T3ConnectError('t3')
    }
    if (status >= 400 && status < 500) throw new T3ConnectError(refusal)
    // A redirect is refused too: the app follows none.
    if (status !== 200 && status !== 201) throw new T3ConnectError('t3')
    try {
      return JSON.parse(text)
    } catch {
      throw new T3ConnectError('t3')
    }
  }

  /**
   * The `code` in T3's `redirectTo`. First, that it is this request's answer: it goes to this client's
   * `redirect_uri`, with no fragment, and carries this request's `state` and, when present, this
   * origin as `iss`. Only then does its `error` say T3 refused the code; else it holds one `code`.
   */
  function codeFrom(redirectTo: string, state: string) {
    if (!URL.canParse(redirectTo) || redirectTo.includes('#')) throw new T3ConnectError('t3')
    const url = new URL(redirectTo)
    const one = (name: string) => {
      const values = url.searchParams.getAll(name)
      return values.length === 1 ? values[0] : undefined
    }
    const iss = url.searchParams.getAll('iss')
    const ours = `${url.origin}${url.pathname}` === redirectUri && url.username === '' && url.password === ''
    if (!ours || one('state') !== state || iss.length > 1 || (iss.length === 1 && iss[0] !== origin)) throw new T3ConnectError('t3')
    if (url.searchParams.has('error')) throw new T3ConnectError('code')
    const code = one('code')
    if (!code) throw new T3ConnectError('t3')
    return code
  }

  /**
   * The approval (P4 Q2): register, post the user's code as the decision for the configured level,
   * read `code` from `redirectTo`, and exchange it with PKCE for a token. The token replaces the saved
   * one only once T3 issued it, so a code T3 refuses, such as one for another level, leaves the old one.
   */
  async function approve(code: string) {
    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(16).toString('hex')
    const client = z.object({ client_id: z.string().min(1).max(4096) })
      .safeParse(await oauth('/oauth/mcp/register', JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }), 'application/json'))
    if (!client.success) throw new T3ConnectError('t3')
    const authorization = {
      response_type: 'code', client_id: client.data.client_id, redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state, resource: endpoint,
    }
    const decided = z.object({ redirectTo: z.string() })
      .safeParse(await oauth('/oauth/mcp/decision', JSON.stringify({ authorization, decision: { _tag: 'pairing-code', access, code } }), 'application/json', 'code'))
    if (!decided.success) throw new T3ConnectError('t3')
    const form = new URLSearchParams({
      grant_type: 'authorization_code', code: codeFrom(decided.data.redirectTo, state), redirect_uri: redirectUri,
      client_id: client.data.client_id, code_verifier: verifier, resource: endpoint,
    })
    const issued = z.object({ access_token: b64token, token_type: z.string().regex(/^bearer$/i), expires_in: z.number().positive().max(366 * 24 * 60 * 60) })
      .safeParse(await oauth('/oauth/mcp/token', form.toString(), 'application/x-www-form-urlencoded'))
    if (!issued.success) throw new T3ConnectError('t3')
    const expiresAt = new Date(now().getTime() + issued.data.expires_in * 1000).toISOString()
    await writePrivateFile(tokenFile, JSON.stringify({ origin, access, token: issued.data.access_token, expiresAt } satisfies TokenFile))
    // The next call, with the new token, starts its own session (`sessionFor`).
    return { expiresAt }
  }

  // Approvals run one at a time, so two never write the token file over each other.
  let queue: Promise<unknown> = Promise.resolve()
  function connect(code: string) {
    const result = queue.then(() => approve(code))
    queue = result.catch(() => {})
    return result
  }

  return {
    ...port,
    connect,
    /**
     * Archives a thread with `t3_thread_organize`. Not part of `T3Port`, and the app never calls it:
     * only the hub proof scripts (`scripts/hub-run.ts`) do, to archive the threads a run started.
     */
    async archive({ threadId, environmentId }: { threadId: string; environmentId?: string }) {
      await tool('t3_thread_organize', { action: 'archive', threadId, ...on(environmentId) }, z.unknown())
    },
    /** The level a code must be for, so the UI can say which to make. */
    access,
    /** The reconnect reminder's key, `reconnect@<expiresAt>`, from 3 days before the saved token expires; null before, or with no token. */
    async reminder() {
      const token = await savedToken()
      return token && now().getTime() >= Date.parse(token.expiresAt) - reconnectBefore ? `${reminderPrefix}${token.expiresAt}` : null
    },
  }
}

export type T3Mcp = ReturnType<typeof createT3Mcp>
