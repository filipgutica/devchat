/**
 * The app's T3 connection (§13), as the bridge uses it: the MCP thread tools start (`launch`), send,
 * and show (`read`), the host's links to other machines (`links`) and the projects on one
 * (`projects`), and the token's state. S2.4 implements it over MCP; tests use the fake in
 * `src/testing`. Nothing else in the app reaches T3.
 *
 * `environmentId` acts on a machine the host's T3 links to, as the host's machine map names it
 * (`settings.machines`, name → environment ID). Without it a call acts on the host's own T3.
 */

/** What `/devchat.json` says about the T3 connection: `off` while none is configured. */
export type T3State = 'off' | 'connected' | 'not-connected' | 'mode-denied'

/** From this long before the token expires, the UI asks the user to reconnect and one push says so (P4). */
export const reconnectBefore = 3 * 24 * 60 * 60 * 1000

/**
 * The reconnect reminder's key for a token: `reconnect@<expiresAt>`, which each approval sets from the
 * time T3 issued the token, so it names one token and holds nothing of it. No rid holds `@`, so push
 * tells it from a turn by this prefix.
 */
export const reminderPrefix = 'reconnect@'

/**
 * A connection that is configured: whether its token works. `reason: 'unanswered'` marks a
 * `not-connected` that is T3 not answering, such as a refused connection, an HTTP 500, or no answer
 * in time: the token may still be good, so the UI asks for no new code. `/devchat.json` leaves it out.
 */
export type T3Status = { state: Exclude<T3State, 'off'>; expiresAt?: string; reason?: 'unanswered' }

/**
 * One message in a T3 thread, as `read` returns it. `role: 'user'` is a message sent into the thread,
 * an envelope among them; `assistant` is the thread's agent, which may quote an envelope; `other` is
 * any other item T3 lists, such as a proposed plan, which is never a message. `truncated`:
 * T3 cut the text, or gave none, so it may not end as the message did. `runId`: the turn (run) the
 * message belongs to, when T3 says: an envelope and the answer to it share one (P4).
 */
export type T3Message = { id: string; position: number; role: 'user' | 'assistant' | 'other'; text: string; createdAt: string; truncated?: true; runId?: string }

/**
 * One of a thread's newest runs (turns), as a read lists them (P4): its ID and T3's status for it,
 * such as `queued`, `running`, `completed`, `failed`, or `cancelled`.
 */
export type T3Run = { runId: string; status: string }

/**
 * What a read says about the thread itself: its title and the provider instance it runs on, such as
 * `claudeAgent` or `codex` (P4, P7), and its project when T3 names one. Missing when the peer does not say.
 */
export type T3Thread = { title: string; providerInstanceId: string; projectId?: string }

/**
 * One machine the host's T3 links to (P2): its environment ID, T3's label for it, whether it answered
 * just now, the most the link lets the host do there, and when the link expires.
 */
export type T3Link = { environmentId: string; label: string; status: 'reachable' | 'unreachable' | 'expired'; access: string; expiresAt: string }

/**
 * Whether T3 can reach the machine whose environment is `env` now (hub plan §3.2), from the host's
 * links: the host's own environment is reachable with no link; a link T3 says expired, or whose
 * `expiresAt` passed, is `link-expired`; any other link not `reachable`, or an environment the host
 * neither is nor links to, is `offline`. Matched by environment ID, never by a machine's name.
 */
export function linkState({ env, host, links, now }: { env: string; host: string; links: readonly T3Link[]; now: Date }): 'reachable' | 'offline' | 'link-expired' {
  if (env === host) return 'reachable'
  const link = links.find(({ environmentId }) => environmentId === env)
  if (!link) return 'offline'
  if (link.status === 'expired' || Date.parse(link.expiresAt) <= now.getTime()) return 'link-expired'
  return link.status === 'reachable' ? 'reachable' : 'offline'
}

/** A project on a machine, with its repository's identity when T3 knows one (P2). */
export type T3Project = {
  projectId: string
  title: string
  repository?: { canonicalKey: string; owner?: string; name?: string; displayName?: string }
}

export type T3Port = {
  /**
   * Starts a thread in a project, where the project's own default puts it, with its first message; T3 answers
   * its ID and, when it says, the run (turn) the message starts and that run's status (P4).
   * `clientRequestId` dedupes a retry only within one token session, as for `send`. `runtimeMode`
   * `full-access` runs the thread's tools outside the harness sandbox; left out, the thread runs as
   * T3's settings say. The app's own launches leave it out; only the hub proof sets it.
   */
  launch(input: { title: string; projectId: string; model: string; message: string; clientRequestId: string; environmentId?: string; runtimeMode?: 'full-access' }): Promise<{ threadId: string; runId?: string; status?: string }>
  /**
   * Sends a message to a thread. `clientRequestId` dedupes a retry only within one token session
   * (P4 Q4), so the bridge never relies on it across a reconnect.
   */
  send(input: { threadId: string; message: string; clientRequestId: string; environmentId?: string }): Promise<{ messageId: string; runId?: string; status?: string }>
  /**
   * Up to `limit` messages of a thread, oldest first: the newest ones, or with `beforePosition` the
   * newest before it. `earlierPosition`, as T3 gives it: the `beforePosition` that reads the next older
   * page, null when nothing older is left, missing when the peer does not say. A page can be empty
   * and still have older messages before it. `thread`: its title and provider, when T3 says. `runs`:
   * the thread's newest runs, up to `runLimit` (T3's default is 10), when T3 lists them.
   */
  read(input: { threadId: string; limit: number; beforePosition?: number; environmentId?: string; runLimit?: number }): Promise<{ messages: T3Message[]; earlierPosition?: number | null; thread?: T3Thread; runs?: T3Run[] }>
  /** The host's own environment ID and the machines its T3 links to. */
  links(): Promise<{ environmentId: string; links: T3Link[] }>
  /** The projects on a machine: the host's own without `environmentId`. */
  projects(input: { environmentId?: string }): Promise<T3Project[]>
  status(): Promise<T3Status>
}

/**
 * A call T3 did not complete. `definite`: T3 certainly did not act, such as a refused connection, a
 * 401, a tool error, or `runtime_mode_escalation_denied`. `uncertain`: T3 may have acted and the
 * answer was lost, such as a timeout. `state` is what the failure says about the connection.
 */
export class T3Error extends Error {
  readonly kind: 'definite' | 'uncertain'
  readonly state: T3Status['state'] | undefined
  /**
   * `thread-missing`: T3 answered that the thread does not exist, a definite failure that a retry
   * cannot fix. `unanswered`: T3 did not answer at all, so the token's state is unknown. `timeout`:
   * the call ran out of time with no answer, as a read in an environment whose machine is off does,
   * or T3 says the linked machine did not answer. `model-unavailable`: T3 refused a launch before
   * starting anything, since the machine's provider does not offer the model.
   */
  readonly reason: 'thread-missing' | 'unanswered' | 'timeout' | 'model-unavailable' | undefined
  constructor(message: string, { kind, state, reason }: { kind: T3Error['kind']; state?: T3Status['state']; reason?: T3Error['reason'] }) {
    super(message)
    this.name = 'T3Error'
    this.kind = kind
    this.state = state
    this.reason = reason
  }
}
