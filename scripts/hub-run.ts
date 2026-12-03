// Shared by `pnpm demo:hub` (scripts/hub-demo.ts) and `pnpm proof:hub` (scripts/hub-proof.ts), hub plan
// §5: the run's own T3 token, the host's machines, the app's UI reads through `tailscale serve`, and a
// short T3 thread that runs one command and answers its output. Run on the host as the user who runs
// T3 Code, after `devchat-host install` and `devchat-host t3-connect`.
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { parseSelfName, routesSchema } from '../src/host/serve.ts'
import { hostPaths } from '../src/host/settings.ts'
import { checkT3, createCleanup, mintCode, T3ConnectFailure } from '../src/host/t3-connect.ts'
import { createT3Mcp } from '../src/server/t3-mcp.ts'
import { T3Error, type T3Port } from '../src/server/t3-port.ts'
import { labelValue } from '../src/shared/layout.ts'

/** A failure in the scripts' own fixed words: never a code, a token, or T3's text. */
export class HubFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HubFailure'
  }
}

/** What the scripts ask of T3: the app's thread tools, the host's links, and archiving a thread the run started. */
export type HubT3 = Pick<T3Port, 'launch' | 'read' | 'links' | 'projects'> & {
  archive(input: { threadId: string; environmentId?: string }): Promise<void>
}

/** A machine of the host's map as a run acts on it: `env` is undefined for the host's own, which T3 takes with no `environmentId` (as the bridge sends). */
export type HubMachine = { name: string; env: string | undefined }

/** T3's ended run statuses (P4). */
const endedRuns = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'])

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** A UI write's rid, as the page makes one: `ui-<lowercase UUID>`. */
export const uiWriteRid = () => `ui-${randomUUID()}`

/**
 * The run's T3 token: minted headlessly at `full-access` as `devchat-host t3-connect` mints its code
 * (`mintCode`), then exchanged by the app's own approval (`createT3Mcp().connect`) into `t3.json` in a
 * mode-700 directory of this run. Its session is labeled with a per-run tag (`clientName`), and
 * `close` revokes it by that tag alone (`createCleanup`), with the minting session and any unused
 * code, then wipes the directory, each step tried whatever the one before it did, and answers every
 * problem. `close` is synchronous, runs once, and also runs on SIGINT and
 * SIGTERM, which then end the process with 130 or 143. A signal while T3 is issuing the token waits
 * until the issue settles (each request is bounded), so the session T3 makes is there to revoke.
 * Nothing here prints a code or a token.
 */
