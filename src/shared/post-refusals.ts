import type { RefusalReason } from './layout.ts'

export const userWriteRefusals = ['repo', 'root', 're', 'invalid', 'conflict', 'stale', 'unresolved', 'resolved', 'guard', 'attached', 'starting'] as const
export type UserWriteRefusal = typeof userWriteRefusals[number]

export const launchRefusalReasons = ['machine', 'model', 'repo', 'project', 'offline', 'link-expired', 't3'] as const
export type LaunchRefusalReason = typeof launchRefusalReasons[number]

type PostRefusal = RefusalReason | UserWriteRefusal | LaunchRefusalReason | 'delivery'

/** HTTP status and fixed copy for post refusals. Intent-only decisions are tool results over HTTP 200. */
export const postRefusals = {
  reply: [200, 'Post an intent at the top level.'],
  json: [200, 'The intent is not valid JSON.'],
  deferred: [200, 'Update the board host to accept this intent.'],
  rid: [200, 'That ID is already taken.'],
  profile: [200, 'This profile cannot make that write.'],
  pr: [200, 'Use a GitHub pull request URL.'],
  pending: [200, 'Answer the pending reply before resolving this item.'],
  ack: [200, 'The delivery receipt does not match.'],
  update: [200, 'Update devchat to file new items.'],
  guard: [422, "That text can't go on the board."],
  repo: [400, "That repo isn't on the allowlist."],
  root: [404, 'This item is no longer on the board.'],
  re: [400, 'The question changed. Read the current question before replying.'],
  invalid: [400, 'The board refused this write.'],
  conflict: [409, 'That request ID is already in use. Check the item before trying again.'],
  attached: [409, 'This item already has a thread.'],
  starting: [409, 'A start is already in flight.'],
  resolved: [409, 'Reopen it first.'],
  unresolved: [409, 'This item is already open.'],
  stale: [409, 'Someone edited this. Reload the current text before saving again.'],
  delivery: [409, 'This delivery is no longer waiting.'],
  machine: [400, 'Choose a machine from the host’s machine map.'],
  model: [400, 'Choose a model the host offers.'],
  project: [409, 'Choose a project from the machine’s current list.'],
  offline: [409, 'The machine is offline.'],
  'link-expired': [409, 'The link to the machine expired.'],
  t3: [503, 'T3 did not answer.'],
} as const satisfies Record<PostRefusal, readonly [number, string]>

export function isPostRefusal(reason: string): reason is PostRefusal {
  return Object.hasOwn(postRefusals, reason)
}
