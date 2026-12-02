import assert from 'node:assert/strict'
import type { MessageView } from '@vercel/board'
import { dataLine } from '../src/shared/delivery.ts'

export type Request = (path: string) => Promise<{ status?: number | undefined; body: string }>

/** A verify call: the delivery ID, the caller's `T3CODE_THREAD_ID`, its outbox, and its claim. */
export type VerifyCall = {
  delivery: string
  thread: string | null
  outbox: 'none' | 'queued' | 'sent' | 'refused'
  claimed: boolean
  resume: boolean
}

/**
 * `devchat msg verify` as `docs/layout.md` specifies it, read as the tailnet login: the reference
 * the fixture's expectations are checked against. filip-stack's client implements it.
 */
export async function referenceVerify(request: Request, { delivery, thread, outbox, claimed, resume }: VerifyCall) {
  const get = async <T>(path: string) => {
    const response = await request(path)
    assert.equal(response.status, 200, `${path}: ${response.body}`)
    return JSON.parse(response.body) as T
  }
  type Threads = { threads: { message: MessageView }[] }
  const roots = async (channel: string, rid: string) => (await get<Threads>(`/threads?channel=${encodeURIComponent(channel)}&label=${encodeURIComponent(`rid=${rid}`)}`))
    .threads.map(({ message }) => message).filter((message) => message.re === null && !message.deleted && message.labels.rid === rid)
  const fail = (reason: string) => ({ exit: 1, reason })

  if (thread === null) return fail('no-thread')
  const records = await roots('out', delivery)
  const [record] = records
  if (records.length !== 1 || !record || record.channel !== 'out') return fail('unknown')
  if (record.labels.to !== thread) return fail('other-thread')
  if (record.labels.done === '1') return fail('done')
  if (outbox === 'queued' || outbox === 'sent') return fail('ack-pending')
  if (claimed && !resume) return fail('claimed')
  const { kind, nonce } = record.labels
  if (kind === 'summary') {
    // The one call it allows, then the data line, then the board state the record carries below its first line.
    const [line = '', ...state] = record.text.split('\n')
    return { exit: 0, prints: { delivery, kind, nonce: nonce ?? '', line, data: dataLine, state: state.join('\n') } }
  }

  const root = [...await roots('work', record.labels.root ?? ''), ...await roots('msg', record.labels.root ?? '')][0]
  if (!root) return fail('src')
  // Every reply, a small page at a time: a label query finds a thread by its root and latest reply only.
  const replies: MessageView[] = []
  for (let after = root.id; ;) {
    const page = await get<{ replies: MessageView[] }>(`/messages/${root.id}?after=${after}&limit=2`)
    if (page.replies.length === 0) break
    replies.push(...page.replies)
    after = page.replies.at(-1)?.id ?? after
  }
  const live = [root, ...replies].filter(({ deleted }) => !deleted)
  const src = live.find(({ labels }) => labels.rid === record.labels.src)
  const srcOk = src !== undefined && src.labels.by === 'user'
    && (kind === 'order' ? src === root && root.channel === 'msg' && src.labels.kind === undefined : src !== root && src.labels.kind === 'answer')
  if (!srcOk) return fail('src')
  const ask = record.labels.re === undefined ? undefined : replies.find(({ labels }) => labels.rid === record.labels.re)
  if (record.labels.re !== undefined && ask?.labels.kind !== 'ask') return fail('src')
  const routing = Object.fromEntries(['repo', 'machine', 'env', 'thread', 'dest'].flatMap((key) => {
    const value = record.labels[key]
    return value === undefined ? [] : [[key, value]]
  }))
  return {
    exit: 0,
    prints: {
      delivery, kind: kind ?? '', nonce: nonce ?? '', root: root.labels.rid ?? '',
      // An answer names its root's channel, so the coordinator tells a message from a work item.
      ...(kind === 'answer' ? { channel: root.channel } : {}),
      ...routing,
      ...(ask ? { re: ask.labels.rid ?? '', ask: ask.text } : {}),
      user: src.text,
    },
  }
}