export async function openRunToken({ origin, version, run, stateHome = process.env.XDG_RUNTIME_DIR ?? join(homedir(), '.cache') }: {
  /** T3's loopback origin, `http://127.0.0.1:<port>`. */
  origin: string
  version: string
  /** `demo` or `proof`: names the tags and the directory. */
  run: string
  /** Where the run's directory goes. */
  stateHome?: string
}) {
  await checkT3(origin)
  const id = randomBytes(8).toString('hex')
  const mintTag = `devchat-hub-${run}-mint-${id}`
  const tokenTag = `devchat-hub-${run}-${id}`
  mkdirSync(stateHome, { recursive: true })
  const dir = mkdtempSync(join(stateHome, `devchat-hub-${run}-`))
  chmodSync(dir, 0o700)
  const minting = createCleanup(mintTag)
  const token = createCleanup(tokenTag)
  let closed: string[] | null = null
  /**
   * While T3 is issuing the token, a signal is only noted here; it stops the run once the issue settles.
   * Held in an object: TS would narrow a `let` the handler assigns to its first value.
   */
  const issue: { issuing: boolean; signal: NodeJS.Signals | null } = { issuing: true, signal: null }
  const stop = (signal: NodeJS.Signals): never => {
    const problems = close()
    for (const problem of problems) console.error(`devchat hub: ${problem}`)
    console.error(`devchat hub: stopped by ${signal}; ${problems.length === 0 ? 'the run token is revoked' : 'the run token\'s cleanup did not finish'}`)
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  const onSignal = (signal: NodeJS.Signals) => {
    if (issue.issuing) issue.signal ??= signal
    else stop(signal)
  }
  /** One cleanup step: a throw, such as `t3` gone from PATH, is its problem and never skips the steps after it. */
  const attempt = (step: () => readonly string[], problem: (why: string) => string) => {
    try {
      return [...step()]
    } catch (error) {
      // The one failure the cleanup's `t3` calls throw, rather than answer, is a missing `t3`.
      return [problem(error instanceof T3ConnectFailure ? 't3 is not on PATH' : 'it failed')]
    }
  }
  function close() {
    if (closed) return closed
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    closed = [
      ...attempt(minting.finish, (why) => `could not clean up the minting session labeled ${mintTag} (${why}); check t3 auth session list and t3 auth pairing list`),
      ...attempt(token.finish, (why) => `could not revoke the run token's session labeled ${tokenTag} (${why}); revoke it with t3 auth session revoke`),
      ...attempt(() => {
        rmSync(dir, { recursive: true, force: true })
        return []
      }, () => `could not wipe ${dir}; remove it by hand`),
    ]
    return closed
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  const client = createT3Mcp({ origin, access: 'full-access', tokenFile: join(dir, 't3.json'), version, clientName: tokenTag })
  try {
    const code = await mintCode({ level: 'full-access', origin, cleanup: minting, tag: mintTag })
    await client.connect(code.credential)
    // The approval took the code, and T3 made the token's session under the tag.
    minting.consumed(code.id)
    token.sessionExpected()
  } catch (error) {
    issue.issuing = false
    if (issue.signal) stop(issue.signal)
    const problems = close()
    const said = error instanceof T3ConnectFailure ? error.message : 'T3 did not complete the run token\'s approval'
    throw new HubFailure([said, ...problems].join('\n'))
  }
  issue.issuing = false
  if (issue.signal) stop(issue.signal)
  const t3: HubT3 = { launch: client.launch, read: client.read, links: client.links, projects: client.projects, archive: client.archive }
  return { t3, dir, close }
}
export type RunToken = Awaited<ReturnType<typeof openRunToken>>

/** `--machine name=env` flags as a map; each part a label value. */
export function parseMachineFlags(flags: readonly string[]) {
  const machines: Record<string, string> = {}
  for (const flag of flags) {
    const at = flag.indexOf('=')
    const name = labelValue.safeParse(flag.slice(0, at))
    const env = labelValue.safeParse(flag.slice(at + 1))
    if (at < 1 || !name.success || !env.success) throw new HubFailure(`--machine takes <name>=<T3 environment ID>, not ${JSON.stringify(flag)}`)
    machines[name.data] = env.data
  }
  return machines
}

/**
 * The host's machine map (name → T3 environment ID): `--machine` flags when given, else
 * `/etc/devchat/app.json`, which `devchat-host install` writes `root:devchat 640`, so a user outside
 * the `devchat` group cannot read it and passes the flags, as install took them.
 */
export function readMachineMap({ flags, file = hostPaths.configFile }: { flags: readonly string[]; file?: string }) {
  if (flags.length > 0) return { machines: parseMachineFlags(flags), source: '--machine flags' }
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    const why = code === 'EACCES' ? 'is not readable by this user (devchat-host install writes it root:devchat 640)' : 'cannot be read'
    throw new HubFailure(`${file} ${why}: pass --machine <name>=<T3 environment ID> for each machine of the host's map`)
  }
  const parsed = z.object({ machines: z.record(labelValue, labelValue) }).loose().safeParse(safeJson(text))
  if (!parsed.success) throw new HubFailure(`${file} names no machine map: pass --machine <name>=<T3 environment ID>`)
  return { machines: parsed.data.machines, source: file }
}

/**
 * The machines a run acts on, in name order: the host's own (whose environment is T3's own,
 * `hostEnv`) with no `env`. `only` (`--machines a,b`) limits them; a name the map lacks is refused.
 */
export function hubMachines({ map, hostEnv, only }: { map: Record<string, string>; hostEnv: string; only?: readonly string[] | undefined }) {
  const unknown = (only ?? []).filter((name) => !Object.hasOwn(map, name))
  if (unknown.length > 0) throw new HubFailure(`--machines names ${unknown.join(', ')}, not in the host's map (${Object.keys(map).join(', ')})`)
  return Object.entries(map)
    .filter(([name]) => only === undefined || only.includes(name))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, env]): HubMachine => ({ name, env: env === hostEnv ? undefined : env }))
}

/**
 * The devchat origin through `tailscale serve`: `--url` when given, else `https://<this node's
 * MagicDNS name>:<https port>`, the port from `/etc/devchat/routes.json` (root 644).
 */
