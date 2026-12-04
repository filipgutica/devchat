import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const digits = /^\d+$/u
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*))?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/u

const parseVersion = (name) => {
  if (typeof name !== 'string') return null
  const match = semver.exec(name)
  if (match?.[0] !== name) return null
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some((part) => digits.test(part) && part.length > 1 && part.startsWith('0'))) return null
  return { core: match.slice(1, 4).map(BigInt), prerelease }
}

const compareVersions = (a, b) => {
  for (const [index, part] of a.core.entries()) {
    if (part !== b.core[index]) return part > b.core[index] ? 1 : -1
  }
  if (!a.prerelease.length || !b.prerelease.length) return Number(!a.prerelease.length) - Number(!b.prerelease.length)
  for (const [index, part] of a.prerelease.entries()) {
    const other = b.prerelease[index]
    if (other === undefined) return 1
    if (part === other) continue
    const numeric = digits.test(part)
    const otherNumeric = digits.test(other)
    if (numeric !== otherNumeric) return numeric ? -1 : 1
    return (numeric ? BigInt(part) > BigInt(other) : part > other) ? 1 : -1
  }
  return a.prerelease.length - b.prerelease.length
}

export const isNewerPluginVersion = (candidate, current) => {
  const candidateVersion = parseVersion(candidate)
  const currentVersion = parseVersion(current)
  return Boolean(candidateVersion && currentVersion && compareVersions(candidateVersion, currentVersion) > 0)
}

// A file a host is still writing can pass this check; that sync run then fails, and the next run recovers.
const completeFile = (path) => {
  const stats = lstatSync(path)
  if (!stats.isFile() || stats.size === 0 || realpathSync(path) !== path) return false
  accessSync(path, constants.R_OK)
  return true
}

// Every release in the devchat marketplace uses these startup files.
const clientFiles = ['devchat.sh', 'devchat.mjs', 'devchat-authority.mjs', 'devchat-guide.mjs', 'devchat-lanes.mjs', 'devchat-migrate.mjs']
const resolverFile = 'scripts/resolve-sync-plugin.mjs'

const cachedLauncher = ({ root, host, version }) => {
  const manifest = join(root, `.${host}-plugin/plugin.json`)
  const scripts = join(root, 'skills/devchat/scripts')
  const launcher = join(scripts, 'devchat.sh')
  try {
    if (lstatSync(join(root, '.orphaned_at'), { throwIfNoEntry: false })) return null
    if (![manifest, join(root, 'scripts/run-node.sh'), ...clientFiles.map((file) => join(scripts, file))].every(completeFile)) return null
    // The client imports sibling modules. Reject links there as well as links to its entry points.
    if (readdirSync(scripts, { withFileTypes: true }).some((entry) => entry.isSymbolicLink())) return null
    // Releases before the stable launcher shipped have no resolver import.
    const client = readFileSync(join(scripts, 'devchat.mjs'), 'utf8')
    if (client.includes(`../../../${resolverFile}`) && !completeFile(join(root, resolverFile))) return null
    const { name, version: installedVersion } = JSON.parse(readFileSync(manifest, 'utf8'))
    return name === 'devchat' && installedVersion === version ? launcher : null
  } catch {
    // A host may be writing or removing this copy. Try the other installed copies.
    return null
  }
}

/** Finds the newest complete, non-orphaned plugin in the two user caches that the sync timer trusts. */
export const resolveSyncPlugin = () => {
  let home
  try {
    home = realpathSync(homedir())
  } catch {
    return null
  }
  let best = null
  for (const host of ['codex', 'claude']) {
    const cache = join(home, `.${host}/plugins/cache/devchat/devchat`)
    let entries
    try {
      if (realpathSync(cache) !== cache) continue
      entries = readdirSync(cache, { withFileTypes: true })
    } catch {
      // This host has no readable cache yet.
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const version = entry.name
      const parsed = parseVersion(version)
      if (!parsed || (best && compareVersions(parsed, best.parsed) <= 0)) continue
      const launcher = cachedLauncher({ root: join(cache, version), host, version })
      if (launcher) best = { launcher, version, parsed }
    }
  }
  return best
}
