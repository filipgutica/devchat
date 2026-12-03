import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

/** Test helpers: T3 Code's auth as `devchat-host t3-connect` and the hub scripts meet it, and a PATH with fake `t3` and `tailscale`. */

export const host = 'devchat.example.test'
export const login = 'user@example.com'

type Pairing = { id: string; credential: string; label: string; kind: 'bootstrap' | 'code'; access?: string }
type Step = 'exchange' | 'mint' | 'decision' | 'redirect'

/**
 * T3 Code as `t3-connect` meets it, on 127.0.0.1: the `t3 auth` commands (the fake `t3` on PATH
 * forwards its argv here), the bootstrap token exchange, the pairing-token mint, and the OAuth
 * endpoints the app's connect route uses. Every credential it issues holds `SECRET`, so a test can
 * look for any of them in what the command printed or passed as arguments.
 */
export async function startT3(t: TestContext, { mcpSessions = false, mcp = 'hold' }: {
  /**
   * The MCP token's own session, labeled with the `client_name` its approval registered, as T3 lists
   * it (hub probe P1): the hub scripts revoke theirs by that label. Off, the app's connect makes none.
   */
  mcpSessions?: boolean
  /**
   * What `/mcp` does: holds each request open with no answer, as a T3 that stopped answering, answers
   * HTTP 500, or (`tools`) answers as a T3 with no linked machine and no project, so a hub script runs to its end.
   */
  mcp?: 'hold' | 'fail' | 'tools'
} = {}) {
  const pairings = new Map<string, Pairing>()
  /** Each session's `client`, as `t3 auth session list` gives it: T3 may give none, or one without a label. */
  const sessions = new Map<string, { label?: string | null } | null>()
  const accessTokens = new Map<string, string>()
  const grants = new Map<string, string>()
  let markMcpCalled = () => {}
  const mcpCalled = new Promise<void>((resolve) => { markMcpCalled = resolve })
  const fake = {
    origin: '',
    /** Each `t3` run's argv, as the command passed it. */
    argv: [] as string[][],
    /** Each HTTP path T3 was asked for. */
    paths: [] as string[],
    /** Each HTTP path and `t3` command, in the order they came. */
    events: [] as string[],
    /** The step that fails next: T3 refuses the exchange or the mint, answers the exchange with a redirect, or refuses the app's decision. */
    fail: null as Step | null,
    /** Sessions T3 holds that are not this run's, as the app's own `devchat` one. */
    sessions,
    /** `t3` commands, such as `auth session list`, that fail once, the next time they run. */
    failOnce: new Set<string>(),
    pairings,
    issued: [] as string[],
    /** Each `/mcp` request held open; `mcpCalled` resolves on the first `/mcp` request. */
    held: [] as ServerResponse[],
    mcpCalled,
    /** Runs before T3 handles each HTTP request, with its path: a test acts while the client waits on T3. */
    onRequest: null as ((path: string) => Promise<void> | void) | null,
  }
  let n = 0
  /** Each registered MCP client's `client_name`, by its ID. */
  const clients = new Map<string, string>()
  const issue = (kind: string) => {
    const secret = `${kind}-SECRET-${++n}`
    fake.issued.push(secret)
    return secret
  }
  const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
    response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  const body = async (incoming: IncomingMessage) => {
    let text = ''
    for await (const chunk of incoming as AsyncIterable<Buffer>) text += chunk.toString('utf8')
    return text
  }

  /** `t3 <argv>`: what it prints and its exit status. */
  function cli(argv: string[]): { status: number; stdout: string } {
    fake.argv.push(argv)
    const args = argv.filter((arg, at) => arg !== '--log-level' && argv[at - 1] !== '--log-level')
    const flag = (name: string) => args[args.indexOf(name) + 1]
    const command = args.filter((arg) => !arg.startsWith('--')).slice(0, 3).join(' ')
    fake.events.push(`t3 ${command || args[0]}`)
    if (fake.failOnce.delete(command)) return { status: 1, stdout: '' }
    if (args[0] === '--version') return { status: 0, stdout: '0.1.14\n' }
    if (command.startsWith('auth pairing create')) {
      const pairing: Pairing = { id: `pair-${++n}`, credential: issue('BOOT'), label: flag('--label') ?? '', kind: 'bootstrap' }
      pairings.set(pairing.id, pairing)
      return { status: 0, stdout: `${JSON.stringify({ id: pairing.id, credential: pairing.credential, label: pairing.label, scopes: [], expiresAt: '2026-12-02T12:05:00.000Z' }, null, 2)}\n` }
    }
    // As T3 may: the list leaves out approval codes, the ones /api/auth/pairing-token made.
    if (command === 'auth pairing list') return { status: 0, stdout: JSON.stringify([...pairings.values()].filter(({ kind }) => kind === 'bootstrap').map(({ id, label }) => ({ id, label }))) }
    if (command === 'auth pairing revoke') return { status: pairings.delete(args[3] ?? '') ? 0 : 1, stdout: '' }
    if (command === 'auth session list') return { status: 0, stdout: JSON.stringify([...sessions].map(([sessionId, client]) => ({ sessionId, method: 'bearer', scopes: [], client }))) }
    if (command === 'auth session revoke') return { status: sessions.delete(args[3] ?? '') ? 0 : 1, stdout: '' }
    return { status: 2, stdout: '' }
  }

  const server = createServer((incoming, response) => void (async () => {
    const path = new URL(incoming.url ?? '/', 'http://t3.invalid').pathname
    fake.paths.push(path)
    if (path !== '/fake/cli') fake.events.push(path)
    const text = await body(incoming)
    await fake.onRequest?.(path)
    if (path === '/fake/cli') return json(response, 200, cli(JSON.parse(text) as string[]))
    if (path === '/.well-known/t3/environment') return json(response, 200, { environmentId: 'env-host', label: 'host' })
    if (path === '/oauth/token') {
      const form = new URLSearchParams(text)
      const pairing = [...pairings.values()].find(({ credential, kind }) => kind === 'bootstrap' && credential === form.get('subject_token'))
      if (fake.fail === 'redirect') return response.writeHead(302, { location: `${fake.origin}/redirected` }).end()
      if (fake.fail === 'exchange' || !pairing) return json(response, 400, { error: 'invalid_grant', echoed: form.get('subject_token') })
      pairings.delete(pairing.id)
      const sessionId = `session-${++n}`
      sessions.set(sessionId, { label: form.get('client_label') ?? '' })
      const token = issue('ACCESS')
      accessTokens.set(token, sessionId)
      return json(response, 200, { access_token: token, token_type: 'Bearer', expires_in: 3600 })
    }
    if (path === '/api/auth/pairing-token') {
      const token = /^Bearer (.+)$/.exec(incoming.headers.authorization ?? '')?.[1] ?? ''
      if (!sessions.has(accessTokens.get(token) ?? '')) return json(response, 401, { error: 'unauthorized' })
      if (fake.fail === 'mint') return json(response, 500, { error: `could not mint for ${token}` })
      const { access, label } = JSON.parse(text) as { access: string; label: string }
      const code: Pairing = { id: `code-${++n}`, credential: issue('AUTO-CODE'), label, kind: 'code', access }
      pairings.set(code.id, code)
      return json(response, 201, { id: code.id, credential: code.credential, label, expiresAt: '2026-12-02T12:05:00.000Z', access })
    }
    if (path === '/oauth/mcp/register') {
      const clientId = `client-${++n}`
      clients.set(clientId, (JSON.parse(text) as { client_name: string }).client_name)
      return json(response, 201, { client_id: clientId })
    }
    if (path === '/oauth/mcp/decision') {
      const { authorization, decision } = JSON.parse(text) as { authorization: Record<string, string>; decision: { access: string; code: string } }
      const code = [...pairings.values()].find(({ credential, kind }) => kind === 'code' && credential === decision.code)
      if (fake.fail === 'decision' || !code || code.access !== decision.access) return json(response, 400, { error: 'invalid_request' })
      pairings.delete(code.id)
      const grant = `grant-${++n}`
      grants.set(grant, authorization.code_challenge ?? '')
      const url = new URL(authorization.redirect_uri ?? '')
      url.search = new URLSearchParams({ code: grant, state: authorization.state ?? '', iss: fake.origin }).toString()
      return json(response, 200, { redirectTo: url.href })
    }
    if (path === '/oauth/mcp/token') {
      if (mcpSessions) sessions.set(`session-${++n}`, { label: clients.get(new URLSearchParams(text).get('client_id') ?? '') ?? null })
      return json(response, 200, { access_token: issue('MCP'), token_type: 'Bearer', expires_in: 30 * 86_400 })
    }
    if (path === '/mcp') {
      markMcpCalled()
      if (mcp === 'fail') return json(response, 500, {})
      if (mcp === 'tools') return mcpAnswer(response, JSON.parse(text) as { id?: number; method: string; params?: { name?: string } })
      return void fake.held.push(response)
    }
    json(response, 404, {})
  })().catch((error: unknown) => {
    if (!response.headersSent) response.writeHead(500)
    response.end(String(error))
  }))
  /** `/mcp` as T3 with no linked machine and no project: `initialize`, its notification, and the two list tools. */
  function mcpAnswer(response: ServerResponse, { id, method, params }: { id?: number; method: string; params?: { name?: string } }) {
    if (id === undefined) return void response.writeHead(202).end()
    if (method === 'initialize') return json(response, 200, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 't3', version: '0.1.14' } } }, { 'mcp-session-id': 'session-mcp' })
    const structured = params?.name === 't3_environment_links' ? { environmentId: 'env-host', links: [] }
      : params?.name === 't3_project_list' ? { projects: [], nextCursor: null } : null
    if (structured === null) return json(response, 200, { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'unknown tool' }] } })
    json(response, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured } })
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((done) => {
    for (const held of fake.held) held.destroy()
    server.close(done)
  }))
  fake.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return fake
}

