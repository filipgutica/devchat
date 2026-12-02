import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { exportBoard, exportsToPrune } from '../src/host/export.ts'
import { createMemoryBoard } from '../src/testing/index.ts'

test('exportsToPrune keeps the newest 14 export files and ignores other files', () => {
  const names = Array.from({ length: 16 }, (_, day) => `devchat-202611${String(day + 1).padStart(2, '0')}T030000Z.json`)
  assert.deepEqual(exportsToPrune([...names, 'notes.txt', 'devchat-x.json'].reverse()), names.slice(0, 2))
})

test('exportBoard writes every post keyed by rid, private to the service account, and loses none', async (t) => {
  const { handle, close } = createMemoryBoard()
  const dir = await mkdtemp(join(tmpdir(), 'devchat-export-'))
  t.after(async () => {
    close()
    await rm(dir, { recursive: true, force: true })
  })
  const root = await handle.post('work', { text: 'Review.', labels: { rid: 'work-1' } })
  await handle.reply(root.id, { text: 'Done.', labels: { rid: 'note-1' } })
  const repeated = await handle.post('todos', { text: 'Same rid.', labels: { rid: 'work-1' } })
  const proto = await handle.post('todos', { text: 'Odd rid.', labels: { rid: '__proto__' } })
  const intent = await handle.post('inbox', { text: '{"v":1}' })
  // Board accepts any label value; a rid outside the layout rule, such as another post's fallback
  // key, is keyed by its own Board ID and never overwrites that post.
  const forged = await handle.post('todos', { text: 'Forged rid.', labels: { rid: `#${intent.id}` } })
  for (let day = 1; day <= 14; day += 1) await writeFile(join(dir, `devchat-202610${String(day).padStart(2, '0')}T030000Z.json`), '{}')

  const { file, records, duplicates, pruned } = await exportBoard(handle, dir, new Date('2026-11-27T03:00:00.000Z'))
  assert.equal(file, join(dir, 'devchat-20261127T030000Z.json'))
  assert.equal(records, 6)
  assert.equal(duplicates, 1)
  assert.deepEqual(pruned, ['devchat-20261001T030000Z.json'])
  assert.equal((await readdir(dir)).length, 14)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  const written = JSON.parse(await readFile(file, 'utf8'))
  // Whichever post with rid work-1 is read first keeps the rid; the other is kept by its Board ID.
  const first = written.records['work-1'].id
  const second = first === root.id ? repeated.id : root.id
  assert.deepEqual(Object.keys(written.records).sort(), [`#${intent.id}`, `#${second}`, `#${proto.id}`, `#${forged.id}`, 'note-1', 'work-1'].sort())
  assert.equal(written.records[`#${intent.id}`].id, intent.id)
  assert.equal(Object.getPrototypeOf(written.records), Object.prototype)
  assert.deepEqual(written.duplicates, [{ rid: 'work-1', id: second }])
})

test('exportBoard keys a delivery record as out:<delivery id>, beside the message it delivers', async (t) => {
  const { handle, close } = createMemoryBoard()
  const dir = await mkdtemp(join(tmpdir(), 'devchat-export-'))
  t.after(async () => {
    close()
    await rm(dir, { recursive: true, force: true })
  })
  await handle.post('msg', { text: 'Rerun the import.', labels: { rid: 'msg-1' } })
  await handle.post('out', { id: 'out:msg-1', text: 'devchat delivery.', labels: { rid: 'msg-1' } })
  await handle.post('out', { id: 'out:summary@2026-12-02', text: 'Post the morning summary.', labels: { rid: 'summary@2026-12-02' } })
  const { file, duplicates } = await exportBoard(handle, dir)
  assert.equal(duplicates, 0)
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).records).sort(), ['msg-1', 'out:msg-1', 'out:summary@2026-12-02'])
})

test('exportBoard keeps out:<delivery id> for the delivery record when a post\'s rid is the same text, read before or after it', async (t) => {
  const { handle, close } = createMemoryBoard()
  const dir = await mkdtemp(join(tmpdir(), 'devchat-export-'))
  t.after(async () => {
    close()
    await rm(dir, { recursive: true, force: true })
  })
  // An agent's rid may be any layout rid, `out:msg-1` among them; `msg` is read before `out`, `work` after.
  const before = await handle.post('msg', { text: 'Rid like a key.', labels: { rid: 'out:msg-1' } })
  const after = await handle.post('work', { text: 'Rid like a key.', labels: { rid: 'out:msg-2' } })
  await handle.post('msg', { text: 'Rerun the import.', labels: { rid: 'msg-1' } })
  await handle.post('msg', { text: 'And the export.', labels: { rid: 'msg-2' } })
  const one = await handle.post('out', { id: 'out:msg-1', text: 'devchat delivery.', labels: { rid: 'msg-1' } })
  const two = await handle.post('out', { id: 'out:msg-2', text: 'devchat delivery.', labels: { rid: 'msg-2' } })
  const { file } = await exportBoard(handle, dir)
  const written = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(written.records['out:msg-1'].id, one.id)
  assert.equal(written.records['out:msg-2'].id, two.id)
  assert.equal(written.records[`#${before.id}`].id, before.id)
  assert.equal(written.records[`#${after.id}`].id, after.id)
  assert.deepEqual(written.duplicates.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)),
    [{ rid: 'out:msg-1', id: before.id }, { rid: 'out:msg-2', id: after.id }].sort((a, b) => a.id.localeCompare(b.id)))
})
