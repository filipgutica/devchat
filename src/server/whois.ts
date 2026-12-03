import { request } from 'node:http'
import { z } from 'zod'

/**
 * What tailscaled says of a tailnet address: the node's machine name, the first label of its MagicDNS
 * name, and whether that node is this host's own (`self`). `unknown` when no node has the address.
 * It throws when tailscaled does not answer as below, in time or at all.
 */
export type WhoisAnswer = { name: string; self: boolean } | 'unknown'
/** The app's port to tailscaled: tests inject a fake. */
export type Whois = (address: string) => Promise<WhoisAnswer>

/** tailscaled's LocalAPI socket on Linux, mode 666, so the app's account may ask it (hub probe P9). */
export const tailscaledSocket = '/var/run/tailscale/tailscaled.sock'
/** The `Host` every LocalAPI request names; tailscaled answers any other with 403 (`apitype.LocalAPIHost`). */
const localApiHost = 'local-tailscaled.sock'
/** The most bytes of a LocalAPI answer the app reads. */
const maxAnswer = 1024 * 1024

// `apitype.WhoIsResponse` (`client/tailscale/apitype/apitype.go`): `Node` is a `tailcfg.Node`, whose
// `Name` is "the FQDN of the node. It is also the MagicDNS name for the node. It has a trailing dot.
// e.g. "host.tail-scale.ts.net."" (`tailcfg/tailcfg.go`). Only the fields the app reads; tailscaled
// sends many more.
const whoisAnswer = z.object({ Node: z.object({ StableID: z.string().min(1), Name: z.string().regex(/^[^.]+\./, 'a MagicDNS name') }) })
// `ipnstate.Status.Self` is a `PeerStatus`, whose `ID` is the node's `tailcfg.StableNodeID`.
const statusAnswer = z.object({ Self: z.object({ ID: z.string().min(1) }) })

/**
 * Who a tailnet address is, through tailscaled's LocalAPI on its unix socket, with no subprocess
 * (Tailscale 1.104.5, `client/local/local.go`):
 * - `GET /localapi/v0/whois?addr=<ip>` answers `{Node, UserProfile, CapMap}`, or 404 `no match for
 *   IP:port` when no node has the address (`ipn/localapi/localapi.go`, `ErrPeerNotFound`).
 * - The machine name is the first label of `Node.Name`. The coordination server sets it, and keeps
 *   it unique within the tailnet: "We enforce unique machine names across a Tailscale network so they
 *   may be used as part of the MagicDNS domain name"; a second node that asks for a name in use gets
 *   `<name>-1` (https://tailscale.com/docs/concepts/machine-names). The node's own `Hostinfo.Hostname` is
 *   what the node reports of itself, so any node of the login could claim another's; it is not read.
 *   A node shared in from another tailnet keeps that tailnet's name, but its user is not the login
 *   the route's gate takes.
 * - The host's own node: its machine name need not be the OS host name the host's own plugin calls
 *   its machine. So the answer says whether the node is this host's own: its `Node.StableID` equals
 *   `GET /localapi/v0/status?peers=false` `Self.ID`. Checked on Tailscale 1.104.5: both are the
 *   same `StableNodeID`, as are `Node.Key` and `Self.PublicKey`.
 * Each call has `timeoutMs` in all, both requests together.
 */
export function createLocalWhois({ socketPath = tailscaledSocket, timeoutMs = 3000 }: { socketPath?: string; timeoutMs?: number } = {}): Whois {
  /** One LocalAPI GET: its status and JSON body. */
  const get = (path: string, signal: AbortSignal) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const call = request({ socketPath, path, method: 'GET', headers: { Host: localApiHost }, signal }, (response) => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxAnswer) return void response.destroy(new Error('the LocalAPI answer is too large'))
        chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => {
        const status = response.statusCode ?? 0
        if (status !== 200) return resolve({ status, body: null })
        try {
          resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        } catch {
          reject(new Error('the LocalAPI answer is not JSON'))
        }
      })
    })
    call.on('error', reject)
    call.end()
  })

  return async (address) => {
    const signal = AbortSignal.timeout(timeoutMs)
    const whois = await get(`/localapi/v0/whois?addr=${encodeURIComponent(address)}`, signal)
    if (whois.status === 404) return 'unknown'
    if (whois.status !== 200) throw new Error(`the LocalAPI whois answered ${whois.status}`)
    const { Node } = whoisAnswer.parse(whois.body)
    const status = await get('/localapi/v0/status?peers=false', signal)
    if (status.status !== 200) throw new Error(`the LocalAPI status answered ${status.status}`)
    return { name: Node.Name.slice(0, Node.Name.indexOf('.')), self: Node.StableID === statusAnswer.parse(status.body).Self.ID }
  }
}
