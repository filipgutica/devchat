import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createIngestLoop } from '../src/server/ingest-loop.ts'

/** A pass that fails `failing` times, as Board refuses the app before `vb serve` wrote its token, then finishes. */
function startingPass(failing: number) {
  const runs: number[] = []
  const pass = async () => {
    runs.push(Date.now())
    if (runs.length <= failing) throw new Error('The board at http://127.0.0.1:4100/api/board has no Vercel project to mint you a token for')
  }
  return { pass, runs }
}

test('A failed pass is tried again soon, not after the full interval, and the loop then keeps its interval', async (t) => {
  const { pass, runs } = startingPass(1)
  t.mock.method(console, 'error', () => {})
  const loop = createIngestLoop({ pass, push: { run: async () => {} }, every: 60_000, retryAfter: 20 })
  t.after(loop.stop)
  await loop.wake()
  await delay(200)
  assert.equal(runs.length, 2, 'the retry ran within 200 ms, not after 60 s')
  await delay(100)
  assert.equal(runs.length, 2, 'a pass that finished waits the full interval')
})

test('The quick retries are bounded: after `retries` failed passes in a row the loop waits the full interval', async (t) => {
  const { pass, runs } = startingPass(Infinity)
  t.mock.method(console, 'error', () => {})
  const loop = createIngestLoop({ pass, push: { run: async () => {} }, every: 60_000, retryAfter: 10, retries: 3 })
  t.after(loop.stop)
  await loop.wake()
  await delay(300)
  assert.equal(runs.length, 4, 'the first pass and 3 retries')
})