/** A directory for PATH with a fake `t3`, forwarding to `t3`'s server, and a fake `tailscale` that reports `self`. */
export async function fakeBin(t: TestContext, { t3 = true, self = { Self: { DNSName: `${host}.`, UserID: 7 }, User: { 7: { LoginName: login } } } }: { t3?: boolean; self?: unknown } = {}) {
  const bin = await mkdtemp(join(tmpdir(), 'devchat-t3-connect-bin-'))
  t.after(() => rm(bin, { recursive: true, force: true }))
  if (t3) {
    await writeFile(join(bin, 't3'), `#!${process.execPath}
const answer = await fetch(process.env.FAKE_T3_URL + '/fake/cli', { method: 'POST', body: JSON.stringify(process.argv.slice(2)) })
const { status, stdout } = await answer.json()
process.stdout.write(stdout)
process.exitCode = status
`)
    await chmod(join(bin, 't3'), 0o755)
  }
  await writeFile(join(bin, 'tailscale'), `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(self))})\n`)
  await chmod(join(bin, 'tailscale'), 0o755)
  return bin
}

/** No credential T3 issued shows in what the command printed or in any argument it passed to `t3`. */
export function assertNoSecret(fake: Awaited<ReturnType<typeof startT3>>, { stdout, stderr }: { stdout: string; stderr: string }) {
  const argv = JSON.stringify(fake.argv)
  for (const secret of fake.issued) {
    assert.ok(!stdout.includes(secret), `stdout holds ${secret}`)
    assert.ok(!stderr.includes(secret), `stderr holds ${secret}`)
    assert.ok(!argv.includes(secret), `an argument holds ${secret}`)
  }
  assert.doesNotMatch(`${stdout}${stderr}${argv}`, /SECRET/)
}
