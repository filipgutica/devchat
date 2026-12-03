import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isGithubOwner } from '../shared/github.ts'
import { labelValue } from '../shared/layout.ts'

/** Fixed host layout: §5 and §8 of the spec. Nothing here comes from the user's home. */
export const hostPaths = {
  account: 'devchat',
  stateDir: '/var/lib/devchat',
  configHome: '/var/lib/devchat/config',
  boardDir: '/var/lib/devchat/board',
  exportDir: '/var/lib/devchat/exports',
  /** Install's private staging directory: root-owned, never under a temp directory. */
  stageDir: '/opt/devchat/.staging',
  optDir: '/opt/devchat',
  node: '/opt/devchat/bin/node',
  appDir: '/opt/devchat/app',
  configDir: '/etc/devchat',
  configFile: '/etc/devchat/app.json',
  /** The routes tailscale serves for devchat (root 644, readable so install can check them first). */
  routesFile: '/etc/devchat/routes.json',
  unitDir: '/etc/systemd/system',
} as const

const appModules = `${hostPaths.appDir}/node_modules`
export const boardCli = `${appModules}/@vercel/board/dist/cli.mjs`
export const hostCli = `${appModules}/@filipgutica/devchat/dist/host/cli.js`
export const appMain = `${appModules}/@filipgutica/devchat/dist/server/main.js`

export const unitNames = {
  board: 'devchat-board.service',
  app: 'devchat-app.service',
  exportService: 'devchat-export.service',
  exportTimer: 'devchat-export.timer',
} as const

const port = z.number().int().min(1).max(65_535)

/**
 * GitHub owners whose repos may appear on the board (§5). An intent's `repo` must be
 * `<owner>/<repo>` with its owner here, ignoring case. Empty refuses every repo.
 */
const allowlist = z.array(z.string().regex(/^[A-Za-z0-9-]{1,39}$/, 'a GitHub owner such as octocat'))
/**
 * The owners install takes: only names GitHub gives, so no `a--b` that every repo check would then
 * refuse. `app.json` keeps the looser rule above, so an earlier install's list still loads.
 */
const installAllowlist = z.array(z.string().refine(isGithubOwner, 'a GitHub owner such as octocat: letters, digits, and single inner hyphens'))
/** Machine name to T3 environment ID: the app sets a work item's `env` label from it (§2). */
const machines = z.record(labelValue, labelValue)

/** The levels a T3 approval code grants (P4); the app requests the one set here. */
export const t3Access = z.enum(['read-only', 'approval-required', 'auto-accept-edits', 'auto', 'full-access'])
/** T3 Code's server on this host: plain HTTP on 127.0.0.1 and a port, and no other origin. */
export const t3Origin = z.string()
  .regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/, 'T3 on this host: http://127.0.0.1:<port>')
  // Zod runs this check even after the pattern failed, so it reads the port without parsing a URL.
  .refine((origin) => Number(origin.slice(origin.lastIndexOf(':') + 1)) <= 65_535, 'a port from 1 to 65535')
const summaryTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'HH:MM, 24-hour')

/** Push notifications (§14): off unless enabled. */
const push = z.object({ enabled: z.boolean() }).strict()
/**
 * The MCP server at `/mcp` (hub plan §1.2): on unless turned off, and served only with a machine
 * map. Off, clients post to Board's `inbox` again, each `machine` a claim (hub plan §9 P9).
 */
const mcp = z.object({ enabled: z.boolean() }).strict()
/** The app's T3 connection (§13): where T3 listens and the access level it asks for. */
const t3 = z.object({ origin: t3Origin, access: t3Access }).strict()
/**
 * The coordinator's model as T3's `modelSelection` takes it (P4 Q4): the provider instance, a slash,
 * and the model, such as `claudeAgent/claude-opus-5-5`. T3 refuses a model with no instance.
 */
const instanceModel = labelValue.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*\/\S+$/, '<provider instance>/<model>, such as claudeAgent/claude-opus-5-5')
/** The daily coordinator thread (§13): its T3 project, its model, and when the morning summary fires. */
const coordinator = z.object({ projectId: labelValue, model: instanceModel, summaryTime }).strict()
export const defaultSummaryTime = '08:00'
/**
 * The models Send work offers, in this order (hub plan §3.4, §8), when the host's settings name none:
 * Claude Opus 5.5 first, then Codex Sol 6.2. Each is `<provider instance>/<model>`, as T3 takes it.
 */
export const defaultLaunchModels = ['claudeAgent/claude-opus-5-5', 'codex/gpt-6.2-sol'] as const

/**
 * The settings install and verify take. Without an allowlist or machine map, install keeps the
 * ones `/etc/devchat/app.json` holds (`mergeSettings`).
 */
