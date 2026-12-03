import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { z } from 'zod'
import type { Settings } from '../host/settings.ts'
import { intentSchema, rid, type Intent } from '../shared/layout.ts'
import type { T3State } from './t3-port.ts'
import { header, json, readBody, tailnetGate } from './ui-route.ts'
import type { Whois } from './whois.ts'
import type { PostDecision, StateWriter } from './writer.ts'

export type McpRouteOptions = {
  settings: Pick<Settings, 'login' | 'host' | 'httpsPort' | 'machines' | 'mcp'>
  /** tailscaled's answer for a peer address (`createLocalWhois`). */
  whois: Whois
  /** This host's OS host name, `os.hostname()`: the machine name for a request from the host's own node. */
  hostname: string
  writer: Pick<StateWriter, 'post'>
  /** The app's version, `initialize` names it. */
  version: string
  /** The board contract `/devchat.json` reports. */
  contract: number
  /** The T3 connection's state, as `/devchat.json` reports it. */
  t3State: () => T3State
  /** Runs after each `post` that wrote: main wakes the ingest loop, so push and the bridge follow. */
  onWrite?: () => void
}

/** Why the machine check refused a request: its step, the HTTP status, and fixed words. */
export const machineRefusals = {
  'no-peer': [403, 'the request names no tailnet peer'],
  whois: [503, 'tailscaled did not say who the peer is'],
  machine: [403, 'the peer is not a machine of the host\'s map'],
} as const satisfies Record<string, readonly [number, string]>
type MachineRefusal = keyof typeof machineRefusals

/** The MCP protocol versions this server answers in; it takes a client's when listed, else the first. */
const protocolVersions = ['2025-06-18', '2025-11-25', '2025-03-26']

const rpcRequest = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  // A request has an ID; a notification has none. MCP allows no null ID.
  id: z.union([z.string(), z.number().int()]).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
})
type RpcId = string | number | null

const toolCall = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() })

const tools = [
  {
    name: 'whoami',
    description: 'Who devchat verified this caller to be: the machine (tailnet whois, matched against the host\'s machine map), its T3 environment, the tailnet login, the board contract, and the T3 connection state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'post',
    description: 'Submit one devchat intent, the JSON the outbox holds (docs/layout.md, Intents). devchat overwrites a root\'s machine with the verified one, writes the intent to inbox, applies it, and answers {rid, applied: true} or {rid, refused: <reason>}, with inbox, the inbox post that holds it.',
    inputSchema: { type: 'object', required: ['v', 'rid', 'kind', 'by'] },
  },
]

const rpcResult = (response: ServerResponse, id: RpcId, result: unknown) => json(response, 200, { jsonrpc: '2.0', id, result })
const rpcError = (response: ServerResponse, status: number, id: RpcId, code: number, message: string) =>
  json(response, status, { jsonrpc: '2.0', id, error: { code, message } })
/** A tool's answer: JSON text, and the same object as structured content. */
const toolResult = (answer: object, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer, ...(isError ? { isError } : {}) })

/** A root intent that names its machine: a todo or a work item, but no work-lane todo, which names none. */
const namesMachine = (intent: Intent): intent is Extract<Intent, { kind: 'todo' | 'work' }> =>
  (intent.kind === 'todo' && intent.work === undefined) || intent.kind === 'work'

/**
 * devchat's MCP server (hub plan §1.2) at `POST /mcp`: Streamable HTTP, stateless, JSON answers
 * only, no event stream and no session. It answers `initialize`, `ping`, `tools/list`, and
 * `tools/call` for `whoami` and `post`; a notification gets 202 with no body.
 *
 * Each request passes the UI route's `tailnetGate` (exact `Host`, the configured login), then the
 * machine check: the peer is the last `X-Forwarded-For` entry. `tailscale serve` sets the header to
 * the address it took the connection from, replacing any the client sent (Tailscale 1.104.5,
 * `ipn/ipnlocal/serve.go`, `addProxyForwardedHeaders`); a proxy that appends instead leaves the real
 * peer last too. tailscaled's whois names the node;
 * and its machine name, the first label of its MagicDNS name (`createLocalWhois`), or this host's
 * `hostname` when the node is the host's own, must be a key of the host's machine map, ignoring case. Refusals are fixed words (`machineRefusals`), never
 * the request's or tailscaled's text. A browser request is refused too: a page has no use here.
 *
 * This is a provenance check, not a security boundary. Any tailnet client of the login can still
 * post an intent to Board's `inbox` directly; it then applies as a claim, without `mv`. And any
 * process on the host can forge these headers on loopback, as spec §13 accepts for the UI route.
 */
