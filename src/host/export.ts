import type { Board, MessageView } from '@vercel/board'
import { readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { channels, deliveryId, rid as ridSchema } from '../shared/layout.ts'

const exportsKept = 14
const exportName = /^devchat-\d{8}T\d{6}Z\.json$/

/** The export files beyond the newest `keep`, oldest first. Names sort by time. */
export function exportsToPrune(names: readonly string[], keep = exportsKept) {
  const ours = names.filter((name) => exportName.test(name)).sort()
  return ours.slice(0, Math.max(0, ours.length - keep))
}

/**
 * A post's export key: its `rid`, or for a delivery record in `out` `out:<delivery id>`, its client
 * ID, since a record's `rid` is the delivery ID, which is the delivered message's own `rid` (§13).
 * Undefined for a post without a well-formed one. Neither form starts with `#`, so a key cannot
 * collide with a Board ID key; Board itself accepts any label value.
 */
function recordKey({ channel, labels }: MessageView) {
  if (channel !== channels.out) return ridSchema.safeParse(labels.rid).data
  const id = deliveryId.safeParse(labels.rid).data
  return id === undefined ? undefined : `out:${id}`
}

/**
 * Every post on the board, keyed by `recordKey`; a post without a well-formed key (an intent, a
 * marker) by its Board ID, as `#<id>`. A Map, so a key such as `__proto__` is data. A second post with a `rid` already seen
 * is kept under its Board ID and listed in `duplicates`: an export loses nothing. A delivery record
 * always keeps `out:<delivery id>`: a post whose `rid` is that same text, read before or after it,
 * moves to its Board ID instead.
 */
async function readAll(handle: Board) {
  const records = new Map<string, MessageView>()
  const duplicates: { rid: string; id: string }[] = []
  let channelsAfter: string | undefined
  do {
    const page = await handle.channels(channelsAfter === undefined ? {} : { after: channelsAfter })
    for (const { path } of page.channels) {
      let after: string | undefined
      while (true) {
        const { messages } = await handle.channel(path).messages({ limit: 500, ...(after === undefined ? {} : { after }) })
        const last = messages.at(-1)
        if (!last) break
        for (const message of messages) {
          const key = recordKey(message)
          const held = key === undefined ? undefined : records.get(key)
          if (key !== undefined && held && message.channel === channels.out && held.channel !== channels.out) {
            // The delivery record takes its key back; the post that held it moves to its Board ID.
            duplicates.push({ rid: key, id: held.id })
            records.set(`#${held.id}`, held)
            records.set(key, message)
            continue
          }
          if (key !== undefined && held) duplicates.push({ rid: key, id: message.id })
          records.set(key === undefined || held ? `#${message.id}` : key, message)
        }
        after = last.id
      }
    }
    channelsAfter = page.next ?? undefined
  } while (channelsAfter !== undefined)
  return { records, duplicates }
}

/** Writes every channel's posts as JSON keyed by `rid` (`out:<delivery id>` in `out`) to `dir`, then keeps the newest 14 files. */
export async function exportBoard(handle: Board, dir: string, now = new Date()) {
  const { records, duplicates } = await readAll(handle)
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const file = join(dir, `devchat-${stamp}.json`)
  // Object.fromEntries defines each key as an own property, `__proto__` included.
  const document = { exportedAt: now.toISOString(), records: Object.fromEntries(records), duplicates }
  await writeFile(`${file}.tmp`, JSON.stringify(document, null, 2), { mode: 0o600 })
  await rename(`${file}.tmp`, file)
  const pruned = exportsToPrune(await readdir(dir))
  await Promise.all(pruned.map((name) => rm(join(dir, name))))
  return { file, records: records.size, duplicates: duplicates.length, pruned }
}
