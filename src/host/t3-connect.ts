import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { readText, requestDirect } from '../server/t3-mcp.ts'
import { parseSelfName } from './serve.ts'
import { t3Access, t3Origin } from './settings.ts'

/**
 * `devchat-host t3-connect` (devchat#32, hub plan H2a): connects the devchat app to T3 with no code
 * to paste. Run as the user who owns T3, without sudo. It mints a one-use approval code headlessly,
 * as T3's own dialog would, and hands it to the app's connect route on loopback, the route the UI's
 * Connect button posts to: one exchange path, and the app's account the only writer of its token.
 *
 * 1. Preflight, minting nothing: the app's `/devchat.json` names T3's level and origin (flags only
 *    fill what an older app leaves out, and must agree with what it names); `t3` is on PATH; T3
 *    names its environment on its loopback origin; the app's UI route takes this host's name and the
 *    tailnet login.
 * 2. Mint: `t3 auth pairing create` with a random per-run tag gives a bootstrap credential, which
 *    `<origin>/oauth/token` exchanges for an access token, with which `<origin>/api/auth/pairing-token`
 *    mints the code. The minting session, found by its tag in `t3 auth session list`, is revoked then.
 * 3. Hand off: `POST /api/ui/t3/connect` on the app, with the headers `tailscale serve` would send.
 *
 * Every credential stays in this process: none goes in an argument, a log, an error, or a file, and
 * the command prints only its own fixed words, never T3's or the app's text. Requests go straight
 * to 127.0.0.1, never through a proxy, and follow no redirect. Whatever fails, the minting session
 * is revoked by its tag, never by label `devchat` (the app's own session may carry it), and the
 * bootstrap credential and the code are revoked by their IDs unless T3 consumed them.
 */

/** A failure in this command's own fixed words: nothing from T3, the app, or a credential. */
export class T3ConnectFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'T3ConnectFailure'
  }
}

export type T3ConnectOptions = {
  appPort: number
  httpsPort: number
  /** `--level`: fills in an app that does not report its level; must match one that does. */
  level?: string | undefined
  /** `--t3-origin`: likewise for T3's origin. */
  origin?: string | undefined
  /** `--login`: the tailnet login, for a node whose tailscale status names none (a tagged node). */
  login?: string | undefined
}

/** One answer's body is small JSON from loopback: anything larger is not one. */
const maxAnswer = 64 * 1024
const timeout = 15_000

/** The scopes a pairing-token mint needs; Full access mints a code that grants these two as well. */
const scopesFor = (level: string) => ['access:write', 'orchestration:read', 'orchestration:operate', ...(level === 'full-access' ? ['settings:write', 'source-control:write'] : [])]

/** One loopback request; its status and parsed JSON body, or null for a body that is not JSON. Any failure before an answer is `fail`. */
async function call(method: 'GET' | 'POST', url: string, headers: Record<string, string>, body: string, fail: string) {
  try {
    const answer = await requestDirect(method, url, headers, body, AbortSignal.timeout(timeout))
    try {
      const text = await readText(answer, maxAnswer, () => new T3ConnectFailure(fail))
      let json: unknown = null
      try {
        json = JSON.parse(text)
      } catch {
        // Not JSON: the caller reads only the status.
      }
      return { status: answer.status, json }
    } finally {
      answer.close()
    }
  } catch {
    throw new T3ConnectFailure(fail)
  }
}