export function serveUrl({ url, routesFile = hostPaths.routesFile }: { url?: string | undefined; routesFile?: string }) {
  if (url !== undefined) return new URL(url).origin
  let routes
  try {
    routes = routesSchema.parse(JSON.parse(readFileSync(routesFile, 'utf8')))
  } catch {
    throw new HubFailure(`${routesFile} cannot be read: run devchat-host install first, or pass --url https://<host>:<port>`)
  }
  const status = spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 30_000 })
  if (status.status !== 0) throw new HubFailure('tailscale status --json failed: the scripts need this node\'s tailnet name, or --url')
  const self = parseSelfName(status.stdout)
  return `https://${self}${routes.httpsPort === 443 ? '' : `:${routes.httpsPort}`}`
}

/**
 * The app's UI route through `tailscale serve`, which signs a request from this host in as the
 * tailnet user: reads as the page makes them, and writes as a same-origin JSON POST from the page's
 * origin (the route's `guardWrite`). Answers never carry a token.
 */
export function createServe(base: string) {
  const origin = new URL(base)
  async function request(path: string, init: { method: 'GET' | 'POST'; body?: string }) {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (init.method === 'POST') Object.assign(headers, { 'content-type': 'application/json', origin: `https://${origin.host}`, 'sec-fetch-site': 'same-origin' })
    let response: Response
    try {
      response = await fetch(new URL(path, origin), { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(20_000) })
    } catch {
      throw new HubFailure(`${init.method} ${path.split('?')[0]} through ${origin.host} did not answer`)
    }
    const json: unknown = safeJson(await response.text())
    return { status: response.status, json }
  }
  return {
    url: origin.origin,
    /** A read; its JSON when it answers 200, else a `HubFailure` with its status. */
    async read(path: string) {
      const { status, json } = await request(path, { method: 'GET' })
      if (status !== 200) throw new HubFailure(`GET ${path.split('?')[0]} answered HTTP ${status}`)
      return json
    },
    /** A read's status and JSON, whatever it answered. */
    get: (path: string) => request(path, { method: 'GET' }),
    /** A UI write (`POST /api/ui/posts`), as the user: its status and JSON. */
    write: (body: object) => request('/api/ui/posts', { method: 'POST', body: JSON.stringify(body) }),
  }
}
export type Serve = ReturnType<typeof createServe>

/** A board post as the UI reads return it: the fields the scripts read. */
export const postView = z.object({
  id: z.string(),
  channel: z.string(),
  text: z.string(),
  re: z.string().nullable().optional(),
  createdAt: z.string(),
  labels: z.record(z.string(), z.string()),
}).loose()
export type PostView = z.infer<typeof postView>
const threadList = z.object({ threads: z.array(z.object({ message: postView }).loose()) }).loose()
const wholeThread = z.object({ root: postView, replies: z.array(postView) }).loose()

/** A channel's open roots (`/api/ui/threads`), newest first, as the Todos and Work tabs read them. */
export async function openRoots(serve: Serve, channel: 'todos' | 'work') {
  return threadList.parse(await serve.read(`/api/ui/threads?channel=${channel}`)).threads.map(({ message }) => message)
}

/** The open questions of Needs you (`/api/ui/needs-you`). */
export async function openQuestions(serve: Serve) {
  return z.object({ open: z.array(z.object({ message: postView }).loose()) }).loose()
    .parse(await serve.read('/api/ui/needs-you')).open.map(({ message }) => message)
}

/** One thread by its root's rid (`/api/ui/thread`): the root and every reply. */
export async function readThread(serve: Serve, rid: string) {
  return wholeThread.parse(await serve.read(`/api/ui/thread?rid=${encodeURIComponent(rid)}`))
}

/** Roots whose text or replies match `q` in every view channel (`/api/ui/search`), open and resolved alike. */
export async function search(serve: Serve, q: string) {
  return threadList.parse(await serve.read(`/api/ui/search?q=${encodeURIComponent(q)}`)).threads.map(({ message }) => message)
}

const sendWorkProjects = z.object({ projects: z.array(z.object({ projectId: z.string(), title: z.string(), repo: z.string() })) })
const refusal = z.object({ error: z.string() }).loose()

/**
 * The projects Send work offers on a machine (`/api/ui/send-work/projects`): the app's own check, so
 * each is a GitHub repo on the host's allowlist, as Send work offers. Or why none.
 */
export async function eligibleProjects(serve: Serve, machine: string) {
  const { status, json } = await serve.get(`/api/ui/send-work/projects?machine=${encodeURIComponent(machine)}`)
  if (status !== 200) return { reason: `Send work offers no project there: ${refusal.safeParse(json).data?.error ?? `HTTP ${status}`}` }
  const { projects } = sendWorkProjects.parse(json)
  return projects.length === 0 ? { reason: 'no T3 project with a repo devchat can show (P10)' } : { projects }
}