export function createMcpRoute({ settings, whois, hostname, writer, version, contract, t3State, onWrite }: McpRouteOptions) {
  const gate = tailnetGate({ settings })

  /** The machine of the host's map the request comes from, or the step that refused it. */
  async function verifiedMachine(request: IncomingMessage): Promise<{ machine: string } | { refused: MachineRefusal }> {
    // The last entry of the last header: a proxy that adds a header line instead of appending is read the same.
    const peer = request.headersDistinct['x-forwarded-for']?.at(-1)?.split(',').at(-1)?.trim()
    if (peer === undefined || isIP(peer) === 0) return { refused: 'no-peer' }
    let answer
    try {
      answer = await whois(peer)
    } catch (error) {
      console.error('devchat: whois failed:', error instanceof Error ? error.name : 'unknown error')
      return { refused: 'whois' }
    }
    if (answer === 'unknown') return { refused: 'machine' }
    const name = (answer.self ? hostname : answer.name).toLowerCase()
    // The host's own entry belongs to the host's node alone: Tailscale keeps MagicDNS names unique,
    // but not apart from the host's OS host name, so a peer named like it is not the host.
    if (!answer.self && name === hostname.toLowerCase()) return { refused: 'machine' }
    const machine = Object.keys(settings.machines).find((key) => key.toLowerCase() === name)
    return machine === undefined ? { refused: 'machine' } : { machine }
  }

  /** `post`: the intent with its root's machine overwritten, written and decided by the writer. */
  async function post(args: Record<string, unknown>, machine: string): Promise<PostDecision | 'params'> {
    if (!rid.safeParse(args.rid).success) return 'params'
    const parsed = intentSchema.safeParse(args)
    // Refused at the door, nothing written: the issues would quote the request.
    if (!parsed.success) return { rid: String(args.rid), refused: 'invalid' }
    const intent = parsed.data
    const decision = await writer.post(namesMachine(intent) ? { intent: { ...intent, machine }, machine } : { intent, machine: null })
    if (decision.inbox !== undefined) onWrite?.()
    return decision
  }

  async function call(response: ServerResponse, id: RpcId, params: unknown, machine: string) {
    const parsed = toolCall.safeParse(params)
    if (!parsed.success) return rpcError(response, 200, id, -32602, 'Invalid params')
    const { name, arguments: args = {} } = parsed.data
    if (name === 'whoami') {
      if (Object.keys(args).length > 0) return rpcError(response, 200, id, -32602, 'whoami takes no arguments')
      return rpcResult(response, id, toolResult({ machine, env: settings.machines[machine], login: settings.login, contract, t3: t3State() }))
    }
    if (name !== 'post') return rpcError(response, 200, id, -32602, 'Unknown tool')
    let decision
    try {
      decision = await post(args, machine)
    } catch (error) {
      console.error('devchat: MCP post failed:', error instanceof Error ? error.message : error)
      return rpcResult(response, id, toolResult({ error: 'devchat could not reach its board; send the same intent again' }, true))
    }
    if (decision === 'params') return rpcError(response, 200, id, -32602, 'post takes an intent with a valid rid')
    return rpcResult(response, id, toolResult(decision))
  }

  /** Answers a request to `/mcp`. */
  return async (request: IncomingMessage, response: ServerResponse) => {
    const refused = gate(request)
    if (refused) return json(response, refused.status, refused.body)
    if (request.method !== 'POST') return void response.writeHead(405, { Allow: 'POST' }).end()
    const origin = header(request, 'origin')
    if (request.headers['sec-fetch-site'] !== undefined || (request.headers.origin !== undefined && origin !== `https://${header(request, 'host')}`)) {
      return json(response, 403, { error: 'browser request' })
    }
    // A client sends the version it negotiated on each request after `initialize`; one this server
    // does not speak is `400` (MCP 2025-06-18, Transports, Protocol Version Header). None is fine.
    const asked = request.headersDistinct['mcp-protocol-version']
    if (asked !== undefined && (asked.length !== 1 || !protocolVersions.includes(asked[0] ?? ''))) {
      return json(response, 400, { error: 'unsupported MCP-Protocol-Version' })
    }
    const verified = await verifiedMachine(request)
    if ('refused' in verified) {
      const [status, error] = machineRefusals[verified.refused]
      return json(response, status, { error, refused: verified.refused })
    }
    if (header(request, 'content-type')?.split(';')[0]?.trim() !== 'application/json') return json(response, 415, { error: 'send application/json' })
    const text = await readBody(request)
    if (text === null) return json(response, 413, { error: 'request body too large' })
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return rpcError(response, 400, null, -32700, 'Parse error')
    }
    const parsed = rpcRequest.safeParse(body)
    if (!parsed.success) return rpcError(response, 400, null, -32600, 'Invalid Request')
    const { method, id, params } = parsed.data
    if (id === undefined) return void response.writeHead(202).end()
    if (method === 'initialize') {
      const asked = params?.protocolVersion
      return rpcResult(response, id, {
        protocolVersion: typeof asked === 'string' && protocolVersions.includes(asked) ? asked : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'devchat', version },
      })
    }
    if (method === 'ping') return rpcResult(response, id, {})
    if (method === 'tools/list') return rpcResult(response, id, { tools })
    if (method === 'tools/call') return call(response, id, params, verified.machine)
    return rpcError(response, 200, id, -32601, 'Method not found')
  }
}
