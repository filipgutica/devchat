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
