// devchat work lanes (spec §5, R3.3): the work guard and this machine's private term list. A work
// session, one that started or runs off the allowlist, may send a lane write only while the lanes
// are on, the term list is usable, and every string of the write passes both. The terms stay in
// this process's memory: nothing here returns a term, its line, or where it matched, so no request,
// log, error, or export can carry one. Node builtins only, so the client imports this module
// without a cycle.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** The term list's path: `terms.txt` beside the config file. */
export const termsPathFor = (configFile) => join(dirname(configFile), 'terms.txt')

const maxTermsBytes = 64 * 1024
const minTermLength = 3
// Runs of whitespace match as one space: a page that renders the text collapses them, so a term
// split by a tab or two spaces still reads whole there.
const normalized = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')

// One term per line, trimmed; a blank line or one that starts with `#` holds none. A term too
// short to match safely closes the lanes rather than being skipped: the user meant to block it.
const parseTerms = (bytes) => {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { closed: 'the term list is not UTF-8' }
  }
  const lines = text.split(/\r?\n/u).map((line) => normalized(line.trim()))
  const short = lines.findIndex((line) => line !== '' && !line.startsWith('#') && [...line].length < minTermLength)
  if (short !== -1) return { closed: `line ${short + 1} of the term list is under ${minTermLength} characters` }
  const terms = lines.filter((line) => line !== '' && !line.startsWith('#'))
  return terms.length > 0 ? { terms } : { closed: 'the term list is empty' }
}

// Why the file a descriptor holds is no term list to read, or null. Any group or other permission
// bit counts: the fix is `chmod 600`.
const fileProblem = (stat) => {
  if (!stat.isFile()) return 'the term list is not a regular file'
  if ((stat.mode & 0o077) !== 0) return 'the term list is readable by others: chmod 600 it'
  return stat.size > maxTermsBytes ? `the term list is larger than ${maxTermsBytes} bytes` : null
}

// Reads the list through one descriptor, as the outbox reads its files: it never follows a symbolic
// link or blocks on a FIFO. It never throws, so the hook, doctor, and export see a closed lane, not
// a crash.
const readTerms = (path) => {
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const problem = fileProblem(fstatSync(descriptor))
    return problem ? { closed: problem } : parseTerms(readFileSync(descriptor))
  } catch (error) {
    if (error.code === 'ENOENT') return { closed: 'no term list' }
    return { closed: error.code === 'ELOOP' ? 'the term list is not a regular file' : 'the term list is not readable' }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

/**
 * Opens the work lanes: `{ terms }`, the normalized term list, or `{ closed }`, a fixed reason that
 * holds no byte of the file. `lanes` is the config key; only `on` reads the list.
 */
export const openLanes = ({ lanes, path }) => (lanes === 'on' ? readTerms(path) : { closed: 'work lanes are off' })

// A token that names a file: one that starts at a root, a home, the current or parent directory,
// or a drive, with either separator; one with two or more separators; or one that ends in an
// extension after a separator. So `and/or`, `input/output`, and `24/7` pass. A leading `(` or
// quote and trailing punctuation are not part of the token.
const pathToken = /^(?:\/|\.{1,2}[\\/]|~[\\/]|[A-Za-z]:[\\/])\S|[\\/].*[\\/]|[\\/][^\\/]*\.[A-Za-z0-9]{1,8}$/u
const isPathToken = (token) => pathToken.test(token.replace(/^[("'[]+|[)"'\].,;:!?]+$/gu, ''))

const workPatterns = [
  { refuses: (text) => /\b[a-z][a-z0-9+.-]*:\/\/\S/iu.test(text), reason: 'URL' },
  { refuses: (text) => text.split(/\s+/u).some(isPathToken), reason: 'file path' },
  { refuses: (text) => text.includes('`'), reason: 'code span' },
  { refuses: (text) => /\b[A-Z][A-Z0-9]{1,9}-\d+\b/u.test(text), reason: 'ticket key' },
]

/**
 * Returns the class of the work guard's refusal of `text`, or null. It runs after the general guard,
 * which keeps its own reasons. A false refusal is safe: the text stays on this machine.
 */
export const workGuardReason = (text) => workPatterns.find(({ refuses }) => refuses(text))?.reason ?? null

const termClass = "a term on this machine's private list"

/**
 * The class of the first check that refuses any of `strings`, or null: the general guard
 * (`guardReason`), the work guard, then the term list. A term match names only its class.
 */
export const laneTextRefusal = ({ strings, terms, guardReason }) => {
  for (const text of strings) {
    const reason = guardReason(text) ?? workGuardReason(text) ?? (terms.some((term) => normalized(text).includes(term)) ? termClass : null)
    if (reason) return reason
  }
  return null
}
