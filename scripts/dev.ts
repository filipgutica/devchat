// `pnpm dev [--serve] [--port <n>] [--t3 connected|not-connected|mode-denied|expiring|unanswered|off] [--coordinator on|off]`: builds the web UI and serves it against a local board with sample
// items, through scripts/ui-host.ts. It needs no sudo and no host install. With --serve it listens on
// this node's Tailscale address only and answers its MagicDNS name; otherwise on loopback.
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { build } from 'vite'
import { parseSelfName } from '../src/host/serve.ts'
import { startUiHost } from './ui-host.ts'

const { values } = parseArgs({ options: {
  serve: { type: 'boolean', default: false },
  port: { type: 'string', default: '5180' },
  // The coordinator's state the seed shows: `not-connected` and `mode-denied` fail every call to the
  // in-memory T3; `expiring` has a token that ends in 2 days; `unanswered` is a T3 that does not answer its status check;
  // `off` has no T3 connection and no bridge: a reply under a root with no thread reads Saved. No thread to deliver to.
  t3: { type: 'string', default: 'connected' },
  // `off` runs the bridge with no coordinator, as the hub does: a reply under a root with no thread reads Saved. No thread to deliver to.
  coordinator: { type: 'string', default: 'on' },
} })
const t3Seeds = ['connected', 'not-connected', 'mode-denied', 'expiring', 'unanswered'] as const
const t3 = t3Seeds.find((seed) => seed === values.t3)
if (!t3 && values.t3 !== 'off') throw new Error(`--t3 takes ${t3Seeds.join(', ')}, or off`)
if (values.coordinator !== 'on' && values.coordinator !== 'off') throw new Error('--coordinator takes on or off')
const tailscale = (...args: string[]) => execFileSync('tailscale', args, { encoding: 'utf8' })

let bind = '127.0.0.1'
let host = '127.0.0.1'
if (values.serve) {
  bind = tailscale('ip', '-4').trim().split('\n')[0] ?? ''
  host = parseSelfName(tailscale('status', '--json'))
  if (!bind) throw new Error('tailscale reports no IPv4 address for this node')
}

// One build: the app lists the shell's files when it starts, so restart after a UI change.
await build({ configFile: new URL('../ui/vite.config.ts', import.meta.url).pathname, logLevel: 'warn' })
// On loopback the page works at `localhost` too, the name a port forward such as T3 Code's sends;
// with --serve the tailnet name is the only one.
const loopbackAliases = values.serve ? [] : ['localhost']
// Push is on, over a sender that only records: Needs you offers Turn on notifications, and the app sends no push.
const ui = await startUiHost({ bind, host, loopbackAliases, port: Number(values.port), ingestEvery: 15_000, ...(t3 ? { t3 } : {}), coordinator: values.coordinator === 'on', push: true })
await ui.seed()
await ui.seedItems()
await ui.seedBoard()
await ui.seedStartWork()
console.log(`devchat UI: ${ui.urls.join(' or ')}  (local board with sample items; Ctrl+C stops it)`)

const stop = async () => {
  await ui.stop()
  process.exit(0)
}
process.once('SIGINT', () => void stop())
process.once('SIGTERM', () => void stop())