/** Marks a root done through the UI route, as the user: the write's HTTP status. */
export async function markDone(serve: Serve, root: string) {
  return (await serve.write({ kind: 'done', rid: uiWriteRid(), root })).status
}

/**
 * Polls `missing` until it answers an empty list or `timeoutMs` passes: the last list it answered,
 * empty once nothing is missing.
 */
export async function waitFor({ missing, timeoutMs, pollMs = 3000 }: { missing: () => Promise<string[]>; timeoutMs: number; pollMs?: number }) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const left = await missing()
    if (left.length === 0 || Date.now() >= until) return left
    await sleep(Math.min(pollMs, Math.max(0, until - Date.now())))
  }
}

/**
 * Starts a thread on `machine` with `prompt` and waits for the run the prompt started to end: the
 * thread's ID at once (through `onLaunched`, so the caller can archive it even if the wait fails),
 * then that run's last answer, or null with why when the run did not end in time or ended without one.
 */
export async function runInThread({ t3, machine, projectId, title, model, prompt, runtimeMode, timeoutMs, pollMs = 3000, onLaunched }: {
  t3: HubT3; machine: HubMachine; projectId: string; title: string; model: string; prompt: string; timeoutMs: number; pollMs?: number
  /** `full-access`: the thread's tools run outside the harness sandbox. */
  runtimeMode?: 'full-access'
  onLaunched?: (threadId: string) => void
}) {
  const on = machine.env === undefined ? {} : { environmentId: machine.env }
  const { threadId, runId } = await t3.launch({ title, projectId, model, message: prompt, clientRequestId: randomUUID(), ...on, ...(runtimeMode ? { runtimeMode } : {}) })
  onLaunched?.(threadId)
  /** Held in an object: TS would narrow a `let` the closure assigns to its first value. */
  const result: { outcome: { answer: string } | { why: string } } = { outcome: { why: `the thread's run did not end within ${Math.round(timeoutMs / 1000)} s` } }
  await waitFor({
    timeoutMs, pollMs, missing: async () => {
      const { messages, runs = [] } = await t3.read({ threadId, limit: 50, runLimit: 10, ...on })
      const run = runId === undefined ? undefined : runs.find((one) => one.runId === runId)
      const ended = run ? endedRuns.has(run.status) : runs.length > 0 && runs.every(({ status }) => endedRuns.has(status))
      if (!ended) return ['run']
      const answer = messages.filter((message) => message.role === 'assistant' && (runId === undefined || message.runId === runId)).at(-1)
      result.outcome = answer ? { answer: answer.text } : { why: `the thread's run ended (${run?.status ?? 'ended'}) with no answer` }
      return []
    },
  })
  return { threadId, ...result.outcome }
}

/** Archives each thread a run started, on its machine: the problems, in fixed words. */
export async function archiveThreads(t3: HubT3, threads: readonly { threadId: string; machine: HubMachine }[]) {
  const problems: string[] = []
  const archived: string[] = []
  for (const { threadId, machine } of threads) {
    try {
      await t3.archive({ threadId, ...(machine.env === undefined ? {} : { environmentId: machine.env }) })
      archived.push(threadId)
    } catch (error) {
      problems.push(`could not archive ${threadId} on ${machine.name}: ${error instanceof T3Error ? error.message : 'T3 failed'}`)
    }
  }
  return { archived, problems }
}

/** The step log: each line to stdout (unless `quiet`, for tests) and, with `file`, to that file too. */
export function createLog({ file, quiet = false }: { file?: string; quiet?: boolean } = {}) {
  const lines: string[] = []
  return {
    lines,
    step(text: string) {
      const line = `${new Date().toISOString().slice(11, 19)} ${text}`
      lines.push(line)
      if (!quiet) console.log(line)
      if (file !== undefined) appendFileSync(file, `${line}\n`)
    },
  }
}
export type Log = ReturnType<typeof createLog>

/**
 * What the run token's `close` answered, in the step log; exit 1 when its cleanup did not finish. The
 * exit code is set first, and a line the step log cannot take goes to stderr, so neither hides a problem.
 */
export function reportClose(problems: readonly string[], log: Log) {
  if (problems.length > 0) process.exitCode = 1
  const lines = problems.length === 0 ? ['run token: revoked, and its directory wiped'] : ['run token: the cleanup did not finish:', ...problems.map((problem) => `  - ${problem}`)]
  for (const line of lines) {
    try {
      log.step(line)
    } catch {
      console.error(`devchat hub: ${line}`)
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
