import type { Push } from './push.ts'

type IngestLoopOptions = {
  /** One state writer pass; it rejects when the pass failed. */
  pass: () => Promise<unknown>
  push: Pick<Push, 'run'>
  /** Milliseconds from the end of one pass to the next. */
  every?: number
}

/**
 * The state writer's loop (§12): one pass on the first wake, then one `every` ms after each pass
 * ends. A wake during a pass runs one more pass when it ends; one between passes runs it now. A
 * failed pass moved `applied` past only what it finished; the next pass resumes from there.
 *
 * Push reads the folded labels, so it starts only after a pass that finished (§12, Recovery). The
 * loop does not wait for it: push runs beside the writer, one pass at a time, so a push service that
 * stalls never holds up the board.
 */
export function createIngestLoop({ pass, push, every = 15_000 }: IngestLoopOptions) {
  let timer: NodeJS.Timeout | undefined
  let running: Promise<void> | null = null
  let again = false
  let stopped = false

  async function loop() {
    do {
      again = false
      try {
        await pass()
      } catch (error) {
        console.error('devchat: state writer pass failed:', error instanceof Error ? error.message : error)
        continue
      }
      void push.run().catch((error: unknown) => console.error('devchat: push failed:', error instanceof Error ? error.message : error))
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
      if (!stopped) timer = setTimeout(wake, every)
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
