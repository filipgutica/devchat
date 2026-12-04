export const isUiNamespace = (value: string) => /^ui-/i.test(value)

/** Labels of a Start work reply, written only by the UI route. */
export function isItemLaunch(labels: Readonly<Record<string, string>>) {
  return labels.kind === 'launch' && labels.by === 'user' && labels.rid !== undefined && isUiNamespace(labels.rid)
}

export const attachmentFields = ['machine', 'env', 'thread', 'harness', 'title'] as const

/** An item's attached thread. Legacy roots recorded the thread on the root itself. */
export function attachmentOf(labels: Readonly<Record<string, string | undefined>>) {
  if (labels.att !== undefined) {
    const { att: rid, 'att.thread': thread, 'att.env': env, 'att.machine': machine, 'att.harness': harness, 'att.title': title } = labels
    return thread === undefined ? null : { rid, thread, env, machine, harness, title }
  }
  const { thread, env, machine, harness, title } = labels
  return thread === undefined || labels.item === '1' ? null : { rid: undefined, thread, env, machine, harness, title }
}

export const itemGroups = ['planned', 'in-progress', 'blocked', 'done'] as const
export type ItemGroup = typeof itemGroups[number]

/** The group of a work root, from its folded labels. Open questions also appear in Needs you. */
export function groupOf(labels: Readonly<Record<string, string>>): ItemGroup {
  if (labels.status === 'done' || labels.status === 'dropped') return 'done'
  if (labels.status === 'blocked' && labels.ask === 'open') return 'blocked'
  return labels.stage === 'started' ? 'in-progress' : 'planned'
}

/** Clean and cut a Board label at 256 UTF-16 units, between code points. */
export function boundedLabel(text: string, accepts = (_value: string) => true) {
  const clean = Array.from(text.replace(/\p{Cc}/gu, ' '))
    .filter((point) => !/^[\uD800-\uDFFF]$/.test(point))
    .join('').replace(/\s+/gu, ' ').trim()
  let cut = ''
  for (const point of clean) {
    if (cut.length + point.length > 256) break
    cut += point
  }
  cut = cut.trimEnd()
  return cut && accepts(clean) && accepts(cut) ? cut : null
}

/** The title and Markdown details from the first non-blank line onward. */
export function itemParts(text: string) {
  const trimmed = text.trimStart()
  const end = trimmed.indexOf('\n')
  const title = end === -1 ? trimmed : trimmed.slice(0, end)
  return { name: boundedLabel(title) ?? 'Untitled', body: end === -1 ? '' : trimmed.slice(end + 1).replace(/^(?:[^\S\n]*\n)+/u, '') }
}

type Revision = { text: string; labels: Readonly<Record<string, string>>; deleted?: boolean }

/** Item revisions, oldest first. Deleted edits never supply text or a revision ID. */
export function itemRevisions<T extends Revision>({ root, replies }: { root: T; replies: readonly T[] }) {
  return [root, ...replies.filter(({ labels, deleted }) => !deleted && labels.kind === 'edit')]
}

export function currentText<T extends Revision>(thread: { root: T; replies: readonly T[] }): T {
  return itemRevisions(thread).at(-1) ?? thread.root
}