/** `t3 <args>` with its logs off; its stdout, or null when it failed. Nothing it prints reaches this command's output. */
function t3(args: string[]) {
  const result = spawnSync('t3', [...args, '--log-level', 'none'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
    throw new T3ConnectFailure('t3 is not on PATH: run t3-connect as the user who runs T3 Code, with its t3 command on PATH')
  }
  return result.status === 0 ? result.stdout : null
}

const appInfo = z.object({
  t3: z.object({ state: z.string(), access: z.string().optional(), origin: z.string().optional() }),
})

/** The level and origin to connect at: the app's, with a flag only where the app names none. */
async function target({ appPort, level, origin }: T3ConnectOptions) {
  const { status, json } = await call('GET', `http://127.0.0.1:${appPort}/devchat.json`, {}, '',
    `the devchat app does not answer on 127.0.0.1:${appPort}: start it, or pass --app-port, then run t3-connect again`)
  const info = appInfo.safeParse(json)
  if (status !== 200 || !info.success) throw new T3ConnectFailure(`127.0.0.1:${appPort} is not a devchat app that answers /devchat.json`)
  const reported = info.data.t3
  // Checked before `pick` compares or prints them: a value T3 does not take is never repeated.
  if (reported.access !== undefined && !t3Access.safeParse(reported.access).success) throw new T3ConnectFailure('devchat reports a T3 level t3-connect cannot use: check its install')
  if (reported.origin !== undefined && !t3Origin.safeParse(reported.origin).success) throw new T3ConnectFailure('devchat reports a T3 origin t3-connect cannot use: check its install')
  if (reported.state === 'off') throw new T3ConnectFailure('T3 is off in devchat: install with --t3-origin http://127.0.0.1:<port> and --t3-access <level> first')
  const pick = (name: string, named: string | undefined, flag: string | undefined) => {
    if (named !== undefined && flag !== undefined && named !== flag) throw new T3ConnectFailure(`devchat asks for ${name} ${named}, not ${flag}: leave out the flag, or install with the one you want`)
    const value = named ?? flag
    if (value === undefined) throw new T3ConnectFailure(`devchat does not report T3's ${name}: pass --${name === 'level' ? 'level' : 't3-origin'}`)
    return value
  }
  const access = t3Access.safeParse(pick('level', reported.access, level))
  const loopback = t3Origin.safeParse(pick('origin', reported.origin, origin))
  if (!access.success) throw new T3ConnectFailure('the level is not one T3 takes: read-only, approval-required, auto-accept-edits, auto, or full-access')
  if (!loopback.success) throw new T3ConnectFailure('T3\'s origin must be http://127.0.0.1:<port>, on this host')
  return { level: access.data, origin: loopback.data }
}

/** This node's tailnet name and the login `tailscale serve` names its user by, as the app's UI route checks them. */
function tailnet(login: string | undefined) {
  const result = spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
  if (result.status !== 0) throw new T3ConnectFailure('tailscale status --json failed: t3-connect needs this host\'s tailnet name')
  let host: string
  let status: unknown
  try {
    status = JSON.parse(result.stdout)
    host = parseSelfName(result.stdout)
  } catch {
    throw new T3ConnectFailure('tailscale status --json did not name this node: turn on MagicDNS for the tailnet')
  }
  if (login !== undefined) return { host, login: login.trim().toLowerCase() }
  const self = z.object({ Self: z.object({ UserID: z.union([z.number(), z.string()]) }), User: z.record(z.string(), z.object({ LoginName: z.string() })) }).safeParse(status)
  const named = self.success ? self.data.User[String(self.data.Self.UserID)]?.LoginName : undefined
  if (named === undefined || !named.includes('@')) throw new T3ConnectFailure('tailscale names no user login for this node: pass --login <your tailnet login>')
  return { host, login: named.toLowerCase() }
}

/** T3 Code answers on its origin: its environment descriptor, which it serves without auth, names an environment. */
export async function checkT3(origin: string) {
  const { status, json } = await call('GET', `${origin}/.well-known/t3/environment`, { accept: 'application/json' }, '',
    `T3 does not answer at ${origin}: start T3 Code, then run t3-connect again`)
  const environment = z.object({ environmentId: z.string() }).safeParse(json)
  if (status !== 200 || !environment.success) throw new T3ConnectFailure(`${origin} answers, but not as T3 Code: check T3's origin in devchat`)
}

const listedSessions = z.array(z.object({ sessionId: z.string().min(1), client: z.object({ label: z.string().nullish() }).loose().nullish() }).loose())

/**
 * The credentials one run made, revoked by what names them alone: the minting session by the run's
 * tag, which must match exactly one session, and the bootstrap credential and the code by their IDs,
 * unless T3 consumed them. The IDs are revoked directly: `t3 auth pairing list` may not list a code.
 */
export function createCleanup(tag: string) {
  const pairings = new Set<string>()
  let session: 'none' | 'expected' | 'revoked' = 'none'
  /** Why the minting session is not revoked yet, from the last try only: a retry that works clears it. */
  let sessionProblem: string | null = null
  const problems: string[] = []

  /** The minting session, by the tag; once, right after the code is minted, and again at the end if that failed. */
  function revokeSession() {
    if (session === 'revoked') return
    sessionProblem = null
    const listed = t3(['auth', 'session', 'list', '--json'])
    const sessions = listed === null ? null : listedSessions.safeParse(safeJson(listed))
    if (!sessions?.success) {
      sessionProblem = `could not list T3's sessions to revoke the minting session; revoke the one labeled ${tag} with t3 auth session revoke`
      return
    }
    const ours = sessions.data.filter(({ client }) => client?.label === tag)
    if (ours.length === 0) {
      if (session === 'expected') sessionProblem = `T3 lists no session labeled ${tag}; check t3 auth session list`
      session = 'revoked'
      return
    }
    if (ours.length > 1) {
      sessionProblem = `T3 lists ${ours.length} sessions labeled ${tag}; none was revoked: check t3 auth session list`
      return
    }
    if (t3(['auth', 'session', 'revoke', ours[0]?.sessionId ?? '']) === null) {
      sessionProblem = `could not revoke the minting session labeled ${tag}; revoke it with t3 auth session revoke`
      return
    }
    session = 'revoked'
  }

  return {
    /** A pairing token this run made, to revoke at the end unless T3 consumed it. */
    made: (id: string) => void pairings.add(id),
    /** T3 took the pairing token, so it is gone: no revoke. */
    consumed: (id: string) => void pairings.delete(id),
    /** The exchange answered with a token, so a session with the tag must exist. */
    sessionExpected: () => { session = 'expected' },
    revokeSession,
    /** Everything left; the problems, in fixed words, for the caller to report. */
    finish() {
      revokeSession()
      for (const id of pairings) {
        if (t3(['auth', 'pairing', 'revoke', id]) === null) problems.push('could not revoke a pairing token this run made; check t3 auth pairing list')
      }
      return sessionProblem === null ? problems : [sessionProblem, ...problems]
    },
  }
}

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Step 2: a one-use approval code for `level`, minted under the per-run `tag`. The minting session is
 * revoked before this returns, whatever happened; the code's ID is in `cleanup` until T3 consumes it.
 * The hub proof scripts (`scripts/hub-run.ts`) mint their run token this way too.
 */
export async function mintCode({ level, origin, cleanup, tag }: { level: string; origin: string; cleanup: ReturnType<typeof createCleanup>; tag: string }) {
  const created = t3(['auth', 'pairing', 'create', ...scopesFor(level).flatMap((scope) => ['--scope', scope]), '--ttl', '5m', '--label', tag, '--json'])
  const bootstrap = z.object({ id: z.string().min(1), credential: z.string().min(1) }).safeParse(created === null ? null : safeJson(created))
  if (!bootstrap.success) throw new T3ConnectFailure('t3 auth pairing create gave no credential')
  cleanup.made(bootstrap.data.id)

  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: bootstrap.data.credential,
    subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    client_label: tag,
  })
  const exchanged = await call('POST', `${origin}/oauth/token`, { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, form.toString(),
    'T3 did not answer the token exchange')
  if (exchanged.status === 200) {
    // T3 took the bootstrap credential and made a session with the tag.
    cleanup.consumed(bootstrap.data.id)
    cleanup.sessionExpected()
  }
  const access = z.object({ access_token: z.string().min(1) }).safeParse(exchanged.json)
  if (exchanged.status !== 200 || !access.success) throw new T3ConnectFailure('T3 refused the token exchange')

  let minted
  try {
    minted = await call('POST', `${origin}/api/auth/pairing-token`, {
      authorization: `Bearer ${access.data.access_token}`, 'content-type': 'application/json', accept: 'application/json',
    }, JSON.stringify({ access: level, label: 'devchat' }),
    'T3 did not answer the request for a code; if it made one, nothing can name it to revoke, and it expires unused in 5 minutes')
  } finally {
    // The access token is spent: its session goes now, whatever the mint answered.
    cleanup.revokeSession()
  }
  // T3's AuthPairingCredentialResult: the ID names the code, so a handoff that fails can revoke it.
  const code = z.object({ id: z.string().min(1), credential: z.string().min(1) }).safeParse(minted.json)
  if (minted.status !== 200 && minted.status !== 201) throw new T3ConnectFailure('T3 refused to make an approval code')
  if (!code.success) throw new T3ConnectFailure('T3 made no approval code devchat can read')
  cleanup.made(code.data.id)
  return code.data
}

