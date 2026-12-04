import { Button } from '@ui-sdk/react/button'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@ui-sdk/react/menu'
import { useContext, useEffect, useId, useRef, useState } from 'react'
import { attachmentOf, currentText, groupOf, itemParts, itemRevisions } from '../../src/shared/items.ts'
import { AnswerActions } from './answer-actions.tsx'
import { newRid, readThread, type Message, type Thread } from './api.ts'
import { Composer } from './composer.tsx'
import { useComposerState } from './composer-store.ts'
import { DeliveriesInView, DeliveryLine, isLaunchReply, isLaunchRoot, launchFailure } from './delivery.tsx'
import { attachedName, byOf, originLine, readableName, waitingForAgent, when } from './format.ts'
import { Icon } from './icons.tsx'
import { EditItem } from './item-forms.tsx'
import { useItemWrite } from './item-write.ts'
import { MessageMarkdown } from './markdown.tsx'
import { copyText, ThreadRefs } from './refs.tsx'
import { launchStoreKey, openSendWork, submitItemStart } from './send-work.tsx'

const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })
const shortDate = ({ createdAt }: Message) => date.format(new Date(createdAt))

type ItemPaneProps = {
  rid: string
  thread: Thread | null | undefined
  readAt: number
  offline: boolean
  /** Names the list Back returns to, such as "In progress". */
  backLabel: string
  onClose: () => void
  onSaved: (announcement: string) => Promise<void>
}

