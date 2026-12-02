import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readPrivateFile, writePrivateFile } from '../src/server/private-file.ts'

test('A write whose rename fails leaves no temporary file with the secret behind, and the next write works', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'devchat-private-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 't3.json')
  // A directory where the file goes, with something in it: the rename fails.
  await mkdir(file)
  await writeFile(join(file, 'keep'), '')
  await assert.rejects(writePrivateFile(file, '{"token":"secret"}'))
  assert.deepEqual(await readdir(dir), ['t3.json'], 'no t3.json.tmp')
  await rm(file, { recursive: true })
  await writePrivateFile(file, '{"token":"secret"}')
  assert.equal(await readPrivateFile(file), '{"token":"secret"}')
  assert.deepEqual(await readdir(dir), ['t3.json'])
})