/** Steps 2 and 3: mint the code and hand it to the app. Answers the token's expiry. */
async function mintAndHandOff({ level, origin, appPort, authority, login, cleanup, tag }: {
  level: string; origin: string; appPort: number; authority: string; login: string; cleanup: ReturnType<typeof createCleanup>; tag: string
}) {
  const code = await mintCode({ level, origin, cleanup, tag })
  // As `tailscale serve` forwards the browser's request, and as the page's own fetch is: the
  // checks of the UI route's `guardWrite`, after its Host and login checks.
  const handed = await call('POST', `http://127.0.0.1:${appPort}/api/ui/t3/connect`, {
    host: authority, 'tailscale-user-login': login, 'sec-fetch-site': 'same-origin', origin: `https://${authority}`, 'content-type': 'application/json',
  }, JSON.stringify({ code: code.credential }), 'the devchat app did not answer the connect request')
  const connected = z.object({ state: z.literal('connected'), expiresAt: z.iso.datetime() }).safeParse(handed.json)
  // The app's exchange took the code: T3 consumed it.
  if (handed.status === 200) cleanup.consumed(code.id)
  if (handed.status === 400) throw new T3ConnectFailure('devchat refused the approval code: check that the level matches, then run t3-connect again')
  if (handed.status !== 200 || !connected.success) throw new T3ConnectFailure('devchat could not complete the approval with T3; run t3-connect again')
  return connected.data.expiresAt
}

