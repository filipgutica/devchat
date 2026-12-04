import type { Board, MessageView } from '@vercel/board'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { z } from 'zod'
import { machineKey, type Settings } from '../host/settings.ts'
import { attachmentOf, boardMarker, channels, groupOf, intentSchema, itemGroups, labelValue, rid } from '../shared/layout.ts'
import { currentText, itemParts } from '../shared/items.ts'
import { isGithubRepo } from '../shared/github.ts'
import { createBoardPort, type BoardPort } from './board-port.ts'
import type { T3State } from './t3-port.ts'
import { header, json, readBody, tailnetGate } from './ui-route.ts'
import type { Whois } from './whois.ts'
import { allThreads, findOwn, originEnv, readWholeThread, type PostDecision, type StateWriter } from './writer.ts'

export type McpRouteOptions = {
  settings: Pick<Settings, 'login' | 'host' | 'httpsPort' | 'machines' | 'mcp'>
  /** tailscaled's answer for a peer address (`createLocalWhois`). */
  whois: Whois
  /** This host's OS host name, `os.hostname()`: the machine name for a request from the host's own node. */
  hostname: string
  writer: Pick<StateWriter, 'post'>
  openBoard: () => Board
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

const listArgs = z.strictObject({
  repo: z.string().refine(isGithubRepo).nullable().optional(),
  status: z.enum(itemGroups).optional(),
  thread: labelValue.optional(),
})
const showArgs = z.strictObject({ rid })

const tools = [
  {
    name: 'whoami',
    description: 'Who devchat verified this caller to be: the machine (tailnet whois, matched against the host\'s machine map), its T3 environment, the tailnet login, the board contract, and the T3 connection state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'post',
    description: 'Submit one devchat intent, the JSON the outbox holds (docs/layout.md, Intents). devchat answers {rid, applied: true, inbox} on success and {rid, refused: <reason>} on refusal. A refused write includes inbox when a receipt holds the intent. For a root with provenance or a start, devchat sets its machine to the verified one.',
    inputSchema: { type: 'object', required: ['v', 'rid', 'kind', 'by'] },
  },
  {
    name: 'item_list',
    description: 'List work items. Omit repo for all projects, or pass null for Inbox. Pass thread for open items attached to that T3 thread in the caller’s verified environment.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { repo: { type: ['string', 'null'] }, status: { enum: itemGroups }, thread: { type: 'string' } },
    },
  },
  {
    name: 'item_show',
    description: 'Read one work item by its exact rid, with its replies in log order.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['rid'], properties: { rid: { type: 'string' } } },
  },
]

const rpcResult = (response: ServerResponse, id: RpcId, result: unknown) => json(response, 200, { jsonrpc: '2.0', id, result })
const rpcError = (response: ServerResponse, status: number, id: RpcId, code: number, message: string) =>
  json(response, status, { jsonrpc: '2.0', id, error: { code, message } })
/** A tool's answer: JSON text, and the same object as structured content. */
const toolResult = (answer: object, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer, ...(isError ? { isError } : {}) })

const itemPost = ({ text, labels, createdAt }: MessageView) => ({ text, labels, createdAt })

const itemRoot = (root: MessageView, machines: Settings['machines']) => {
  const attachment = attachmentOf(root.labels)
  return {
    ...itemPost(root),
    name: root.labels.name ?? itemParts(root.text).name,
    group: groupOf(root.labels),
    ...(attachment && { attachment: { ...attachment, env: originEnv(attachment, machines) } }),
  }
}

async function listItems({ port, query: { repo, status, thread }, machines, env }: {
  port: BoardPort; query: z.infer<typeof listArgs>; machines: Settings['machines']; env: string | undefined
}) {
  const threads = await allThreads(port, { channel: channels.work })
  const items = threads.flatMap(({ message }) => {
    const { labels } = message
    if (!labels.rid || (repo !== undefined && labels.repo?.toLowerCase() !== repo?.toLowerCase())) return []
    const item = itemRoot(message, machines)
    if (thread !== undefined && (env === undefined || item.attachment?.env !== env
      || item.attachment.thread !== thread || item.group === 'done')) return []
    return status !== undefined && status !== item.group ? [] : [item]
  })
  return { items }
}

async function showItem({ port, rid, machines }: { port: BoardPort; rid: string; machines: Settings['machines'] }) {
  const post = await findOwn(port, `app:${rid}`)
  if (!post || post.deleted || post.re !== null || post.channel !== channels.work) return { item: null }
  const { root, replies } = await readWholeThread(port, post.id)
  if (root.deleted) return { item: null }
  return { item: { ...itemRoot(root, machines), text: currentText({ root, replies }).text, replies: replies.filter(({ deleted }) => !deleted).map(itemPost) } }
}

/**
 * devchat's MCP server (hub plan §1.2) at `POST /mcp`: Streamable HTTP, stateless, JSON answers
 * only, no event stream and no session. It answers `initialize`, `ping`, `tools/list`, and
 * `tools/call` for `whoami`, `post`, `item_list`, and `item_show`; a notification gets 202 with no body.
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
 * Machine verification delegates to every process on that machine. The thread, harness, and by
 * fields are its claims. Direct Board intents can still apply, with no verified thread binding.
 * On loopback the host trusts local processes, as the UI route does.
 */
export function createMcpRoute({ settings, whois, hostname, writer, openBoard, version, contract, t3State, onWrite }: McpRouteOptions) {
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
    const machine = machineKey(settings.machines, name)
    return machine === undefined ? { refused: 'machine' } : { machine }
  }

  /** `post`: the intent with its root's machine overwritten, written and decided by the writer. */
  async function post(args: Record<string, unknown>, machine: string): Promise<PostDecision | 'params'> {
    if (!rid.safeParse(args.rid).success) return 'params'
    const parsed = intentSchema.safeParse(args)
    // Refused at the door, nothing written: the issues would quote the request.
    if (!parsed.success) return { rid: String(args.rid), refused: 'invalid' }
    const intent = parsed.data
    const decision = await writer.post({ intent, machine })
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
    if (name === 'item_list' || name === 'item_show') {
      const query = name === 'item_list' ? listArgs.safeParse(args) : showArgs.safeParse(args)
      if (!query.success) return rpcError(response, 200, id, -32602, 'Invalid item arguments')
      try {
        const port = createBoardPort(openBoard())
        const epoch = (await findOwn(port, boardMarker.id))?.labels.epoch ?? null
        const { machines } = settings
        const result = 'rid' in query.data ? await showItem({ port, rid: query.data.rid, machines })
          : await listItems({ port, query: query.data, machines, env: machines[machine] })
        return rpcResult(response, id, toolResult({ epoch, ...result }))
      } catch (error) {
        console.error('devchat: MCP item read failed:', error instanceof Error ? error.message : error)
        return rpcResult(response, id, toolResult({ error: 'devchat could not read its board' }, true))
      }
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
