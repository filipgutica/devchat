import { T3Error, type T3Link, type T3Message, type T3Port, type T3Project, type T3Run, type T3Status } from '../server/t3-port.ts'

type Failure = { kind: 'definite'; state?: T3Status['state']; reason?: T3Error['reason'] } | { kind: 'lost' } | { kind: 'timeout' } | { kind: 'missing' }
/** `ok` lets one call through, so a failure queued after it lands on a later call. */
type Queued = Failure | { kind: 'ok' }

/**
 * An in-memory `T3Port` for tests and the `pnpm dev` seed. Like T3 (P4 Q4), a send or launch with a
 * `clientRequestId` already seen replays only within one token session: `changeNamespace()` stands
 * for a re-approval, after which the same ID makes a new message. It counts every call, and
 * separately the actions T3 performed (`accepted`), so a test can tell a resend from a lost answer.
 *
 * Each thread lives on one machine: the host's (`hostEnvironment`), or the one a launch or
 * `addThread` named. A call with another `environmentId` finds no such thread, as T3 answers there.
 * `targets` records the `environmentId` of each launch, send, and read, in order.
 *
 * Each message a launch or send makes starts a run (P4), `queued` while another run of its thread
 * has not ended, else `running`. A test ends one with `setRun` and posts the agent's answer into it
 * with `post(…, { runId })`. A read lists the thread's newest runs, newest first, up to `runLimit`
 * (10 by default, as T3).
 */
