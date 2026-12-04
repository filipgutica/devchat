import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { intentSchema, refusalReasons, type Intent } from '../src/shared/layout.ts'

test('The layout documents every inbox refusal reason', () => {
  const layout = readFileSync(new URL('../docs/layout.md', import.meta.url), 'utf8')
  const table = layout.split('| `refused` | Why |\n')[1]?.split('\n\n')[0] ?? ''
  const documented = Array.from(table.matchAll(/^\| `([a-z-]+)` \| [^|]+ \|$/gm), ([, reason]) => reason)
  assert.deepEqual(documented.sort(), [...refusalReasons].sort())
})

const work = {
  v: 1,
  rid: 'work-1',
  kind: 'work',
  channel: 'work',
  text: 'Review the handoff.',
  by: 'agent',
  repo: 'example/project',
  issue: 'ABC-123',
} as const satisfies Intent

test('accepts release 1 intent shapes', () => {
  const intents = [
    work,
    { v: 1, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Check the queue.', by: 'agent' },
    { v: 1, rid: 'note-1', kind: 'note', root: work.rid, text: 'Draft is ready.', by: 'agent', pr: 'https://example.com/pull/1' },
    { v: 1, rid: 'ask-1', kind: 'ask', root: work.rid, text: 'Can we proceed?', by: 'agent', block: 1 },
    { v: 1, rid: 'done-1', kind: 'done', root: work.rid, text: '', by: 'agent', re: 'answer-1' },
    { v: 1, rid: 'drop-1', kind: 'drop', root: 'todo-1', text: '', by: 'agent' },
  ] satisfies Intent[]

  for (const intent of intents) assert.deepEqual(intentSchema.parse(intent), intent)
})

test('refuses derived fields, the user profile, and a reaction, which is UI-only', () => {
  for (const override of [
    { env: '<env>' },
    { by: 'user' },
    { status: 'done' },
    { kind: 'answer' },
    { rid: 'x|y' },
    { by: 'a'.repeat(257) },
    { repo: 'r'.repeat(257) },
    { by: 'agent\nlead' },
    { machine: 'box\u0007' },
    { thread: 'x\uD800' },
    { text: 'a\u0000b' },
    { text: 'a\uDC00b' },
    { text: 'a'.repeat(10_001) },
    { kind: 'react' },
  ]) {
    assert.equal(intentSchema.safeParse({ ...work, ...override }).success, false, JSON.stringify(override))
  }
})

test('refuses a pr URL that is not a storable label value', () => {
  const note = { v: 1, rid: 'note-1', kind: 'note', root: 'work-1', text: 'Draft is ready.', by: 'agent' }
  assert.equal(intentSchema.safeParse({ ...note, pr: 'https://example.com/pull/1' }).success, true)
  for (const pr of ['https://example.com/pu\nll/1', `https://example.com/${'p'.repeat(240)}/pull/1`, 'not a url']) {
    assert.equal(intentSchema.safeParse({ ...note, pr }).success, false, pr)
  }
})

test('accepts a work-lane todo with no repo and no thread, and refuses one with either', () => {
  const laneTodo = { v: 1, rid: 'todo-2', kind: 'todo', channel: 'todos', text: 'Check the queue.', by: 'agent', work: 1 } as const satisfies Intent
  assert.deepEqual(intentSchema.parse(laneTodo), laneTodo)
  for (const extra of [{ repo: 'example/project' }, { thread: 'thread-1' }, { machine: 'laptop' }, { env: 'env-1' }, { work: 2 }]) {
    assert.equal(intentSchema.safeParse({ ...laneTodo, ...extra }).success, false, JSON.stringify(extra))
  }
})

test('enforces target, Board input, and work-lane boundaries', () => {
  const { issue: _issue, ...workWithoutIssue } = work
  for (const intent of [
    { ...work, root: 'another-root' },
    { ...work, channel: 'sched' },
    { ...work, rid: 'r'.repeat(197) },
    { ...work, text: '   ' },
    { ...workWithoutIssue, kind: 'todo', channel: 'todos', work: 1 },
    { v: 1, rid: 'note-1', kind: 'note', channel: 'work', text: 'Draft is ready.', by: 'agent' },
  ]) {
    assert.equal(intentSchema.safeParse(intent).success, false, JSON.stringify(intent))
  }
})
