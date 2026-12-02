import { constants } from 'node:fs'
import { open, rename, rm, writeFile } from 'node:fs/promises'

/**
 * A file in the app's state directory that holds a secret (`push.json`, `t3.json`), or null when there
 * is none. It must be a regular file only its owner can read or write: O_NOFOLLOW refuses a symlink, as
 * `readShellFile` does, and O_NONBLOCK keeps a named pipe with no writer from blocking the open before
 * the type check. A refusal throws fixed text that names the file and none of its content.
 */
export async function readPrivateFile(file: string): Promise<string | null> {
  const refused = new Error(`${file} must be a regular file of mode 600, not a link: fix or remove it`)
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stats = await handle.stat()
      if (!stats.isFile() || (stats.mode & 0o7777) !== 0o600) throw refused
      return await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') throw refused
    throw error
  }
}

/**
 * Writes `text` as a new file, mode 600, then renames it into place, so a reader sees the old file or
 * the new one. A write or rename that fails takes its temporary file with it: it holds the secret too.
 */
export async function writePrivateFile(file: string, text: string) {
  const temporary = `${file}.tmp`
  await rm(temporary, { force: true })
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}
