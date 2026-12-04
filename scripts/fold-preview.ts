import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { foldState, isStateLabel } from '../src/server/fold.ts'
import { channels } from '../src/shared/layout.ts'

const exportedPost = z.object({
  id: z.string().regex(/^\d+$/),
  channel: z.string(),
  re: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  deleted: z.boolean(),
})
const exportedBoard = z.object({ records: z.record(z.string(), exportedPost) })
type Post = z.infer<typeof exportedPost>

/** Compare the export's stored labels to what the current writer would project, without writing. */
export function previewFold(document: unknown) {
  const { records } = exportedBoard.parse(document)
  const roots: Post[] = []
  const replies = new Map<string, Post[]>()
  for (const post of Object.values(records)) {
    if (post.deleted || ![channels.work, channels.todos, channels.msg].some((channel) => channel === post.channel)) continue
    if (post.re === null) roots.push(post)
    else {
      const thread = replies.get(post.re) ?? []
      thread.push(post)
      replies.set(post.re, thread)
    }
  }
  return roots.sort(byLogOrder).map(({ id, channel, labels }) => {
    const before = Object.fromEntries(Object.entries(labels).filter(([key]) => isStateLabel(key)))
    const posts = (replies.get(id) ?? []).sort(byLogOrder).map(({ labels }) => labels)
    const after = foldState({ channel, root: labels, replies: posts })
    return { rid: labels.rid ?? `#${id}`, channel, before, after }
  }).filter(({ before, after }) => Object.keys(before).length !== Object.keys(after).length
    || Object.entries(after).some(([key, value]) => before[key] !== value))
}

function byLogOrder(a: Post, b: Post) {
  return a.id.length - b.id.length || a.id.localeCompare(b.id)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , filename, ...extra] = process.argv
  if (!filename || extra.length) {
    console.error('usage: node scripts/fold-preview.ts <devchat export.json>')
    process.exitCode = 1
  } else {
    const changed = previewFold(JSON.parse(await readFile(filename, 'utf8')))
    console.log(JSON.stringify(changed, null, 2))
  }
}
