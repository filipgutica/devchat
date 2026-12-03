import type { Push } from './push.ts'

type IngestLoopOptions = {
  /** One state writer pass; it rejects when the pass failed. */
  pass: () => Promise<unknown>
  push: Pick<Push, 'run'>
  /** The T3 side, when T3 is configured (§13): the bridge and the origin fill, one run after each pass that finished. */
  t3?: { run: () => Promise<unknown> } | undefined
  /** Milliseconds from the end of one pass to the next. */
  every?: number
  /** Milliseconds to the next pass after one that failed, for at most `retries` failed passes in a row. */
  retryAfter?: number
  retries?: number
}

/**
 * The state writer's loop (§12): one pass on the first wake, then one `every` ms after each pass
 * ends. A wake during a pass runs one more pass when it ends; one between passes runs it now. A
 * failed pass moved `applied` past only what it finished; the next pass resumes from there. A
 * failed pass is tried again after `retryAfter` ms, up to `retries` times in a row, then every `every`
 * ms: on a host restart the app starts as soon as Board's process does, before `vb serve` has written
 * the local token the app reads, so the first pass goes without one and Board refuses it. Each pass
 * opens a new Board client, which reads the token again.
 *
 * Push reads the folded labels, so it starts only after a pass that finished (§12, Recovery). The
 * loop does not wait for it: push runs beside the writer, one pass at a time, so a push service that
 * stalls never holds up the board.
 *
 * The T3 side follows the writer (§13): the bridge and the origin fill run after each pass that
 * finished, and the next pass waits for them, so they never write the board beside the writer. Its T3 calls have a deadline, so a T3 that stalls
 * holds a pass up by that at most per call.
 */
export function createIngestLoop({ pass, push, t3, every = 15_000, retryAfter = 2_000, retries = 3 }: IngestLoopOptions) {
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | null = null
  let again = false
  let stopped = false
  /** Failed passes in a row, which a pass that finished resets. */
  let failures = 0

  async function loop() {
    do {
      again = false
      try {
        await pass()
        failures = 0
      } catch (error) {
        failures += 1
        console.error('devchat: state writer pass failed:', error instanceof Error ? error.message : error)
        continue
      }
      void push.run().catch((error: unknown) => console.error('devchat: push failed:', error instanceof Error ? error.message : error))
      await t3?.run().catch((error: unknown) => console.error('devchat: T3 run failed:', error instanceof Error ? error.message : error))
    } while (again)
  }

  /** Runs a pass now, or one more after the pass running; resolves when the loop's passes end. */
  function wake(): Promise<void> {
    if (running) {
      again = true
      return running
    }
    clearTimeout(timer)
    running = loop().finally(() => {
      running = null
      if (!stopped) timer = setTimeout(wake, failures > 0 && failures <= retries ? retryAfter : every)
    })
    return running
  }

  /** Schedules no further pass. */
  function stop() {
    stopped = true
    clearTimeout(timer)
  }

  return { wake, stop }
}
