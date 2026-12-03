// The board helpers of the devchat tests: a proxy that plays `tailscale serve` in front of a real
// board from `src/testing`, and posts as the board's owner through Board's Node
// handle, as host setup and the app make them. Moved from devchat.test.mjs so other test files share them.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer, request } from 'node:http'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

export const boardHost = 'board.example.test'
export const boardLogin = 'user@example.com'

// What the proxy answers for the app's `/devchat.json`, beside the board: a release 2 app, unless a
// test sets `app` (null answers 404, as a board with no devchat app does).
export const releaseApp = { app: 'devchat', version: '1.5.0', board: { reachable: true }, epoch: 1, inboxSchedulesCanceled: 0, contract: 2, t3: { state: 'off' }, push: { enabled: false } }

/** A request to `on`'s board as its owner, asserted to succeed; returns the JSON answer. */
export const ownerRequest = async ({ on, path, method = 'GET', body }) => {
  const response = await fetch(`${on.url}${path}`, {
    method, headers: { authorization: `Bearer ${on.ownerToken}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  })
  assert.ok(response.ok, `${method} ${path} answered ${response.status}`)
  return response.json()
}

export const startTailnetProxy = async (upstreamUrl) => {
  const upstream = new URL(upstreamUrl)
  // `mcp` plays the app's MCP server at `/mcp`: `(request, body) => {status, body}`, or null for none (404).
  const state = { requests: [], fault: () => null, onRequest: () => {}, app: releaseApp, mcp: null }
  const forward = ({ req, res, body }) => {
    const headers = { host: boardHost, 'tailscale-user-login': boardLogin }
    for (const name of ['content-type', 'x-board-profile']) if (req.headers[name]) headers[name] = req.headers[name]
    request({ hostname: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers)
      answer.pipe(res)
    }).end(body)
  }
  const answer = ({ req, res, body }) => {
    const fault = state.fault(req, body)
    if (fault === 'hang') return
    if (fault === 'drop') return req.socket.destroy()
    if (typeof fault === 'number') return res.writeHead(fault).end('{"error":{}}')
    if (fault?.status) return res.writeHead(fault.status, { 'content-type': 'application/json' }).end(fault.body)
    // An answer the test makes itself, such as one the board gave before a change it then makes.
    if (fault?.answer) return fault.answer.then(({ status, body }) => res.writeHead(status, { 'content-type': 'application/json' }).end(body))
    if (req.url === '/devchat.json') return state.app ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state.app)) : res.writeHead(404).end()
    if (req.url === '/mcp') {
      if (!state.mcp) return res.writeHead(404).end()
      return Promise.resolve(state.mcp(req, body)).then(({ status, body: answer }) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer)))
    }
    // A held request reaches the board only once the test resolves `until`.
    Promise.resolve(fault?.until).then(() => forward({ req, res, body }))
  }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      state.requests.push({ method: req.method, path: req.url, body, profile: req.headers['x-board-profile'], origin: req.headers.origin, accept: req.headers.accept })
      state.onRequest(req)
      answer({ req, res, body })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(state, {
    url: `http://127.0.0.1:${server.address().port}${upstream.pathname}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  })
}

// Posts as host setup and the app do: through Board's Node handle, as the board's owner. Board
// then keys the post's thread by a hash, so no other reader sees its client ID.
export const postAsHost = ({ on, channel, ...post }) => hostRun({ on, script: `const posted = await board().post(${JSON.stringify(channel)}, ${JSON.stringify(post)})
    process.stdout.write(JSON.stringify(posted.message ?? posted))` })
/** A reply posted as the board's owner under the root whose board message ID is `rootId`. */
export const replyAsHost = ({ on, rootId, ...post }) => hostRun({ on, script: `const posted = await board().reply(${JSON.stringify(rootId)}, ${JSON.stringify(post)})
    process.stdout.write(JSON.stringify(posted.message ?? posted))` })
export const hostRun = ({ on, script }) => {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    const { board } = await import('@vercel/board')
    ${script}
  `], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: on.configHome, BOARD_URL: on.url, BOARD_TOKEN: '', BOARD_PROFILE: '' } })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}
