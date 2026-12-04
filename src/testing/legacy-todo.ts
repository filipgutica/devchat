import type { Board } from '@vercel/board'
import { withDigest } from '../server/writer.ts'
import type { Intent } from '../shared/layout.ts'

/** Seeds a todo already applied by the previous contract. Contract 5 refuses new todo intents. */
export function seedLegacyTodo({
  board, todo, env, verified = false,
}: {
  board: Board; todo: Extract<Intent, { kind: 'todo' }>; env?: string; verified?: boolean
}) {
  const { rid, text, by, repo, machine, thread, harness, work } = todo
  const labels = Object.fromEntries(Object.entries({
    rid, by, repo, machine, harness, status: 'open', work: work === 1 ? '1' : undefined,
    env, thread: verified ? thread : undefined, mv: verified ? '1' : undefined,
  }).filter((entry): entry is [string, string] => entry[1] !== undefined))
  return board.post('todos', { id: `app:${rid}`, ...withDigest({ text, labels }) })
}
