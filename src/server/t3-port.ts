/**
 * The app's T3 connection (§13), as the bridge uses it: the MCP thread tools start (`launch`), send,
 * and show (`read`), and the token's state. S2.4 implements it over MCP; tests use the fake in
 * `src/testing`. Nothing else in the app reaches T3.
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
 * an envelope among them; `assistant` is the thread's agent, which may quote an envelope. `truncated`:
 * T3 cut the text, or gave none, so it may not end as the message did.
 */
export type T3Message = { id: string; position: number; role: 'user' | 'assistant'; text: string; createdAt: string; truncated?: true }

export type T3Port = {
  /** Starts a thread in a project with its first message; T3 answers its ID. */
  launch(input: { title: string; projectId: string; model: string; message: string; clientRequestId: string }): Promise<{ threadId: string }>
  /**
   * Sends a message to a thread. `clientRequestId` dedupes a retry only within one token session
   * (P4 Q4), so the bridge never relies on it across a reconnect.
   */
  send(input: { threadId: string; message: string; clientRequestId: string }): Promise<{ messageId: string }>
  /**
   * Up to `limit` messages of a thread, oldest first: the newest ones, or with `beforePosition` the
   * newest before it. `earlierPosition`, as T3 gives it: the `beforePosition` that reads the next older
   * page, null when nothing older is left, missing when the peer does not say. A page can be empty
   * and still have older messages before it.
   */
  read(input: { threadId: string; limit: number; beforePosition?: number }): Promise<{ messages: T3Message[]; earlierPosition?: number | null }>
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
   * cannot fix. `unanswered`: T3 did not answer at all, so the token's state is unknown.
   */
  readonly reason: 'thread-missing' | 'unanswered' | undefined
  constructor(message: string, { kind, state, reason }: { kind: T3Error['kind']; state?: T3Status['state']; reason?: 'thread-missing' | 'unanswered' }) {
    super(message)
    this.name = 'T3Error'
    this.kind = kind
    this.state = state
    this.reason = reason
  }
}