export function createT3Fake({ pageSize = 100, now = () => new Date(), hostEnvironment = 'env-host' }: { pageSize?: number; now?: () => Date; hostEnvironment?: string } = {}) {
  const threads = new Map<string, T3Message[]>()
  const requests = new Map<string, string>()
  const calls = { launch: 0, send: 0, read: 0, status: 0, links: 0, projects: 0 }
  const targets: { call: 'launch' | 'send' | 'read'; threadId?: string; environmentId: string | undefined }[] = []
  /** The machine each thread lives on: the host's when none was named. */
  const homes = new Map<string, string>()
  let links: T3Link[] = []
  const projectLists = new Map<string, T3Project[]>()
  const accepted = { launch: 0, send: 0 }
  /** Each launch T3 performed, as it was asked for: the project, the title, the first message, the model, the machine named, and the runtime mode when one was asked for. */
  const launched: { threadId: string; projectId: string; title: string; message: string; model: string; environmentId: string | undefined; runtimeMode?: 'full-access' }[] = []
  /** Each thread's project, title, and provider instance, as `t3_thread_list` and a read show them. */
  const meta = new Map<string, { projectId: string; title: string; providerInstanceId: string }>()
  let namespace = 1
  /** Thread IDs count launches, so a deleted thread's ID is never used again. */
  let launches = 0
  let position = 0
  const next: Queued[] = []
  let always: T3Status['state'] | null = null
  /** Each thread's runs, oldest first. */
  const runs = new Map<string, T3Run[]>()
  /** The run each message a launch or send made started. */
  const runOf = new Map<string, string>()
  const ended = new Set(['completed', 'interrupted', 'failed', 'cancelled', 'rolled_back'])

  /** The failure this call meets, if any: every call's under `failAll`, else the next queued one. */
  function failure(): Failure | null {
    if (always) return { kind: 'definite', state: always }
    const queued = next.shift()
    return !queued || queued.kind === 'ok' ? null : queued
  }
  const missing = (threadId: string) => new T3Error(`no thread ${threadId}`, { kind: 'definite', reason: 'thread-missing' })
  const thrown = (failed: Failure) => {
    if (failed.kind === 'missing') return new T3Error('no such thread', { kind: 'definite', reason: 'thread-missing' })
    if (failed.kind === 'timeout') return new T3Error('the call timed out', { kind: 'uncertain', reason: 'timeout' })
    return failed.kind === 'lost'
      ? new T3Error('the answer was lost', { kind: 'uncertain' })
      : new T3Error('T3 refused the call', { kind: 'definite', ...(failed.state ? { state: failed.state } : {}), ...(failed.reason ? { reason: failed.reason } : {}) })
  }

  function add(threadId: string, role: T3Message['role'], text: string, runId?: string) {
    const list = threads.get(threadId)
    if (!list) throw missing(threadId)
    position += 1
    const message: T3Message = { id: `m${position}`, position, role, text, createdAt: now().toISOString(), ...(runId ? { runId } : {}) }
    list.push(message)
    return message
  }

  /** A sent message and the run it starts: queued behind a run of its thread that has not ended. */
  function addTurn(threadId: string, text: string) {
    const list = runs.get(threadId) ?? []
    const run = { runId: `run:${threadId}:${list.length + 1}`, status: list.some(({ status }) => !ended.has(status)) ? 'queued' : 'running' }
    const message = add(threadId, 'user', text, run.runId)
    runs.set(threadId, [...list, run])
    runOf.set(message.id, run.runId)
    return message
  }
  /** What a send answers for a message: its ID, its run, and the run's status now. */
  function sentAs(messageId: string) {
    const runId = runOf.get(messageId)
    const run = [...runs.values()].flat().find((one) => one.runId === runId)
    return { messageId, ...(run ? { runId: run.runId, status: run.status } : {}) }
  }

  /** The machine a call acts on: the host's own without `environmentId`. */
  const machine = (environmentId: string | undefined) => environmentId ?? hostEnvironment
  /** Whether the thread lives on the machine the call names; a thread elsewhere is not found there. */
  const on = (threadId: string, environmentId: string | undefined) => !threads.has(threadId) || homes.get(threadId) === machine(environmentId)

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
    async launch({ title, projectId, model, message, clientRequestId, environmentId, runtimeMode }) {
      calls.launch += 1
      targets.push({ call: 'launch', environmentId })
      const failed = failure()
      if (failed && failed.kind !== 'lost') throw thrown(failed)
      const threadId = once(clientRequestId, () => {
        accepted.launch += 1
        launches += 1
        const id = `thread-${launches}`
        threads.set(id, [])
        homes.set(id, machine(environmentId))
        meta.set(id, { projectId, title, providerInstanceId: model.split('/', 1)[0] ?? model })
        addTurn(id, message)
        launched.push({ threadId: id, projectId, title, message, model, environmentId, ...(runtimeMode ? { runtimeMode } : {}) })
        return id
      })
      if (failed) throw thrown(failed)
      // As T3 answers (P4): the run the first message started, and its status now.
      const { messageId: _first, ...run } = sentAs(threads.get(threadId)?.[0]?.id ?? '')
      return { threadId, ...run }
    },
    async send({ threadId, message, clientRequestId, environmentId }) {
      calls.send += 1
      targets.push({ call: 'send', threadId, environmentId })
      const failed = failure()
      if (failed && failed.kind !== 'lost') throw thrown(failed)
      if (!on(threadId, environmentId)) throw missing(threadId)
      const messageId = once(clientRequestId, () => {
        accepted.send += 1
        return addTurn(threadId, message).id
      })
      if (failed) throw thrown(failed)
      return sentAs(messageId)
    },
    async read({ threadId, limit, beforePosition, environmentId, runLimit = 10 }) {
      calls.read += 1
      targets.push({ call: 'read', threadId, environmentId })
      const failed = failure()
      // A read acts on nothing: a lost answer is a refusal, a timeout stays uncertain.
      if (failed) throw thrown(failed.kind === 'lost' ? { kind: 'definite' } : failed)
      const all = threads.get(threadId)
      if (!all || !on(threadId, environmentId)) throw missing(threadId)
      const list = all.filter((message) => beforePosition === undefined || message.position < beforePosition)
      const messages = list.slice(-Math.min(limit, pageSize))
      const shown = meta.get(threadId)
      return {
        messages: messages.map((message) => ({ ...message })), earlierPosition: messages.length === list.length ? null : messages[0]?.position ?? null,
        ...(shown ? { thread: { title: shown.title, providerInstanceId: shown.providerInstanceId, projectId: shown.projectId } } : {}),
        runs: (runs.get(threadId) ?? []).slice(-runLimit).reverse().map((run) => ({ ...run })),
      }
    },
    async links() {
      calls.links += 1
      const failed = failure()
      if (failed) throw thrown(failed.kind === 'lost' ? { kind: 'definite' } : failed)
      return { environmentId: hostEnvironment, links: links.map((link) => ({ ...link })) }
    },
    async projects({ environmentId }) {
      calls.projects += 1
      const failed = failure()
      if (failed) throw thrown(failed.kind === 'lost' ? { kind: 'definite' } : failed)
      return (projectLists.get(machine(environmentId)) ?? []).map((project) => ({ ...project }))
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
    targets,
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
    /**
     * A thread T3 already has, as one a session started on its own: on the host, or on the machine
     * `environmentId` names, with its title and provider instance (`claudeAgent`, `codex`).
     */
    addThread: ({ threadId, title, providerInstanceId, environmentId, projectId = 'project' }: { threadId: string; title: string; providerInstanceId: string; environmentId?: string; projectId?: string }) => {
      threads.set(threadId, [])
      homes.set(threadId, machine(environmentId))
      meta.set(threadId, { projectId, title, providerInstanceId })
    },
    /** The machines the host's T3 links to, as `links()` lists them. */
    setLinks: (list: T3Link[]) => { links = list.map((link) => ({ ...link })) },
    /** The projects on a machine: the host's own without `environmentId`. */
    setProjects: (list: T3Project[], environmentId?: string) => { projectLists.set(machine(environmentId), list) },
    /** A message from the thread's agent, or another sender, in a thread; in a run when `runId` names one. */
    post: (threadId: string, role: T3Message['role'], text: string, { runId }: { runId?: string } = {}) => add(threadId, role, text, runId),
    /** A thread's runs, oldest first. */
    runs: (threadId: string) => (runs.get(threadId) ?? []).map((run) => ({ ...run })),
    /** Sets a run's status, as T3 moves it from `queued` to `running` to `completed`, `failed`, or `cancelled`. */
    setRun: (runId: string, status: string) => {
      const run = [...runs.values()].flat().find((one) => one.runId === runId)
      if (!run) throw new Error(`no run ${runId}`)
      run.status = status
    },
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
