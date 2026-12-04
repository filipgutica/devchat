import type { Board } from '@vercel/board'
import { join } from 'node:path'
import type { Settings } from '../host/settings.ts'
import { createBridge } from './bridge.ts'
import { createCoordinator } from './coordinator.ts'
import { createOriginFill } from './origins.ts'
import { createSendWork } from './send-work.ts'
import { createT3Mcp } from './t3-mcp.ts'
import type { StateWriter } from './writer.ts'

type T3ConnectionOptions = {
  settings: Pick<Settings, 'allowlist' | 'machines' | 't3' | 'coordinator' | 'launchModels'>
  /** The app's state directory: `t3.json`, `bridge-state.json`, and `coordinator-state.json` go there. */
  stateDir: string
  version: string
  /** Tests only: what the T3 client sends each request with. */
  post?: Parameters<typeof createT3Mcp>[0]['post']
  /** Tests only: the board the bridge reads and writes, in place of the host's. */
  openBoard?: () => Board
  /** The state writer's `mirror`, by which the bridge writes a thread's answer to the board (hub plan §3.3); without it, nothing is mirrored. */
  mirror?: StateWriter['mirror']
  serialize?: StateWriter['serialize']
}

/**
 * The app's T3 side (§13), built when the host's settings hold `t3`: the MCP client, the bridge, whose
 * runs check the token's state for `/devchat.json` and the UI, and the origin fill, which gives a
 * root that names a T3 thread its title and harness from T3, and Send work's reads and check. `run` is one turn of the bridge and the fill, for the
 * ingest loop's slot after the writer's pass. Without `t3`, null: the app
 * makes no T3 call, and `/devchat.json` says T3 is `off`. Building it calls nothing; the ingest
 * loop's first run does.
 *
 * The daily coordinator thread and the morning summary run only when `coordinator` is set too (hub
 * plan §3.6: off, code kept). Without it the bridge still delivers each answer under a root that
 * names its T3 thread to that thread; a message whose root names none has no `to` and is not
 * delivered (`createBridge`, `coordinatorThread`). With `mirror`, the bridge watches each such
 * delivery under an allowlisted work root and mirrors its thread's answer.
 */
export function createT3Connection({ settings: { allowlist, machines, t3, coordinator, launchModels }, stateDir, version, post, openBoard, mirror, serialize }: T3ConnectionOptions) {
  if (!t3) return null
  const client = createT3Mcp({ origin: t3.origin, access: t3.access, tokenFile: join(stateDir, 't3.json'), version, ...(post ? { post } : {}) })
  const daily = coordinator
    ? createCoordinator({ t3: client, stateFile: join(stateDir, 'coordinator-state.json'), settings: { allowlist, machines, coordinator }, ...(openBoard ? { openBoard } : {}) })
    : null
  const bridge = createBridge({
    t3: client,
    stateFile: join(stateDir, 'bridge-state.json'),
    ...(openBoard ? { openBoard } : {}),
    ...(daily && coordinator ? { coordinatorThread: daily.thread, summary: { time: coordinator.summaryTime, state: daily.summaryState } } : {}),
    ...(mirror ? { mirror: { write: mirror, allowlist } } : {}),
    machines,
  })
  const origins = createOriginFill({ t3: client, machines, ...(serialize ? { serialize } : {}), ...(openBoard ? { openBoard } : {}) })
  // Send work (hub plan §3.4): what the UI can offer, and the check before a launch, read through the same client.
  const sendWork = createSendWork({ t3: client, settings: { allowlist, machines, ...(launchModels ? { launchModels } : {}) } })
  /** The bridge, then, while the token works, the origin fill. */
  async function run() {
    await bridge.run()
    if (bridge.status().state === 'connected') await origins.run()
  }
  /** The level and origin as the host's settings name them, for `/devchat.json`: the origin as written, not canonical. */
  return { client, bridge, sendWork, run, access: t3.access, origin: t3.origin }
}