/** The whole command; resolves to the line to print, or rejects with a `T3ConnectFailure`. */
export async function t3Connect(options: T3ConnectOptions) {
  const { level, origin } = await target(options)
  // Checked before anything is minted, so a missing t3 or a stopped T3 leaves nothing behind.
  if (t3(['--version']) === null) throw new T3ConnectFailure('t3 --version failed: check the T3 Code install')
  await checkT3(origin)
  const { host, login } = tailnet(options.login)
  const authority = options.httpsPort === 443 ? host : `${host}:${options.httpsPort}`
  // The route's Host and login checks, on a read: a wrong name or login costs no code.
  const route = await call('GET', `http://127.0.0.1:${options.appPort}/api/ui/t3`, { host: authority, 'tailscale-user-login': login, 'sec-fetch-site': 'same-origin' }, '',
    `the devchat app does not answer on 127.0.0.1:${options.appPort}`)
  if (route.status === 403) throw new T3ConnectFailure(`devchat refused ${authority} as ${login}: pass --https-port or --login as installed`)
  const routeAccess = z.object({ access: z.string() }).safeParse(route.json)
  if (route.status !== 200 || !routeAccess.success || routeAccess.data.access !== level) throw new T3ConnectFailure('devchat\'s UI route does not offer a T3 connection at that level')

  const tag = `devchat-t3-connect-${randomBytes(8).toString('hex')}`
  const cleanup = createCleanup(tag)
  let expiresAt: string | undefined
  let failure: unknown
  try {
    expiresAt = await mintAndHandOff({ level, origin, appPort: options.appPort, authority, login, cleanup, tag })
  } catch (error) {
    failure = error
  }
  const problems = cleanup.finish()
  if (failure !== undefined) {
    if (!(failure instanceof T3ConnectFailure)) throw new T3ConnectFailure('t3-connect failed')
    throw new T3ConnectFailure([failure.message, ...problems].join('\n'))
  }
  if (problems.length > 0) throw new T3ConnectFailure(['Connected to T3, but the cleanup did not finish:', ...problems].join('\n'))
  return `Connected to T3 (${level}), token expires ${expiresAt?.slice(0, 10)}`
}
