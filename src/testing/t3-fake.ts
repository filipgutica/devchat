import { T3Error, type T3Message, type T3Port, type T3Status } from '../server/t3-port.ts'

type Failure = { kind: 'definite'; state?: T3Status['state'] } | { kind: 'lost' } | { kind: 'timeout' } | { kind: 'missing' }
/** `ok` lets one call through, so a failure queued after it lands on a later call. */
type Queued = Failure | { kind: 'ok' }

/**
 * An in-memory `T3Port` for tests and the `pnpm dev` seed. Like T3 (P4 Q4), a send or launch with a
 * `clientRequestId` already seen replays only within one token session: `changeNamespace()` stands
 * for a re-approval, after which the same ID makes a new message. It counts every call, and
 * separately the actions T3 performed (`accepted`), so a test can tell a resend from a lost answer.
 */
export function createT3Fake({ pageSize = 100, now = () => new Date() }: { pageSize?: number; now?: () => Date } = {}) {
  const threads = new Map<string, T3Message[]>()
  const requests = new Map<string, string>()
  const calls = { launch: 0, send: 0, read: 0, status: 0 }
  const accepted = { launch: 0, send: 0 }
  /** Each launch T3 performed, as it was asked for: the project, the title, and the first message. */
  const launched: { threadId: string; projectId: string; title: string; message: string }[] = []
  /** Each thread's project and title, as `t3_thread_list` shows them. */
  const meta = new Map<string, { projectId: string; title: string }>()
  let namespace = 1
  /** Thread IDs count launches, so a deleted thread's ID is never used again. */
  let launches = 0
  let position = 0
  const next: Queued[] = []
  let always: T3Status['state'] | null = null

  /** The failure this call meets, if any: every call's under `failAll`, else the next queued one. */
  function failure(): Failure | null {
    if (always) return { kind: 'definite', state: always }
    const queued = next.shift()
    return !queued || queued.kind === 'ok' ? null : queued
  }
  const missing = (threadId: string) => new T3Error(`no thread ${threadId}`, { kind: 'definite', reason: 'thread-missing' })
  const thrown = (failed: Failure) => {
    if (failed.kind === 'missing') return new T3Error('no such thread', { kind: 'definite', reason: 'thread-missing' })
    return failed.kind === 'lost' || failed.kind === 'timeout'
      ? new T3Error(failed.kind === 'lost' ? 'the answer was lost' : 'the call timed out', { kind: 'uncertain' })
      : new T3Error('T3 refused the call', { kind: 'definite', ...(failed.state ? { state: failed.state } : {}) })
  }

  function add(threadId: string, role: T3Message['role'], text: string) {
    const list = threads.get(threadId)
    if (!list) throw missing(threadId)
    position += 1
    const message = { id: `m${position}`, position, role, text, createdAt: now().toISOString() }
    list.push(message)
    return message
  }

  /** Runs `act` once per `clientRequestId` in this session, as T3 does. */
  function once(clientRequestId: string, act: () => string) {
    const key = `${namespace}:${clientRequestId}`
    const done = requests.get(key)
    if (done !== undefined) return done
    const id = act()
    requests.set(key, id)
    return id
  }

  const port: T3Port = {
    async launch({ title, projectId, message, clientRequestId }) {
      calls.launch += 1
      const failed = failure()
      if (failed && failed.kind !== 'lost') throw thrown(failed)
      const threadId = once(clientRequestId, () => {
        accepted.launch += 1
        launches += 1
        const id = `thread-${launches}`
        threads.set(id, [])
        meta.set(id, { projectId, title })
        add(id, 'user', message)
        launched.push({ threadId: id, projectId, title, message })
        return id
      })
      if (failed) throw thrown(failed)
      return { threadId }
    },
    async send({ threadId, message, clientRequestId }) {
      calls.send += 1
      const failed = failure()
      if (failed && failed.kind !== 'lost') throw thrown(failed)
      const messageId = once(clientRequestId, () => {
        accepted.send += 1
        return add(threadId, 'user', message).id
      })
      if (failed) throw thrown(failed)
      return { messageId }
    },
    async read({ threadId, limit, beforePosition }) {
      calls.read += 1
      const failed = failure()
      // A read acts on nothing: a lost answer is a refusal, a timeout stays uncertain.
      if (failed) throw thrown(failed.kind === 'lost' ? { kind: 'definite' } : failed)
      const all = threads.get(threadId)
      if (!all) throw missing(threadId)
      const list = all.filter((message) => beforePosition === undefined || message.position < beforePosition)
      const messages = list.slice(-Math.min(limit, pageSize))
      return { messages, earlierPosition: messages.length === list.length ? null : messages[0]?.position ?? null }
    },
    async status() {
      calls.status += 1
      if (always) throw new T3Error('T3 refused the call', { kind: 'definite', state: always })
      return { state: 'connected' }
    },
  }

  return {
    port,
    calls,
    accepted,
    launched,
    /** Every message of a thread, oldest first. */
    messages: (threadId: string) => [...(threads.get(threadId) ?? [])],
    /**
     * The live threads of a project, newest first, as `t3_thread_list` with `projectId` and
     * `titleContains` lists them: IDs and titles only, never a message. A queued failure fails it as
     * it fails a read. Not on `port`: the app never lists threads; a test's coordinator does.
     */
    list: async ({ projectId, titleContains = '' }: { projectId: string; titleContains?: string }) => {
      const failed = failure()
      if (failed) throw thrown(failed.kind === 'lost' ? { kind: 'definite' } : failed)
      return [...threads.keys()].reverse().flatMap((threadId) => {
        const shown = meta.get(threadId)
        return shown && shown.projectId === projectId && shown.title.includes(titleContains) ? [{ threadId, title: shown.title }] : []
      })
    },
    /** A message from the thread's agent, or another sender, in a thread. */
    post: (threadId: string, role: T3Message['role'], text: string) => add(threadId, role, text),
    /**
     * The next calls fail in this order: `definite` acts not at all; `lost` acts and then throws an
     * uncertain error; `timeout` throws an uncertain error and acts not at all, as when T3 never got it;
     * `missing` acts not at all and answers that the thread does not exist, as for a thread deleted
     * between a list and a read.
     */
    failNext: (...failures: Queued[]) => { next.push(...failures) },
    /** Every call fails with this state until `failAll(null)`. */
    failAll: (state: T3Status['state'] | null) => { always = state },
    /** Deletes a thread: a send to it or a read of it fails as `thread-missing`. */
    removeThread: (threadId: string) => { threads.delete(threadId) },
    /** A new token session: `clientRequestId`s seen before no longer dedupe. */
    changeNamespace: () => { namespace += 1 },
  }
}

export type T3Fake = ReturnType<typeof createT3Fake>
