// The work guard and the private term list (R3.3), as pure functions. The board-level lane tests
// live in devchat.test.mjs.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { laneTextRefusal, openLanes, termsPathFor, workGuardReason } from '../../plugin/skills/devchat/scripts/devchat-lanes.mjs'
import { guardReason } from '../../plugin/skills/devchat/scripts/devchat.mjs'

const guardFixture = JSON.parse(readFileSync(fileURLToPath(new URL('../../fixtures/guard.json', import.meta.url)), 'utf8'))
const scratch = mkdtempSync(join(tmpdir(), 'devchat-lanes-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

// Assertions on term-bearing values print only their label on failure.
const quietEqual = (actual, expected, label) => assert.ok(isDeepStrictEqual(actual, expected), label)

let files = 0
/** Writes a term list with `content` (a string or bytes) at `mode`, set after the write so umask cannot change it. */
const termList = (content, mode = 0o600) => {
  files += 1
  const path = join(scratch, `terms-${files}.txt`)
  writeFileSync(path, content)
  chmodSync(path, mode)
  return path
}

test('L1: the general and work guards pass exactly the texts guard.json marks workLane', () => {
  for (const { name, text, workLane } of guardFixture) {
    assert.equal((guardReason(text) ?? workGuardReason(text)) === null, workLane, name)
  }
  const classes = Object.fromEntries(guardFixture.filter(({ general, workLane }) => general && !workLane).map(({ name, text }) => [name, workGuardReason(text)]))
  assert.deepEqual(classes, { 'bare URL': 'URL', 'relative file path': 'file path', 'inline code': 'code span', 'ticket key': 'ticket key' })
})

test('L1: the file-path rule refuses paths and passes slashed words', () => {
  for (const text of ['Read the docs/notes.md file.', 'See /etc/hosts.', 'Open ~/notes first.', 'Look in ../shared.', 'Edit (src/lib/app.js).', 'Check D:\\work\\plan.', 'Move a/b/c there.', 'Check docs\\notes.md.']) {
    assert.equal(workGuardReason(text), 'file path', text)
  }
  for (const text of ['Use and/or here.', 'Map input/output once.', 'Support runs 24/7.', 'Split it 50 / 50.']) assert.equal(workGuardReason(text), null, text)
})

test('L1: a Windows path relative to the current or parent directory is a file path', () => {
  for (const text of ['Read .\\docs first.', 'Look in ..\\shared.', 'Open ~\\notes first.']) assert.equal(workGuardReason(text), 'file path', text)
  for (const text of ['Use and/or here.', 'Map input/output once.']) assert.equal(workGuardReason(text), null, text)
})

test('L1: a listed term is refused in any case and Unicode form, and only its class is named', () => {
  const terms = openLanes({ lanes: 'on', path: termList('# employer names\nZephyrCorp\n\n  quillon  \n') }).terms
  quietEqual(terms, ['zephyrcorp', 'quillon'], 'the terms, trimmed and lowercased, without comments or blanks')
  const refusal = (strings) => laneTextRefusal({ strings, terms, guardReason })
  quietEqual(refusal(['Ask ZEPHYRCORP about it.']), "a term on this machine's private list", 'a term in another case')
  quietEqual(refusal(['Review the plan.', 'Ｑｕｉｌｌｏｎ']), "a term on this machine's private list", 'full-width letters normalize under NFKC')
  quietEqual(refusal(['Review the plan.', 'test-box-claude']), null, 'no term')
  quietEqual(refusal(['api_key=abc', 'zephyrcorp']), 'credential assignment', 'the general guard runs first')
  quietEqual(refusal(['Read ABC-12 and zephyrcorp']), 'ticket key', 'the work guard runs before the term list')
})

test('L1: a two-word term split by a tab, a line break, or several spaces is still refused', () => {
  const terms = openLanes({ lanes: 'on', path: termList('north   borealis\n') }).terms
  const refusal = (text) => laneTextRefusal({ strings: [text], terms, guardReason })
  for (const [text, label] of [['Ask North\tBorealis now.', 'a tab'], ['Ask north\nborealis now.', 'a line break'], ['Ask north    borealis now.', 'several spaces']]) {
    quietEqual(refusal(text), "a term on this machine's private list", label)
  }
  quietEqual(refusal('Ask north and borealis now.'), null, 'the words apart')
})

test('L3: each unusable term list closes the lanes with a fixed reason that holds no byte of the file', () => {
  const secret = 'zephyrcorp'
  const good = termList(`${secret}\n`)
  const directory = join(scratch, 'terms-dir')
  mkdirSync(directory)
  const link = join(scratch, 'terms-link.txt')
  symlinkSync(good, link)
  const rows = [
    [{ lanes: 'off', path: good }, 'work lanes are off'],
    [{ lanes: undefined, path: good }, 'work lanes are off'],
    [{ lanes: 'on', path: join(scratch, 'missing.txt') }, 'no term list'],
    [{ lanes: 'on', path: termList('') }, 'the term list is empty'],
    [{ lanes: 'on', path: termList('# only a comment\n\n   \n') }, 'the term list is empty'],
    [{ lanes: 'on', path: termList(`${secret}\n`, 0o640) }, 'the term list is readable by others: chmod 600 it'],
    [{ lanes: 'on', path: termList(`${secret}\n`, 0o604) }, 'the term list is readable by others: chmod 600 it'],
    [{ lanes: 'on', path: link }, 'the term list is not a regular file'],
    [{ lanes: 'on', path: directory }, 'the term list is not a regular file'],
    [{ lanes: 'on', path: termList(Buffer.from([0x7a, 0x65, 0x70, 0xff, 0x0a])) }, 'the term list is not UTF-8'],
    [{ lanes: 'on', path: termList(`${secret}\nab\n`) }, 'line 2 of the term list is under 3 characters'],
    [{ lanes: 'on', path: termList(`${secret}\n`.repeat(7000)) }, 'the term list is larger than 65536 bytes'],
  ]
  for (const [options, reason] of rows) {
    const lane = openLanes(options)
    quietEqual(lane, { closed: reason }, reason)
  }
  quietEqual(openLanes({ lanes: 'on', path: good }), { terms: [secret] }, 'a good list opens the lanes')
})

test('L3: the term list sits beside the config file', () => {
  assert.equal(termsPathFor('/config/devchat/config.json'), '/config/devchat/terms.txt')
})