export function ItemPane({ rid, thread, readAt, offline, backLabel, onClose, onSaved }: ItemPaneProps) {
  const id = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  const composer = useRef<HTMLDivElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const [editing, setEditing] = useState(false)
  const [notice, setNotice] = useState('')
  const { pending, busy, status, save } = useItemWrite(`item-action:${rid}`)
  const start = useComposerState(launchStoreKey(rid))
  const { states } = useContext(DeliveriesInView)
  const locked = offline || busy || pending !== null || (status.status === 'saved' && readAt <= status.stamp)
  const loaded = thread?.root.channel === 'work'
  useEffect(() => heading.current?.focus(), [rid, loaded])

  async function act(kind?: 'start' | 'reopen' | 'done') {
    const actual = pending?.body.kind ?? kind
    if (await save(kind ? { kind, root: rid } : undefined)) {
      heading.current?.focus()
      await onSaved(actual === 'done' ? 'Item done' : actual === 'reopen' ? 'Item reopened' : 'Item in progress')
    }
  }

  if (!thread || !loaded) return (
    <aside className="item-pane" aria-labelledby={id}>
      <h2 id={id} ref={heading} tabIndex={-1}>{thread === undefined ? 'Loading item…' : 'Item unavailable'}</h2>
      <Button data-variant="secondary" onClick={onClose}>Back</Button>
    </aside>
  )

  const { root } = thread
  const replies = thread.replies.filter(({ deleted }) => !deleted)
  const labels = root.labels
  const group = groupOf(labels)
  const done = group === 'done'
  const attached = attachmentOf(labels)
  const machine = attachedName(labels)
  const turn = replies.find(({ labels: reply }) => reply.rid === labels.turn)
  const question = labels.ask === 'open' && turn?.labels.kind === 'ask' && turn.labels.rid
    ? { rid: turn.labels.rid, text: turn.text }
    : undefined
  const questionFrom = question && turn ? readableName(byOf(turn), attached?.machine ?? labels.machine) : null
  const delivered = waitingForAgent(root, turn)
  const closed = replies.filter(({ labels }) => labels.kind === 'done' || labels.kind === 'drop').at(-1)
  const legacyLaunch = !done && !question && isLaunchRoot(root) && !attached
  const request = replies.filter(isLaunchReply).at(-1)
  const startingNow = start.status.status === 'saved' && readAt <= start.status.stamp ? start.lastLaunch : undefined
  const launchMachine = startingNow?.machine ?? request?.labels.machine ?? 'The machine'
  const launchProject = request?.labels.repo?.split('/').at(-1)
  const launchState = request && !request.labels.fwd ? states[request.labels.rid ?? ''] : undefined
  const dispatchFailure = launchFailure(launchState, launchMachine)
  const launching = !attached && (startingNow !== undefined || (request !== undefined && !request.labels.fwd && !dispatchFailure))
  const failed = !launching && start.status.status === 'error' ? start.status.message : dispatchFailure
  const starting = 'Starting on ' + launchMachine + (launchProject ? ' · ' + launchProject : '') + ' …'
  const canStart = !done && !attached && !legacyLaunch && (group === 'planned' || Boolean(failed))
  const sentence = done ? (closed ? `Done ${shortDate(closed)}.` : 'Done.')
    : questionFrom ? `${questionFrom} asked you a question.`
    : machine ? delivered ? `Waiting for ${machine}.` : `In progress on ${machine}.`
    : failed ? 'Could not start: ' + failed
    : launching ? starting
    : group === 'planned' ? 'Planned.' : 'In progress, no thread attached.'
  const revision = currentText(thread)
  const { name, body } = itemParts(revision.text)
  const history = itemRevisions(thread)
  const conversation = replies.filter(({ labels }) => labels.kind !== 'edit' && labels.kind !== 'react')
  const messages = !done && Boolean(question || (attached && group !== 'planned'))
  const composerLabel = question ? `Reply to ${questionFrom}` : messages ? `Message ${machine}` : 'Add a note'

  function pickDestination(button: HTMLElement) {
    openSendWork({ item: rid, repo: labels.repo, anchor: button, fallbackFocus: heading.current })
  }

  async function startWork(button: HTMLElement) {
    const retry = start.status.status === 'error' && (start.status.refused === 'offline' || start.pending !== null)
    if (retry && start.lastLaunch) {
      const body = start.pending ? start.lastLaunch : { ...start.lastLaunch, rid: newRid() }
      if (await submitItemStart(body)) {
        heading.current?.focus()
        await onSaved('Starting on ' + body.machine)
      } else {
        button.focus()
      }
      return
    }
    pickDestination(button)
  }

  return (
    <aside className="item-pane" aria-labelledby={id}>
      <div className="item-pane-scroll">
        <header className="item-pane-nav">
          <Button data-variant="ghost" onClick={onClose}>‹ {backLabel}</Button>
          <Menu onAction={(action) => {
            if (action === 'edit') setEditing(true)
            if (action === 'destination' && menuButton.current) pickDestination(menuButton.current)
            if (action === 'start' || action === 'reopen') void act(action)
            if (action === 'copy') void copyText(rid).then((copied) => setNotice(copied ? 'Copied item ID' : `Item ID: ${rid}`))
          }}>
            <MenuTrigger ref={menuButton} aria-label="More actions" disabled={busy}><Icon name="more" /></MenuTrigger>
            <MenuContent side="bottom" align="end">
              <MenuItem value="edit" disabled={locked}>Edit</MenuItem>
              {canStart && failed && !start.pending && <MenuItem value="destination" disabled={locked}>Change destination</MenuItem>}
              {group === 'planned' && <MenuItem value="start" disabled={locked || launching}>Mark in progress</MenuItem>}
              {done && <MenuItem value="reopen" disabled={locked}>Reopen</MenuItem>}
              <MenuItem value="copy">Copy ID</MenuItem>
            </MenuContent>
          </Menu>
        </header>
        <div className="item-pane-content">
          <h2 id={id} ref={heading} tabIndex={-1}>{name}</h2>
          <div className="item-status-row">
            {legacyLaunch ? <DeliveryLine message={root} /> : <p className="item-sentence" data-group={group} data-question={questionFrom ? '' : undefined}>{sentence}</p>}
            {question && !done ? <Button onClick={() => composer.current?.querySelector<HTMLElement>('[role="textbox"]')?.focus()}>Reply</Button>
              : canStart && (!launching || start.pending) ? <Button onClick={(event) => void startWork(event.currentTarget)}
                disabled={locked || start.status.status === 'busy'}>{failed ? 'Retry' : 'Start work'}</Button>
              : !done && !legacyLaunch && !launching && group !== 'planned' && <Button onClick={() => void act('done')} disabled={locked}>Done</Button>}
          </div>
          <p className={notice ? 'item-meta' : 'sr-only'} role="status">{notice}</p>
          {status.status === 'error' && <div role="alert">
            <p>{status.message}</p>
            {pending && <Button data-variant="secondary" disabled={offline} onClick={() => void act()}>Retry</Button>}
          </div>}
          <ThreadRefs root={root} />
          {body && <div className="msg-body item-prose"><MessageMarkdown text={body} /></div>}
          {history.length > 1 && <details className="item-history">
            <summary>Edited {shortDate(revision)}</summary>
            <ol>{history.slice(0, -1).reverse().map((old) => <li key={old.id}>
              <time dateTime={old.createdAt}>{when(old.createdAt)}</time>
              <div className="msg-body"><MessageMarkdown text={old.text} /></div>
            </li>)}</ol>
          </details>}
          {conversation.length > 0 && <section className="item-conversation" aria-label="Conversation">
            <ol>{conversation.map((reply) => {
              const activeQuestion = reply.labels.rid === question?.rid
              return <li key={reply.id} className={activeQuestion ? 'item-question' : undefined}>
                <p className="item-meta"><strong>{isLaunchReply(reply) ? 'You → ' + originLine({ ...reply.labels, thread: reply.labels.fwd })
                  : readableName(byOf(reply), attached?.machine ?? labels.machine)}</strong>
                  <time dateTime={reply.createdAt}>{when(reply.createdAt)}</time></p>
                {!isLaunchReply(reply) && <div className="msg-body"><MessageMarkdown text={reply.text} /></div>}
                {activeQuestion && question && !done && <AnswerActions root={rid} question={question.rid} text={question.text}
                  nameQuestion={false} offline={offline} onAnswered={() => { heading.current?.focus(); void onSaved('Answered') }} />}
                {reply.labels.kind === 'comment' && reply.labels.by === 'user'
                  ? <p className="msg-links">Saved.</p> : <DeliveryLine message={reply} root={root} />}
              </li>
            })}</ol>
          </section>}
        </div>
      </div>
      <div className="item-pane-foot" ref={composer}>
        <Composer storeKey={`item:${rid}:${messages ? 'message' : 'note'}`} label={composerLabel} offline={offline}
          question={done ? undefined : question} onSaved={() => onSaved('Saved to the board')}
          toDraft={(text, re) => messages ? { kind: 'answer', item: 1, root: rid, text, ...(re ? { re } : {}) } : { kind: 'comment', root: rid, text }} />
      </div>
      {editing && <EditItem root={rid} base={revision.labels.rid ?? rid} text={revision.text} offline={offline}
        onSaved={() => onSaved('Item edited')} onClose={() => { setEditing(false); menuButton.current?.focus() }} reload={async () => {
          const fresh = await readThread(rid)
          if (!fresh) throw new Error('Item unavailable')
          const revision = currentText(fresh)
          return { text: revision.text, base: revision.labels.rid ?? rid }
        }} />}
    </aside>
  )
}
