export const itemGroups = ['planned', 'in-progress', 'blocked', 'done'] as const
export type ItemGroup = typeof itemGroups[number]

/** The group of a work root, from its folded labels. Open questions also appear in Needs you. */
export function groupOf(labels: Readonly<Record<string, string>>): ItemGroup {
  if (labels.status === 'done' || labels.status === 'dropped') return 'done'
  if (labels.status === 'blocked' && labels.ask === 'open') return 'blocked'
  return labels.stage === 'started' ? 'in-progress' : 'planned'
}
