import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { boardUrl, hostPaths, readSettings } from '../host/settings.ts'
import { createApp } from './app.ts'
import { guardReason } from './guard.ts'
import { createIngestLoop } from './ingest-loop.ts'
import { createPush } from './push.ts'
import { createT3Connection } from './t3-connection.ts'
import { createLocalWhois } from './whois.ts'
import { createStateWriter } from './writer.ts'

// The app runs as the service account on loopback only; `tailscale serve` is its one way in.
const settings = await readSettings(process.env.DEVCHAT_CONFIG ?? hostPaths.configFile)
process.env.BOARD_URL = boardUrl(settings)
// package.json sits two levels up from both src/server and dist/server.
const { version } = z.object({ version: z.string() })
  .parse(JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')))
const writer = createStateWriter({ settings, stateFile: join(hostPaths.stateDir, 'app-state.json') })
// The T3 connection and the bridge with `t3` set; the coordinator only with `coordinator` too (§13,
// hub plan §3.6). The bridge mirrors a thread's answer through the writer (hub plan §3.3).
const t3 = createT3Connection({ settings, stateDir: hostPaths.stateDir, version, mirror: writer.mirror })
const push = await createPush({ enabled: settings.push?.enabled === true, file: join(hostPaths.stateDir, 'push.json'), ...(t3 ? { reminder: t3.client.reminder } : {}) })
const loop = createIngestLoop({ pass: () => writer.pass(), push, t3: t3 ?? undefined })
// A UI write wakes the ingest loop, so a pass runs right after it (§12).
// The built web UI sits beside dist/server, in dist/ui.
const shell = fileURLToPath(new URL('../ui/', import.meta.url))
const server = createApp({
  version, writerStats: writer.stats, shell, push, ...(t3 ? { t3: { status: t3.bridge.status, access: t3.access, origin: t3.origin } } : {}),
  ui: {
    settings, guard: guardReason, writer, onWrite: () => void loop.wake(),
    ...(t3 ? { bridge: t3.bridge, sendWork: t3.sendWork, t3: { status: t3.bridge.status, access: t3.client.access, connect: t3.client.connect } } : {}),
  },
  // The MCP server (hub plan §1.2): a client's machine verified through tailscaled's whois.
  mcp: { settings, whois: createLocalWhois(), hostname: hostname(), writer, onWrite: () => void loop.wake() },
})
// The bridge's cutover before the first write the app takes: a reply this release accepts is never
// mistaken for one an earlier release left with nowhere to go. On a start under a new board epoch it
// reads Board, and waits for it to answer; a start whose cutover matches reads only the epoch.
if (t3) await t3.bridge.cutover()
server.listen(settings.appPort, '127.0.0.1')
await once(server, 'listening')
console.log(`devchat app on http://127.0.0.1:${settings.appPort}`)

void loop.wake()
