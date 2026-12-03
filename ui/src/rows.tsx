import type { ReactNode } from 'react'
import type { Message, ThreadSummary } from './api.ts'
import { Delivery } from './delivery.tsx'
import { byOf, channelName, originLine, postAuthor, readableName, replyCount, showsOrigin, title, when } from './format.ts'
import { MessageMarkdown } from './markdown.tsx'
import { MessageRow, type RowStatus, type StreamItem } from './message.tsx'

/** How a list shows a thread: which post stands for it, and what its links line says. */
export type RowMode = 'needs-you' | 'answered' | 'search' | 'messages'

type ThreadItemOptions = {
  summary: ThreadSummary
  mode: RowMode
  repos: string[]
  /** The link that opens this thread in the pane, in the current view. */
  href: string
  current: boolean
  actions?: ReactNode
}

const resolution = (last: Message | null) => (last && (last.labels.kind === 'done' || last.labels.kind === 'drop') ? last : null)

/** The tag a root's state gives its row: the Needs you tag, or, for a resolved root, who resolved it. */
function rootStatus({ message, last }: ThreadSummary): RowStatus | undefined {
  const { status, ask } = message.labels
  if (status === 'done' || status === 'dropped') {
    const by = resolution(last)?.labels.by
    return { kind: status === 'done' ? 'resolved' : 'dropped', ...(by ? { by } : {}) }
  }
  if (ask === 'open' && status === 'blocked') return { kind: 'blocked' }
  return undefined
}

/**
 * One thread as a message row in a list. In Needs you the row is the post `turn` names: the agent's
 * question, or under "You answered" the user's answer; elsewhere it is the root.
 */
export function threadItem({ summary, mode, repos, href, current, actions }: ThreadItemOptions): StreamItem {
  const { message: root, last, replies } = summary
  const shown = mode === 'needs-you' || mode === 'answered' ? summary.turn ?? root : root
  const status = mode === 'answered' ? undefined : rootStatus(summary)
  const resolvedBy = mode === 'search' ? resolution(last) : null
  const linkText = shown === root ? replyCount(replies) : title(root.text)
  return {
    key: root.id,
    // Grouped by the name shown: two roots by one profile from different threads each keep their header.
    by: postAuthor(shown, root),
    at: shown.createdAt,
    status,
    row: (cont) => (
      <MessageRow key={root.id} by={byOf(shown)} name={postAuthor(shown, root)} at={shown.createdAt} cont={cont} current={current} status={status}>
        <MessageMarkdown text={shown.text} />
        <p className="msg-links">
          {!actions && <a href={href}>{linkText}</a>}
          {mode === 'messages' ? <Delivery message={root} /> : <span>{channelName(root.labels.repo, repos)}</span>}
          {/* A root's origin is its author; a reply shown for its thread names the root's origin here. */}
          {shown !== root && showsOrigin(root) && <span>{originLine(root.labels)}</span>}
          {root.labels.ask === 'answered' && !resolvedBy && <span>Waiting for the agent</span>}
          {resolvedBy && (
            <span>{resolvedBy.labels.kind === 'done' ? 'Resolved' : 'Dropped'} <time dateTime={resolvedBy.createdAt}>{when(resolvedBy.createdAt)}</time></span>
          )}
        </p>
        {actions}
      </MessageRow>
    ),
  }
}

/** Oldest first, as a conversation reads. */
export const byTime = (a: StreamItem, b: StreamItem) => a.at.localeCompare(b.at)

/** A channel list item opens its thread; its full text stays in the link even when it is cut at three lines. */
export function ChannelRow({ summary, href, current }: Pick<ThreadItemOptions, 'summary' | 'href' | 'current'>) {
  const { message: root, last } = summary
  const status = rootStatus(summary)
  const resolvedBy = resolution(last)
  const at = resolvedBy?.createdAt ?? root.createdAt
  const label = status?.kind === 'blocked' ? 'Blocked on you'
    : status ? `${status.kind === 'resolved' ? 'Resolved' : 'Dropped'}${status.by ? ` by ${readableName(status.by, root.labels.machine)}` : ''}`
    : root.labels.ask === 'answered' ? 'Waiting for the agent' : ''
  return (
    <li aria-current={current ? 'true' : undefined}>
      {root.channel === 'todos' && status?.kind !== 'resolved' && status?.kind !== 'dropped' && <span className="row-check" aria-hidden="true" />}
      <a className="row-text wrap" href={href}>{root.text}</a>
      {/* A second, muted line under the text; the link's name stays the item's text alone. */}
      <span className="row-origin">{originLine(root.labels)}</span>
      <span className="row-meta">{label && <><span>{label}</span><span className="row-time-sep"> · </span></>}<time dateTime={at}>{when(at)}</time></span>
    </li>
  )
}
