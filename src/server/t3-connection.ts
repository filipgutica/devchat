import { join } from 'node:path'
import type { Settings } from '../host/settings.ts'
import { createBridge } from './bridge.ts'
import { createCoordinator } from './coordinator.ts'
import { createT3Mcp } from './t3-mcp.ts'

type T3ConnectionOptions = {
  settings: Pick<Settings, 'allowlist' | 'machines' | 't3' | 'coordinator'>
  /** The app's state directory: `t3.json`, `bridge-state.json`, and `coordinator-state.json` go there. */
  stateDir: string
  version: string
  /** Tests only: what the T3 client sends each request with. */
  post?: Parameters<typeof createT3Mcp>[0]['post']
}

/**
 * The app's T3 side (§13): the MCP client, the daily coordinator thread, and the bridge, built only
 * when the host's settings hold both `t3` and `coordinator`. Otherwise null: the app makes no T3 call,
 * starts no coordinator thread, and sends no summary, and `/devchat.json` says T3 is `off`. Building it
 * calls nothing; the ingest loop's first run does.
 */
export function createT3Connection({ settings: { allowlist, machines, t3, coordinator }, stateDir, version, post }: T3ConnectionOptions) {
  if (!t3 || !coordinator) return null
  const client = createT3Mcp({ origin: t3.origin, access: t3.access, tokenFile: join(stateDir, 't3.json'), version, ...(post ? { post } : {}) })
  const daily = createCoordinator({ t3: client, stateFile: join(stateDir, 'coordinator-state.json'), settings: { allowlist, machines, coordinator } })
  const bridge = createBridge({
    t3: client,
    stateFile: join(stateDir, 'bridge-state.json'),
    coordinatorThread: daily.thread,
    summary: { time: coordinator.summaryTime, state: daily.summaryState },
  })
  return { client, bridge }
}
