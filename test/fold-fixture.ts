import { readFileSync } from 'node:fs'
import { z } from 'zod'

import { itemGroups } from '../src/shared/items.ts'

const labels = z.record(z.string(), z.string())

/** `fixtures/fold.json`, the fold contract shared with filip-stack (docs/layout.md). */
export const foldFixture = z.array(z.object({
  name: z.string(),
  channel: z.enum(['todos', 'work', 'msg']),
  steps: z.array(z.object({ post: z.object({ text: z.string(), labels }), rootLabels: labels, group: z.enum(itemGroups).optional(), refused: z.literal('unresolved').optional() })).min(1),
})).parse(JSON.parse(readFileSync(new URL('../fixtures/fold.json', import.meta.url), 'utf8')))