export const installSettingsSchema = z.object({
  // Board lowercases a tailnet login and keeps it as an ID only in this shape (Board 0.56.1's LOGIN
  // rule). Checking it here refuses a login before install writes anything; it is also shell-safe.
  login: z.string().trim().toLowerCase()
    .regex(/^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9.-]{0,127}$/, 'a tailnet login such as user@example.com'),
  host: z.string().regex(/^[a-z0-9.-]+$/i, 'a DNS name such as <host>.<tailnet>.ts.net'),
  httpsPort: port,
  boardPort: port,
  appPort: port,
  allowlist: installAllowlist.optional(),
  machines: machines.optional(),
  // A field each flag sets; install merges it into the installed block (`mergeSettings`).
  push: push.optional(),
  mcp: mcp.optional(),
  t3: z.object({ origin: t3Origin.or(z.literal('')).optional(), access: t3Access.optional() }).strict().optional(),
  coordinator: coordinator.partial().strict().optional(),
  // `--launch-model`, repeatable: an empty list clears the installed models, so the defaults apply.
  launchModels: z.array(instanceModel).optional(),
}).strict()

export type InstallSettings = z.infer<typeof installSettingsSchema>

/** The app's settings, written to `/etc/devchat/app.json` (root:devchat 640). */
export const settingsSchema = installSettingsSchema.extend({
  allowlist: allowlist.default([]),
  machines: machines.default({}),
  push: push.optional(),
  mcp: mcp.optional(),
  t3: t3.optional(),
  coordinator: coordinator.optional(),
  /** The models Send work offers, in order; without it, `defaultLaunchModels`. */
  launchModels: z.array(instanceModel).min(1).optional(),
}).strict()

export type Settings = z.infer<typeof settingsSchema>

/** Whether the app serves `/mcp`: the setting is not off, and the machine map names a machine whois can verify. */
export const servesMcp = (settings: Pick<Settings, 'mcp' | 'machines'>) => settings.mcp?.enabled !== false && Object.keys(settings.machines).length > 0

/**
 * The key of the machine map that names `name`, ignoring case, as whois names a node and a client
 * names its host either way; undefined when none does.
 */
export function machineKey(machines: Readonly<Record<string, string>>, name: string) {
  const wanted = name.toLowerCase()
  return Object.keys(machines).find((key) => key.toLowerCase() === wanted)
}

/** The models Send work offers: the host's `launchModels`, or the defaults. */
export const launchModelsOf = ({ launchModels }: Pick<Settings, 'launchModels'>): readonly string[] => launchModels ?? defaultLaunchModels

/**
 * The allowlist, machine map, and launch models from install's flags: an absent flag gives none, so
 * install keeps the installed value, and an empty one clears it.
 */
export function listFlags({ allowlist, machine, 'launch-model': launchModel }: { allowlist?: string | undefined; machine?: string[] | undefined; 'launch-model'?: string[] | undefined }) {
  const entries = machine?.filter(Boolean).map((entry) => {
    const split = entry.indexOf('=')
    if (split < 1) throw new Error(`--machine ${entry}: use <name>=<T3 environment ID>`)
    return [entry.slice(0, split), entry.slice(split + 1)] as const
  })
  return {
    ...(allowlist === undefined ? {} : { allowlist: allowlist.split(',').map((owner) => owner.trim()).filter(Boolean) }),
    ...(entries === undefined ? {} : { machines: Object.fromEntries(entries) }),
    ...(launchModel === undefined ? {} : { launchModels: launchModel.filter(Boolean) }),
  }
}

/**
 * The `push`, `mcp`, `t3`, and `coordinator` blocks from install's flags, each with only the fields
 * its flags set. `--t3-origin ''` clears the T3 connection.
 */
export function blockFlags(values: {
  push?: string | undefined; mcp?: string | undefined; 't3-origin'?: string | undefined; 't3-access'?: string | undefined
  'coordinator-project'?: string | undefined; 'coordinator-model'?: string | undefined; 'summary-time'?: string | undefined
}) {
  const defined = <T extends object>(block: T) => {
    const fields = Object.fromEntries(Object.entries(block).filter(([, value]) => value !== undefined))
    return Object.keys(fields).length === 0 ? undefined : fields
  }
  for (const flag of ['push', 'mcp'] as const) {
    if (values[flag] !== undefined && values[flag] !== 'on' && values[flag] !== 'off') throw new Error(`--${flag} ${values[flag]}: use on or off`)
  }
  const t3 = defined({ origin: values['t3-origin'], access: values['t3-access'] })
  const coordinator = defined({ projectId: values['coordinator-project'], model: values['coordinator-model'], summaryTime: values['summary-time'] })
  return {
    ...(values.push === undefined ? {} : { push: { enabled: values.push === 'on' } }),
    ...(values.mcp === undefined ? {} : { mcp: { enabled: values.mcp === 'on' } }),
    ...(t3 ? { t3 } : {}),
    ...(coordinator ? { coordinator } : {}),
  }
}

/**
 * The settings install writes: `update`, with the installed allowlist, machine map, and blocks
 * where it has none. A block's flags change only their own fields, so a rerun without them keeps it.
 */
