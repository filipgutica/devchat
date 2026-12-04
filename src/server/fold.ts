import { attachmentFields } from '../shared/items.ts'
import { channels, isItemLaunch } from '../shared/layout.ts'

type Labels = Record<string, string>

/** The root labels the fold owns: every other root label is set once, when the root is written. */
export const isStateLabel = (key: string) => key === 'status' || key === 'ask' || key === 'turn' || key === 'dest'
  || key === 'stage' || key === 'name' || key === 'att' || key.startsWith('att.') || key.startsWith('pr.')

/**
 * The fold's version. Raise it when the fold gives a thread it already folded other labels: the
 * writer then folds every thread again once, so existing roots get them too.
 */
export const foldVersion = 5

/**
 * A root's state labels from its own labels and its replies' labels, in board log order: the §2
 * fold table. A new root reads as `status=open`, a morning summary (`kind=summary`) as `status=done`.
 *
 * Pending guard: while `ask=answered`, an agent's note, question, resolve, or queue changes the root
 * only when its `re` equals `turn`. Ingest refuses such a resolve, so it never reaches the log; the
 * fold still skips one, so the log alone gives the state.
 *
 * Reactions: an accepted one is stored as `kind=answer` and folds as a user reply; any other is
 * `kind=react` and changes no root label. A queue applies only to the user's message root while it
 * has no `ask`, and reopens it when resolved; ingest refuses one on any other root.
 */
export function foldState({ channel, root, replies }: { channel: string; root: Labels; replies: readonly Labels[] }): Labels {
  const state: Labels = { status: root.kind === 'summary' ? 'done' : 'open' }
  const work = channel === channels.work
  if (work) {
    const legacyStarted = root.item === undefined && (root.project !== undefined || (root.by !== undefined && root.by !== 'user'))
    state.stage = legacyStarted ? 'started' : 'planned'
  }
  const clearAsk = () => {
    delete state.ask
    delete state.turn
  }
  for (const post of replies) {
    if (work && post.kind === 'edit') {
      if (post.name !== undefined) state.name = post.name
      continue
    }
    if (work && post.kind === 'reopen') {
      if ((state.status === 'done' || state.status === 'dropped') && state.ask !== 'open') state.status = 'open'
      continue
    }
    // Starting changes metadata even while an answer is pending.
    if (work && (post.kind === 'start' || isItemLaunch(post))) {
      const launched = post.kind === 'launch'
      const thread = launched ? post.fwd : post.mv === '1' ? post.thread : undefined
      if (launched && thread === undefined) continue
      state.stage = 'started'
      if (!launched && (state.status === 'done' || state.status === 'dropped')) state.status = 'open'
      if (thread !== undefined && post.rid !== undefined) {
        state.att = post.rid
        for (const field of attachmentFields) {
          const value = field === 'thread' ? thread : post[field]
          if (value === undefined) delete state['att.' + field]
          else state['att.' + field] = value
        }
      }
      continue
    }
    const fromUser = post.by === 'user'
    const answersTurn = post.re !== undefined && post.re === state.turn
    if (!fromUser && state.ask === 'answered' && !answersTurn) continue
    switch (post.kind) {
      case 'answer':
        if (!fromUser || post.rid === undefined) break
        // A reply on a resolved thread reopens it before its own change applies.
        if (state.status === 'done' || state.status === 'dropped') state.status = 'open'
        state.ask = 'answered'
        state.turn = post.rid
        break
      case 'note': {
        const prs = Object.entries(post).filter(([key]) => key.startsWith('pr.'))
        for (const [key, url] of prs) linkPr(state, key, url)
        if (work && prs.length > 0 && (state.status === 'done' || state.status === 'dropped')) break
        clearAsk()
        state.status = 'open'
        break
      }
      case 'ask':
        if (post.rid === undefined) break
        state.ask = 'open'
        state.turn = post.rid
        state.status = post.block === '1' ? 'blocked' : 'open'
        break
      case 'queue':
        if (root.by !== 'user' || root.rid === undefined || state.ask !== undefined) break
        // Queued work is pending: a queue on a resolved message reopens it, as a reply does.
        if (state.status === 'done' || state.status === 'dropped') state.status = 'open'
        state.ask = 'answered'
        state.turn = root.rid
        if (post.dest === undefined) delete state.dest
        else state.dest = post.dest
        break
      case 'done':
      case 'drop':
        clearAsk()
        state.status = post.kind === 'done' ? 'done' : 'dropped'
        break
    }
  }
  return state
}

/**
 * Keeps a note's `pr.<n>` link on the root. PR numbers repeat across repos, so a different URL with a
 * number the root already holds goes to the next free `pr.<n>.2`, `pr.<n>.3`, in log order; a URL the
 * root already holds changes nothing.
 */
function linkPr(state: Labels, key: string, url: string) {
  for (let slot = 1; ; slot += 1) {
    const at = slot === 1 ? key : `${key}.${slot}`
    if (state[at] === url) return
    if (state[at] === undefined) {
      state[at] = url
      return
    }
  }
}

/** The label change that makes a root's state labels `state`, or null when they already are. */
export function stateChange(current: Labels, state: Labels) {
  const set = Object.fromEntries(Object.entries(state).filter(([key, value]) => current[key] !== value))
  const unset = Object.keys(current).filter((key) => isStateLabel(key) && !(key in state))
  return Object.keys(set).length === 0 && unset.length === 0 ? null : { set, unset }
}
