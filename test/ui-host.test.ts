import type { MessageView } from '@vercel/board'
import { exportBoard } from '../src/host/export.ts'
import { isStateLabel } from '../src/server/fold.ts'
import { previewFold } from '../scripts/fold-preview.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { startUiHost } from '../scripts/ui-host.ts'

/**
 * The dev host's front server stands in for `tailscale serve` and the HTTPS origin: it may rewrite a
 * page's own Origin, but must never turn a request the app would refuse into one it takes.
 */
async function startFront(t: TestContext, loopbackAliases?: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'devchat-ui-host-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const host = await startUiHost({ directory, ...(loopbackAliases ? { loopbackAliases } : {}) })
  t.after(host.stop)
  const port = Number(new URL(host.url).port)
  /** A todo write through the front server, with raw header lines, so one can be sent twice. */
  const write = (headers: [string, string][]) => new Promise<number | undefined>((resolve, reject) => {
    const body = JSON.stringify({ kind: 'todo', text: 'Review the handoff.', rid: `ui-${randomUUID()}` })
    const req = request({ hostname: '127.0.0.1', port, path: '/api/ui/posts', method: 'POST', setHost: false,
      headers: [...headers, ['Content-Type', 'application/json']].flat() }, (res) => resolve(res.resume().statusCode))
    req.on('error', reject)
    req.end(body)
  })
  return { port, write }
}

test('The front server passes a page write at each name the dev host takes, with that name\'s Origin', async (t) => {
  const { port, write } = await startFront(t, ['localhost'])
  for (const name of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    assert.equal(await write([['Host', name], ['Origin', `http://${name}`]]), 201, name)
  }
})

test('The front server refuses what the app would: a foreign Origin, a cross-site page, a Host sent twice, and an untaken name', async (t) => {
  const dev = await startFront(t, ['localhost'])
  const at = (name: string) => `${name}:${dev.port}`
  const cases: [string, [string, string][]][] = [
    ['the other name\'s Origin', [['Host', at('localhost')], ['Origin', `http://${at('127.0.0.1')}`]]],
    ['a cross-site page', [['Host', at('localhost')], ['Origin', `http://${at('localhost')}`], ['Sec-Fetch-Site', 'cross-site']]],
    ['Host sent twice', [['Host', at('127.0.0.1')], ['Host', `evil.example:${dev.port}`], ['Origin', `http://${at('127.0.0.1')}`]]],
  ]
  for (const [name, headers] of cases) assert.equal(await dev.write(headers), 403, name)

  // Without aliases, as in the UI tests and `pnpm dev --serve`, localhost is not taken.
  const plain = await startFront(t)
  assert.equal(await plain.write([['Host', `localhost:${plain.port}`], ['Origin', `http://localhost:${plain.port}`]]), 403)
  assert.equal(await plain.write([['Host', `127.0.0.1:${plain.port}`], ['Origin', `http://127.0.0.1:${plain.port}`]]), 201)
})

test('fold preview on the seed reports the same projected labels by rid as the writer', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'devchat-preview-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const host = await startUiHost({ directory })
  t.after(host.stop)
  await host.seed()
  const { file } = await exportBoard(host.owner, directory)
  const document = JSON.parse(await readFile(file, 'utf8')) as { records: Record<string, MessageView> }
  assert.deepEqual(previewFold(document), [], 'the committed seed already has the current projection')
  const old = structuredClone(document)
  const expected = new Map<string, Record<string, string>>()
  for (const [rid, post] of Object.entries(old.records)) {
    if (post.channel !== 'work' || post.re !== null) continue
    expected.set(rid, Object.fromEntries(Object.entries(post.labels).filter(([key]) => isStateLabel(key))))
    delete post.labels.stage
    if (rid === 'seed-work-5') post.labels.status = 'open'
  }
  const preview = previewFold(old)
  assert.equal(preview.length, expected.size)
  for (const { rid, after } of preview) assert.deepEqual(after, expected.get(rid), rid)
  assert.deepEqual(preview.find(({ rid }) => rid === 'seed-work-5')?.after, {
    status: 'done', stage: 'started', 'pr.18': 'https://github.com/example/devchat/pull/18',
  })
})
