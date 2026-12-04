import { board, BoardError, type Board } from '@vercel/board'
import { once } from 'node:events'
import { constants, readdirSync, realpathSync, type Dirent } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { extname, join, relative, sep } from 'node:path'
import { servesMcp } from '../host/settings.ts'
import { boardMarker } from '../shared/layout.ts'
import { createBoardPort } from './board-port.ts'
import { createMcpRoute, type McpRouteOptions } from './mcp-route.ts'
import type { Push } from './push.ts'
import type { T3State, T3Status } from './t3-port.ts'
import { createUiRoute, type UiRouteOptions } from './ui-route.ts'

type WriterStats = { inboxSchedulesCanceled: number }
export type AppInfo = {
  app: 'devchat'
  version: string
  board: { reachable: boolean }
  epoch?: number
  /**
   * The board contract the app accepts: 5 for items, 2 from release 2, 3 from release 3, 4 from the hub's origin
   * fields. A client queues a release 2 write only under 2 or more, a work-lane todo or a write in
   * `guide/*` only under 3, and a root's `harness`, or a todo's `thread`, only under 4.
   */
  contract: number
  /**
   * The T3 connection: its state, and while T3 is configured the level devchat's token is for
   * (`access`) and T3's loopback origin (`origin`), as the host's settings name them, for
   * `devchat-host t3-connect`. Neither is secret; no token, session ID, or expiry beyond `expiresAt`.
   */
  t3: { state: T3State; expiresAt?: string; access?: string; origin?: string }
  push: { enabled: boolean }
  /**
   * `1` when the app serves its MCP server at `/mcp` (hub plan §1.2), whose `post` a client's outbox
   * flushes through; absent on an older app, whose clients post to Board's `inbox`. A discovery
   * field: it adds no intent kind or field, so the contract stays.
   */
  mcp?: 1
} & Partial<WriterStats>

/**
 * Contract 5 adds item roots and requires MCP for new client writes using it.
 * Contract 4: release 3's, plus a root's origin, `harness` on a todo or work root and `thread` on a
 * todo. Release 3's is release 2's messages, queue, ack, and reactions, plus work-lane todos and
 * the guidance contract (`fixtures/guide.json`). `push` follows the host's `push.enabled`, and `t3`
 * the bridge's connection; each reads off without one.
 */
const release = { contract: 5 } as const satisfies Pick<AppInfo, 'contract'>

/**
 * The board client caches its owner token until it expires and never reads the file again, while
 * each board restart mints a new one. So every request opens a fresh handle, which reads the
 * current token from `vb serve`'s file.
 */
async function describe(openBoard: () => Board, version: string): Promise<Omit<AppInfo, keyof WriterStats | 't3' | 'push'>> {
  try {
    const marker = await createBoardPort(openBoard()).getPost(boardMarker.id)
    const epoch = Number(marker.labels.epoch)
    return { app: 'devchat', version, board: { reachable: true }, ...(Number.isInteger(epoch) ? { epoch } : {}), ...release }
  } catch (error) {
    if (error instanceof BoardError && error.code === 'post_not_found') {
      return { app: 'devchat', version, board: { reachable: true }, ...release }
    }
    console.error('devchat: board unreachable:', error instanceof Error ? error.message : error)
    return { app: 'devchat', version, board: { reachable: false }, ...release }
  }
}

const shellTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
}

/**
 * The page's policy: everything from this origin, and nothing inline but styles, which ui-sdk adds
 * at run time (§12). The service worker runs under it too.
 */
const shellPolicy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self'",
  "font-src 'self'", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ')

/** The build directory, resolved, and its files by URL path. */
type Shell = { root: string; files: Map<string, string> }

/**
 * The built web UI's regular files, by URL path, listed once at start, without symlinks or dot-named
 * paths. A request names a file in this map or none: no URL is joined into a path. A missing
 * directory serves no shell.
 */