export function mergeSettings(update: InstallSettings, current: Settings | null): Settings {
  const t3 = update.t3?.origin === '' ? undefined : update.t3 || current?.t3 ? { ...current?.t3, ...update.t3 } : undefined
  if (t3 && (t3.origin === undefined || t3.access === undefined)) throw new Error('set the T3 connection with both --t3-origin and --t3-access')
  const coordinator = update.coordinator || current?.coordinator
    ? { summaryTime: defaultSummaryTime, ...current?.coordinator, ...update.coordinator }
    : undefined
  if (coordinator && (coordinator.projectId === undefined || coordinator.model === undefined)) {
    throw new Error('set the coordinator with both --coordinator-project and --coordinator-model')
  }
  const { push: _push, mcp: _mcp, t3: _t3, coordinator: _coordinator, launchModels: _launchModels, ...rest } = update
  const push = update.push ?? current?.push
  const mcp = update.mcp ?? current?.mcp
  // An empty `--launch-model` leaves none, so Send work offers the defaults.
  const launchModels = update.launchModels ?? current?.launchModels
  return settingsSchema.parse({
    ...rest,
    allowlist: update.allowlist ?? current?.allowlist,
    machines: update.machines ?? current?.machines,
    ...(launchModels && launchModels.length > 0 ? { launchModels } : {}),
    ...(push ? { push } : {}),
    ...(mcp ? { mcp } : {}),
    ...(t3 ? { t3 } : {}),
    ...(coordinator ? { coordinator } : {}),
  })
}

/**
 * The allowlist, machine map, blocks, and launch models install writes, for its plan (`absent:
 * 'kept'`, what a missing flag means) and its run (`'none'`, the merged settings).
 */
export function describeLists(
  { allowlist, machines, push, mcp, t3, coordinator, launchModels }: Pick<InstallSettings, 'allowlist' | 'machines' | 'push' | 'mcp' | 't3' | 'coordinator' | 'launchModels'>,
  absent: 'kept' | 'none' = 'kept',
) {
  const kept = 'kept from the installed app.json, empty on a first install'
  const list = allowlist === undefined ? kept : allowlist.join(', ') || 'empty, so every repo is refused'
  const map = machines === undefined ? kept
    : Object.entries(machines).map(([name, env]) => `${name}=${env}`).join(', ') || 'empty'
  const fields = (block: object | undefined) => (block === undefined ? absent
    : Object.entries(block).map(([key, value]) => `${key}=${String(value) || 'cleared'}`).join(', '))
  const pushed = push === undefined ? (absent === 'kept' ? 'kept' : 'off') : push.enabled ? 'on' : 'off'
  const served = mcp === undefined ? (absent === 'kept' ? 'kept' : 'on') : mcp.enabled ? 'on' : 'off'
  const defaults = `the defaults, ${defaultLaunchModels.join(', ')}`
  const models = launchModels === undefined ? (absent === 'kept' ? 'kept' : defaults) : launchModels.join(', ') || defaults
  return `allowlist: ${list}; machines: ${map}; push: ${pushed}; mcp: ${served}; t3: ${fields(t3)}; coordinator: ${fields(coordinator)}; launch models: ${models}`
}

export const defaultPorts = { httpsPort: 8443, boardPort: 4100, appPort: 4101 } as const

export const boardUrl = ({ boardPort }: Pick<Settings, 'boardPort'>) => `http://127.0.0.1:${boardPort}/api/board`

/** The tailnet origin `tailscale serve` exposes, and the Host header it forwards. */
export const tailnetHost = ({ host, httpsPort }: Pick<Settings, 'host' | 'httpsPort'>) => `${host}:${httpsPort}`

/** Where `vb serve` writes the owner token for `url` under `configHome` (Board 0.56.1, Phase 0). */
export function ownerTokenFile(configHome: string, url: string) {
  const hash = createHash('sha256').update(url.replace(/\/+$/, '')).digest('hex').slice(0, 32)
  return join(configHome, 'board', 'local', `${hash}.json`)
}

/**
 * Why `path` is not root's alone: each directory on it, and the file itself, must be root-owned,
 * not a symlink, and not group- or world-writable. Empty when only root can change it.
 */
export async function rootFileProblems(path: string) {
  const parts = path.split('/').filter(Boolean)
  const problems: string[] = []
  for (let depth = 0; depth <= parts.length; depth += 1) {
    const current = `/${parts.slice(0, depth).join('/')}`
    const isFile = depth === parts.length
    const stat = await lstat(current)
    if (isFile ? !stat.isFile() : !stat.isDirectory()) problems.push(`${current} is not a ${isFile ? 'regular file' : 'directory'}`)
    if (stat.uid !== 0) problems.push(`${current} is not root-owned`)
    if ((stat.mode & 0o022) !== 0) problems.push(`${current} is group- or world-writable`)
  }
  return problems
}

export async function readSettings(file: string = hostPaths.configFile) {
  return settingsSchema.parse(JSON.parse(await readFile(file, 'utf8')))
}
