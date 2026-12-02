// The authority file (spec §6): `<state>/authority.json`, the guidance records the user confirmed
// on this machine with an exact `confirm fg:<rid>` prompt. Only the hook adds an entry, and only
// `devchat guide unconfirm` removes one; nothing sends the file anywhere. The hook prints
// `[confirmed]` on a record's line only when `isConfirmed` holds. Node builtins only, and small on
// purpose: this file is the authority decision.

import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const authorityPath = (stateDir) => join(stateDir, 'authority.json')
const maxAuthorityBytes = 1024 * 1024
const entryFields = ['rid', 'textHash', 'act', 'at']
const malformed = 'authority.json on this machine is not in the shape devchat reads: fix or remove it'

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const hasExactly = (value, fields) => Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key))
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)

// An entry: a record rid, the SHA-256 of its exact text, its `act` label, and when it was confirmed.
const isEntry = (entry) => isObject(entry) && hasExactly(entry, entryFields)
  && matches(/^g-[0-9a-f]{32}$/u, entry.rid) && matches(/^[0-9a-f]{64}$/u, entry.textHash)
  && matches(/^[1-9][0-9]{0,8}$/u, entry.act) && typeof entry.at === 'string'

const isAuthority = (value) => isObject(value) && hasExactly(value, ['schema', 'entries']) && value.schema === 1
  && Array.isArray(value.entries) && value.entries.every(isEntry)
  && new Set(value.entries.map(({ rid }) => rid)).size === value.entries.length

/**
 * Reads `authority.json` through one descriptor that follows no symbolic link and reads at most
 * 1 MiB. Returns `{ entries }`, empty when the file is missing, or `{ problem }` when it is not
 * exactly the shape above: such a file confirms nothing, and no write replaces it.
 */
export const readAuthority = (stateDir) => {
  let descriptor
  try {
    descriptor = openSync(authorityPath(stateDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    return error.code === 'ENOENT' ? { entries: [] } : { problem: malformed }
  }
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.size > maxAuthorityBytes) return { problem: malformed }
    const authority = JSON.parse(readFileSync(descriptor, 'utf8'))
    return isAuthority(authority) ? { entries: authority.entries } : { problem: malformed }
  } catch {
    return { problem: malformed }
  } finally {
    closeSync(descriptor)
  }
}

/** The SHA-256 of a record's exact text as UTF-8: an edit that keeps the rid still breaks the match. */
const textHashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * Whether `record` carries `[confirmed]`: it is active, and an entry the user made on this machine
 * names its rid, its current `act`, and the hash of its current text. A lifecycle write raises
 * `act`, so a retire, an undo, or a supersede on any device ends the match.
 */
export const isConfirmed = ({ record, entries }) => {
  const entry = entries.find(({ rid }) => rid === record.rid)
  return record.labels.state === 'active' && entry !== undefined
    && entry.act === record.labels.act && entry.textHash === textHashOf(record.text)
}

// One write: a new file in the state directory, mode 600, renamed over the old one, so a reader
// never sees half a file and a planted symbolic link is replaced, not followed. No lock: the only
// adder is a prompt the user types, and the last write wins.
const writeAuthority = ({ stateDir, entries }) => {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const path = authorityPath(stateDir)
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ schema: 1, entries }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  renameSync(temporary, path)
}

/** Confirms `record` as it is now, replacing any older entry for its rid. `entries` are what `readAuthority` returned. */
export const confirmEntry = ({ stateDir, entries, record, now = new Date() }) => writeAuthority({
  stateDir,
  entries: [
    ...entries.filter(({ rid }) => rid !== record.rid),
    { rid: record.rid, textHash: textHashOf(record.text), act: record.labels.act, at: now.toISOString() },
  ],
})

/** Drops the entry for `rid`. `entries` are what `readAuthority` returned. */
export const removeEntry = ({ stateDir, entries, rid }) => writeAuthority({ stateDir, entries: entries.filter((entry) => entry.rid !== rid) })