function listShell(dir: string): Shell {
  let root: string
  let entries: Dirent[]
  try {
    root = realpathSync(dir)
    entries = readdirSync(root, { recursive: true, withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { root: dir, files: new Map() }
    throw error
  }
  const files = new Map<string, string>()
  for (const entry of entries) {
    // A symlink is not a regular file here, and nothing under a dot-named folder is listed.
    const name = relative(root, join(entry.parentPath, entry.name))
    if (!entry.isFile() || hasDotPart(root, join(root, name))) continue
    if (Object.hasOwn(shellTypes, extname(name))) files.set(`/${name.split(sep).join('/')}`, join(root, name))
  }
  return { root, files }
}

const hasDotPart = (root: string, file: string) => relative(root, file).split(sep).some((part) => part.startsWith('.'))

/**
 * A listed file's bytes, checked again at request time, since the build can change after the
 * listing: its path still resolves to itself inside the build, so no part of it is a symlink, it has
 * no dot-named part, and what opens is a regular file. O_NOFOLLOW refuses a symlink swapped in
 * between the check and the open. Null when any check fails.
 */
async function readShellFile(root: string, file: string) {
  if (!file.startsWith(root + sep) || hasDotPart(root, file)) return null
  if ((await realpath(file).catch(() => null)) !== file) return null
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null)
  if (handle === null) return null
  try {
    return (await handle.stat()).isFile() ? await handle.readFile() : null
  } finally {
    await handle.close()
  }
}

/** Answers a GET or HEAD for one of the shell's files: `/` is `index.html`, and `assets/` holds hashed names. */
async function serveShell({ root, files }: Shell, path: string, method: string | undefined, response: ServerResponse) {
  const urlPath = path === '/' ? '/index.html' : path
  const file = files.get(urlPath)
  if (!file) return void response.writeHead(404).end()
  if (method !== 'GET' && method !== 'HEAD') return void response.writeHead(405, { Allow: 'GET, HEAD' }).end()
  const body = await readShellFile(root, file)
  if (body === null) return void response.writeHead(404).end()
  response.writeHead(200, {
    'Content-Type': shellTypes[extname(file)],
    'Content-Length': body.length,
    'Cache-Control': urlPath.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(urlPath.endsWith('.html') || urlPath === '/sw.js' ? { 'Content-Security-Policy': shellPolicy } : {}),
  }).end(method === 'HEAD' ? undefined : body)
}

type AppOptions = {
  version: string
  openBoard?: () => Board
  /** The state writer's counts: `inboxSchedulesCanceled`, which `doctor` reports (§2). */
  writerStats?: () => WriterStats
  /**
   * The T3 connection (§13): the bridge's last status check, and the level and origin the host's
   * settings name; without it `/devchat.json` says `off`.
   */
  t3?: { status: () => T3Status; access: string; origin: string }
  /** Push (§14), which the UI route serves; without it `/devchat.json` says push is off. */
  push?: UiRouteOptions['push']
  /** Serves the UI route under `/api/ui/` (§12). */
  ui?: Omit<UiRouteOptions, 'openBoard' | 'push'>
  /** The built web UI's directory, which the app serves at `/` (§12). */
  shell?: string
  /**
   * Serves devchat's MCP server at `/mcp` (hub plan §1.2), and `/devchat.json` then says `mcp: 1`,
   * unless its settings turn it off or name no machine (`servesMcp`).
   */
  mcp?: Omit<McpRouteOptions, 'version' | 'contract' | 't3State' | 'openBoard'>
}

/**
 * The app's HTTP server: `/devchat.json`, with `ui` the UI route, and with `shell` the web UI's
 * files. It never sends a token.
 */
export function createApp({ version, openBoard = () => board(), writerStats, t3, push, ui, shell, mcp }: AppOptions) {
  const uiRoute = ui && createUiRoute({ ...ui, openBoard, ...(push ? { push } : {}) })
  const t3State = () => t3?.status().state ?? 'off'
  const mcpRoute = mcp && servesMcp(mcp.settings) && createMcpRoute({ ...mcp, openBoard, version, contract: release.contract, t3State })
  const shellFiles: Shell = shell === undefined ? { root: '', files: new Map() } : listShell(shell)
  return createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://app.invalid')
    if (uiRoute && url.pathname.startsWith('/api/ui/')) {
      // Every UI route answer, an error too, is read only as what it says it is.
      response.setHeader('X-Content-Type-Options', 'nosniff')
      return void uiRoute(request, response, url).catch((error: unknown) => {
        console.error('devchat: UI route failed:', error instanceof Error ? error.message : error)
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    }
    if (mcpRoute && url.pathname === '/mcp') {
      response.setHeader('X-Content-Type-Options', 'nosniff')
      return void mcpRoute(request, response).catch((error: unknown) => {
        console.error('devchat: MCP route failed:', error instanceof Error ? error.message : error)
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    }
    if (url.pathname !== '/devchat.json') {
      return void serveShell(shellFiles, url.pathname, request.method, response).catch((error: unknown) => {
        console.error('devchat: shell file failed:', error instanceof Error ? error.message : error)
        if (!response.headersSent) response.writeHead(500)
        response.end()
      })
    }
    if (request.method !== 'GET') return void response.writeHead(405, { Allow: 'GET' }).end()
    describe(openBoard, version).then((info) => {
      // The state and expiry, never the UI's `reason`; with T3 configured, its level and origin too.
      const { state, expiresAt } = t3?.status() ?? { state: 'off' as const }
      const connection = { state, ...(expiresAt === undefined ? {} : { expiresAt }), ...(t3 ? { access: t3.access, origin: t3.origin } : {}) }
      const body: AppInfo = { ...info, t3: connection, push: { enabled: push?.enabled ?? false }, ...(mcpRoute ? { mcp: 1 } : {}), ...writerStats?.() }
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body))
    }, (error: unknown) => {
      console.error('devchat: /devchat.json failed:', error)
      response.writeHead(500).end()
    })
  })
}

/** Record the bridge's cutover for this epoch before either write route can take a request. */
export async function listenApp({ server, port, cutover }: {
  server: Server
  port: number
  cutover?: (() => Promise<unknown>) | undefined
}) {
  await cutover?.()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
}
