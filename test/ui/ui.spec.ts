import { randomUUID } from 'node:crypto'
import type { MessageView } from '@vercel/board'
import type { Locator, Page, Route } from '@playwright/test'
import type { UiHost } from '../../scripts/ui-host.ts'
import { agent, expect, fakePushService, open, takeHostDown, test } from './fixtures.ts'

/** Thread or message rows, excluding day dividers. */
const rows = (page: Page, list: string) => page.getByRole('list', { name: list, exact: true }).locator(':scope > li:not(.day)')
const composer = (page: Page, label: string) => page.getByRole('textbox', { name: label, exact: true })

async function expectDraft(field: Locator, text: string) {
  if (text === '') await expect(field.locator('.cm-placeholder')).toBeVisible()
  else await expect.poll(() => field.locator('.cm-line').evaluateAll((lines) => lines.map((line) => line.textContent).join('\n'))).toBe(text)
}

/** Every live post the app wrote in a board channel. */
async function posts(host: UiHost, channel: 'todos' | 'work') {
  const all: MessageView[] = []
  for (let page = await host.owner.channel(channel).messages({ after: '0' }); page.messages.length > 0;
    page = await host.owner.channel(channel).messages({ after: page.cursor })) all.push(...page.messages)
  return all.filter((message) => !message.deleted)
}
const rootLabels = async (host: UiHost, rid: string) => (await host.owner.posted(`app:${rid}`)).labels

test('Needs you lists open and blocked questions first, then the threads the user answered', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-a', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-a', root: 'work-a', kind: 'ask', text: 'Which port should it use?' })
  await host.submit({ ...agent, rid: 'work-b', kind: 'work', channel: 'work', text: 'Rotate the keys.' })
  await host.submit({ ...agent, rid: 'ask-b', root: 'work-b', kind: 'ask', block: 1, text: 'May I restart the service?' })
  await host.submit({ ...agent, rid: 'work-c', kind: 'work', channel: 'work', text: 'Fix the docs build.', repo: 'example/two' })
  await host.submit({ ...agent, rid: 'ask-c', root: 'work-c', kind: 'ask', text: 'Keep the old URL?' })
  await host.submit({ ...agent, rid: 'todo-d', kind: 'todo', channel: 'todos', text: 'A plain todo waits for no one.' })
  await host.pass()
  await open(page, host)
  // Answer C in its thread, so it moves to the second list.
  await page.getByRole('link', { name: 'Reply: Keep the old URL?' }).click()
  await composer(page, 'Answer laptop-claude').fill('Yes, keep it.')
  await composer(page, 'Answer laptop-claude').press('Enter')
  await expect(page.getByText('Saved to the board. Waiting for the agent.')).toBeVisible()

  await expect(rows(page, 'Needs you')).toHaveCount(2)
  await expect(rows(page, 'Needs you').nth(0)).toContainText('Which port should it use?')
  await expect(rows(page, 'Needs you').nth(0)).not.toContainText('Asks you')
  await expect(rows(page, 'Needs you').nth(1)).toContainText('May I restart the service?')
  await expect(rows(page, 'Needs you').nth(1)).toContainText('Blocked on you')
  const disclosure = page.locator('.answered summary')
  await expect(disclosure).toHaveText('You answered 1 · waiting for the agent')
  await expect(rows(page, 'You answered')).toHaveCount(0)
  await disclosure.click()
  await expect(rows(page, 'You answered')).toHaveCount(1)
  await expect(rows(page, 'You answered').first()).toContainText('Yes, keep it.')
  await expect(rows(page, 'You answered').first()).toContainText('Waiting for the agent')
  // The answered list follows the open one, and a plain todo is in neither.
  const order = await page.locator('main ol.stream').evaluateAll((lists) => lists.map((list) => list.getAttribute('aria-label')))
  expect(order).toEqual(['Needs you', 'You answered'])
  await expect(page.getByText('A plain todo waits for no one.')).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Needs you 2' })).toBeVisible()
  await expect(page.locator('body')).not.toContainText(/\bseen\b/i)
})

test('A channel lists its own todos and work items, by tab; #global holds those with no repo', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-g', kind: 'todo', channel: 'todos', text: 'Global todo.' })
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Project todo.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Project work.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'work-g', kind: 'work', channel: 'work', text: 'Global work.' })
  await host.pass()
  await open(page, host, '#/global')

  const channels = page.getByRole('navigation', { name: 'Channels' })
  await expect(channels.getByRole('link')).toHaveText(['#global', '#one'])
  await expect(channels.getByRole('link', { name: '#global' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('tab')).toHaveText(['Messages', 'Todos', 'Work'])
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  await expect(rows(page, 'Open todos in #global')).toContainText('Global todo.')
  const todoList = page.getByRole('list', { name: 'Open todos in #global' })
  await expect(todoList).toHaveClass('rows')
  await expect(todoList.getByRole('link', { name: 'Global todo.' })).toHaveCSS('white-space', 'nowrap')
  await expect(todoList.locator('+ .row-more').getByRole('link', { name: 'Show resolved' })).toBeVisible()
  await page.getByRole('tab', { name: 'Work' }).click()
  await expect(rows(page, 'Open work items in #global')).toHaveText([/Global work\./])

  await channels.getByRole('link', { name: '#one' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('#one')
  await expect(rows(page, 'Open work items in #one')).toHaveText([/Project work\./])
  await page.getByRole('tab', { name: 'Todos' }).click()
  await expect(rows(page, 'Open todos in #one')).toHaveText([/Project todo\./])
})

test('The composer adds a todo or a work item to the channel in view, saved by the user', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Makes the channel.', repo: 'example/one' })
  await host.pass()
  await open(page, host, '#/repo/example/one')
  // "Saved to the board" belongs to a write that happened: none before, and gone once the user types again.
  const saved = page.locator('.composer-hint', { hasText: 'Saved to the board.' })
  await expect(saved).toHaveCount(0)

  await composer(page, 'New todo in #one').fill('Check the release notes.')
  await composer(page, 'New todo in #one').press('Enter')
  await expect(rows(page, 'Open todos in #one').filter({ hasText: 'Check the release notes.' })).toHaveCount(1)
  await expectDraft(composer(page, 'New todo in #one'), '')
  await expect(composer(page, 'New todo in #one')).toBeFocused()
  await expect(page.getByRole('status').filter({ hasText: 'Saved to the board' })).toBeAttached()
  await expect(saved).toBeVisible()
  await expect(composer(page, 'New todo in #one')).toHaveAttribute('aria-describedby', await saved.getAttribute('id') ?? '')
  await composer(page, 'New todo in #one').pressSequentially('N')
  await expect(saved).toHaveCount(0)
  await composer(page, 'New todo in #one').fill('')

  await page.getByRole('tab', { name: 'Work' }).click()
  await composer(page, 'New work item in #one').fill('Cut release 0.2.')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(rows(page, 'Open work items in #one').filter({ hasText: 'Cut release 0.2.' })).toHaveCount(1)

  await page.getByRole('navigation', { name: 'Channels' }).getByRole('link', { name: '#global' }).click()
  await composer(page, 'New work item in #global').fill('Global item.')
  await composer(page, 'New work item in #global').press('Enter')
  await expect(rows(page, 'Open work items in #global')).toHaveCount(1)

  const todo = (await posts(host, 'todos')).find((post) => post.text === 'Check the release notes.')
  expect(todo?.labels).toMatchObject({ by: 'user', repo: 'example/one', status: 'open' })
  expect(todo?.labels.rid).toMatch(/^ui-[0-9a-f-]{36}$/)
  const work = await posts(host, 'work')
  expect(work.find((post) => post.text === 'Cut release 0.2.')?.labels).toMatchObject({ by: 'user', repo: 'example/one' })
  expect(work.find((post) => post.text === 'Global item.')?.labels.repo).toBeUndefined()
})

test('The composer sends literal Markdown and lets Shift+Enter and IME finish editing', { tag: '@composer' }, async ({ page, host }) => {
  await open(page, host, '#/global')
  const field = composer(page, 'New todo in #global')
  await field.fill('  ')
  await field.press('Enter')
  expect(host.writes).toHaveLength(0)

  await field.fill('_ ~ * [brackets] <b>')
  await field.press('End')
  await field.press('Shift+Enter')
  await page.keyboard.insertText('```text\n  raw * code\n```')
  const original = '_ ~ * [brackets] <b>\n```text\n  raw * code\n```'
  await expect(field.locator('.md-fence')).toHaveCount(3)

  // An Enter used to confirm IME text must leave the draft available for a subsequent Enter.
  const imeCanHandleEnter = await field.evaluate((element) => element.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
  })))
  expect(imeCanHandleEnter).toBe(true)
  expect(host.writes).toHaveLength(0)
  await field.press('Enter')
  await expect(page.getByText('Saved to the board.')).toBeVisible()
  expect(JSON.parse(host.writes[0]!)).toMatchObject({ text: original })
  expect((await posts(host, 'todos')).map((post) => post.text)).toEqual([original])
  await expect(field).toBeFocused()
  await expect(field.locator('.cm-placeholder')).toBeVisible()
})

test('Formatting follows focus and draft text, and a phone waits for Aa', { tag: '@composer' }, async ({ page, host, isMobile }) => {
  await open(page, host, '#/global')
  const field = composer(page, 'New todo in #global')
  const row = page.getByRole('group', { name: 'Formatting' })
  const toggle = page.getByRole('button', { name: 'Formatting', exact: true })
  const outside = page.getByRole('tab', { name: 'Todos' })

  await expect(row).toBeHidden()
  await expect(toggle).toBeHidden()
  await field.focus()
  if (isMobile) {
    await expect(row).toBeHidden()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.tap()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(row).toHaveAttribute('id', (await toggle.getAttribute('aria-controls'))!)
  }
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'Bold' }).focus()
  await expect(row).toBeVisible()
  await outside.focus()
  await expect(row).toBeHidden()
  await field.focus()
  if (isMobile) {
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.tap()
  }
  await field.fill('Keep formatting available')
  await outside.focus()
  await expect(row).toBeVisible()
})

test('The composer formats the selection and cursor, and locks formatting until the send settles', { tag: '@composer' }, async ({ page, host, isMobile }) => {
  await open(page, host, '#/global')
  const field = composer(page, 'New todo in #global')
  const row = page.getByRole('group', { name: 'Formatting' })
  await field.focus()
  if (isMobile) await page.getByRole('button', { name: 'Formatting', exact: true }).tap()
  const bold = row.getByRole('button', { name: 'Bold' })
  const italic = row.getByRole('button', { name: 'Italic' })
  const boldShortcut = (await bold.getAttribute('aria-keyshortcuts'))!
  const italicShortcut = (await italic.getAttribute('aria-keyshortcuts'))!
  expect(boldShortcut).toMatch(/^(Control|Meta)\+B$/)
  expect(italicShortcut).toMatch(/^(Control|Meta)\+I$/)
  const selectAll = boldShortcut.replace('+B', '+A')
  async function clearDraft() {
    await field.press(selectAll)
    await field.press('Delete')
    await expectDraft(field, '')
  }

  for (const [label, wrapped, empty] of [
    ['Bold', '**word**', '****'],
    ['Italic', '*word*', '**'],
    ['Code', '`word`', '``'],
    ['Code block', '```\nword\n```', '```\n\n```'],
    ['List', '- word', '- '],
    ['Link', '[word]()', '[]()'],
  ] as const) {
    const button = row.getByRole('button', { name: label, exact: true })
    await field.fill('word')
    await field.press('Home')
    await field.press('Shift+End')
    if (isMobile) await button.tap()
    else await button.click()
    await expectDraft(field, wrapped)
    await expect(field).toBeFocused()
    expect(await page.evaluate(() => getSelection()?.toString())).toBe('word')

    await clearDraft()
    await button.focus()
    await button.press('Enter')
    await expectDraft(field, empty)
    await expect(field).toBeFocused()
    await field.pressSequentially('word')
    await expectDraft(field, wrapped)
    await clearDraft()
  }

  await field.fill('sample')
  await field.press('Home')
  await field.press('Shift+End')
  await field.press(boldShortcut)
  await expectDraft(field, '**sample**')
  await expect(field.locator('.md-strong:not(.mk)')).toHaveText('sample')
  await clearDraft()
  await field.press(italicShortcut)
  await expectDraft(field, '**')
  await page.keyboard.insertText('sample')
  await expectDraft(field, '*sample*')
  await expect(field.locator('.md-em:not(.mk)')).toHaveText('sample')

  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/ui/posts', async (route) => {
    await held
    await route.continue()
  })
  await field.press('Enter')
  try {
    await expect(field).toHaveAttribute('aria-readonly', 'true')
    await expect(field).toBeFocused()
    await expect(row.getByRole('button')).toHaveCount(6)
    for (const button of await row.getByRole('button').all()) await expect(button).toBeDisabled()
    await field.press(boldShortcut)
    await field.press(italicShortcut)
    await field.press('Shift+Enter')
    await field.press('Enter')
    await expectDraft(field, '*sample*')
  } finally {
    release()
  }
  await expect(field.locator('.cm-placeholder')).toBeVisible()
  await expect(bold).toBeEnabled()
  await expect(field).toBeFocused()
  expect(host.writes).toHaveLength(1)
})

test('The composer cancels a dropped file or HTML without editing the draft', { tag: '@composer' }, async ({ page, host }) => {
  await open(page, host, '#/global')
  const field = composer(page, 'New todo in #global')
  await field.fill('Keep this')
  const dropCanceled = await field.evaluate((element) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(['file text'], 'note.txt', { type: 'text/plain' }))
    return !element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
  })
  expect(dropCanceled).toBe(true)
  // HTML with no plain text, such as an image dragged from another page, would go into the field as markup.
  const htmlDropCanceled = await field.evaluate((element) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.setData('text/html', '<img src="https://example.com/dragged.png">')
    return !element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
  })
  expect(htmlDropCanceled).toBe(true)
  await expectDraft(field, 'Keep this')
  // Plain text still drops in.
  await field.evaluate((element) => {
    const { right, top, height } = element.querySelector('.cm-line')!.getBoundingClientRect()
    const dataTransfer = new DataTransfer()
    dataTransfer.setData('text/plain', ' and this')
    element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true, clientX: right - 1, clientY: top + height / 2 }))
  })
  await expectDraft(field, 'Keep this and this')
})

test('An answer goes under the work item with re set to the question the pane showed', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  // Another agent asks: the composer answers the agent whose question waits, not the root's author.
  await host.submit({ ...agent, by: 'desktop-codex', rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
  await host.pass()
  await open(page, host)
  await page.getByRole('link', { name: 'Reply', exact: true }).click()

  const pane = page.getByRole('complementary', { name: /Thread/ })
  await expect(pane.getByRole('heading', { name: /Thread/ })).toBeFocused()
  await expect(pane.locator('.pane-head .badge.info')).toHaveText('Needs you')
  await expect(rows(page, 'Replies').first()).not.toContainText('Asks you')
  await composer(page, 'Answer desktop-codex').fill('Use 8443.')
  await composer(page, 'Answer desktop-codex').press('Enter')
  await expect(rows(page, 'Replies')).toHaveCount(2)
  await expect(pane.locator('.pane-head .badge')).toHaveCount(0)
  await expect(pane.getByText('Saved to the board. Waiting for the agent.')).toBeVisible()

  const answer = (await posts(host, 'work')).find((post) => post.text === 'Use 8443.')
  expect(answer?.labels).toMatchObject({ by: 'user', kind: 'answer', re: 'ask-1' })
  expect(await rootLabels(host, 'work-1')).toMatchObject({ ask: 'answered', turn: answer?.labels.rid })
})

test('Resolve hides a thread from the default view; Show resolved lists it with who and when; a reply reopens it', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.pass()
  await open(page, host, '#/repo/example/one?tab=work')
  await rows(page, 'Open work items in #one').getByRole('link', { name: 'Ship the exporter.' }).click()
  const pane = page.getByRole('complementary', { name: /Thread/ })
  await expect(rows(page, 'Open work items in #one').first()).toHaveAttribute('aria-current', 'true')

  await pane.getByRole('button', { name: 'Resolve' }).click()
  await expect(pane.locator('.pane-head .badge.success')).toHaveText('Done')
  await expect(pane.getByRole('button', { name: 'Resolve' })).toHaveCount(0)
  await expect(pane.getByRole('heading', { name: /Thread/ })).toBeFocused()
  await expect(page.getByRole('status').filter({ hasText: 'Thread resolved' })).toBeAttached()
  await expect(rows(page, 'Replies').first()).toContainText('Resolved the thread')
  await expect(page.getByText('No open work items in #one.')).toBeVisible()
  expect((await rootLabels(host, 'work-1')).status).toBe('done')

  await page.getByRole('link', { name: 'Show resolved' }).click()
  const resolved = rows(page, 'Resolved work items in #one')
  await expect(resolved).toHaveCount(1)
  await expect(resolved.first()).toContainText('Resolved by You')
  await expect(resolved.first().locator('.row-meta time')).toHaveText(/^Today \d/)

  await composer(page, 'Reply to laptop-claude').fill('Reopening: the exporter drops a column.')
  await composer(page, 'Reply to laptop-claude').press('Enter')
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeVisible()
  await expect(page.getByText('No resolved work items in #one.')).toBeVisible()
  await page.getByRole('link', { name: 'Show open' }).click()
  await expect(rows(page, 'Open work items in #one')).toHaveCount(1)
  expect((await rootLabels(host, 'work-1')).status).toBe('open')
})

test('Search finds a resolved thread', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Feed the parrot.' })
  await host.submit({ ...agent, rid: 'done-1', root: 'todo-1', kind: 'done', text: '' })
  await host.submit({ ...agent, rid: 'todo-2', kind: 'todo', channel: 'todos', text: 'Walk the dog.' })
  await host.pass()
  await open(page, host, '#/global')
  await expect(page.getByText('Feed the parrot.')).toHaveCount(0)

  await page.getByRole('searchbox', { name: 'Search todos and work' }).fill('parrot')
  await page.getByRole('searchbox', { name: 'Search todos and work' }).press('Enter')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Search')
  await expect(page.getByText('1 thread matches “parrot”.')).toBeVisible()
  await expect(rows(page, 'Results for parrot')).toHaveCount(1)
  await expect(rows(page, 'Results for parrot').first()).toContainText('Feed the parrot.')
  await expect(rows(page, 'Results for parrot').first()).toContainText('Resolved by laptop-claude')
})

test('A retry after a dropped answer resends the same rid and body, and the board gets one post', async ({ page, host }) => {
  await open(page, host, '#/global')
  host.dropNextWriteResponse()
  await composer(page, 'New todo in #global').fill('Back up the photos.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByText("Not sent: devchat can't be reached. Your text is kept; retry when it's back.")).toBeVisible()
  await expectDraft(composer(page, 'New todo in #global'), 'Back up the photos.')
  await expect(composer(page, 'New todo in #global')).toHaveAttribute('aria-invalid', 'true')

  // Retry resends what was sent; a note typed meanwhile stays in the field.
  await composer(page, 'New todo in #global').fill('Back up the photos, and the videos.')
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  await expectDraft(composer(page, 'New todo in #global'), 'Back up the photos, and the videos.')
  expect((await posts(host, 'todos')).filter((post) => post.text === 'Back up the photos.')).toHaveLength(1)
  expect(host.writes).toHaveLength(2)
  expect(host.writes[1]).toBe(host.writes[0])
})

test('An edited draft never takes the rid of an unconfirmed write: it waits until that write is retried or discarded', async ({ page, host }) => {
  await open(page, host, '#/global')
  host.dropNextWriteResponse()
  await composer(page, 'New todo in #global').fill('First text.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()

  await composer(page, 'New todo in #global').fill('Second text.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByText('Not sent: the earlier text may already be on the board. Retry it, or discard it to send this text.')).toBeVisible()
  expect(host.writes).toHaveLength(1)

  await page.getByRole('button', { name: 'Discard' }).click()
  await composer(page, 'New todo in #global').press('Enter')
  await expect(rows(page, 'Open todos in #global')).toHaveCount(2)
  const rids = host.writes.map((body) => (JSON.parse(body) as { rid: string }).rid)
  expect(rids).toHaveLength(2)
  expect(rids[1]).not.toBe(rids[0])
  expect((await posts(host, 'todos')).map((post) => post.text).sort()).toEqual(['First text.', 'Second text.'])
})

test('A 409 says an earlier send may be on the board, keeps the text, and the next send takes a new rid', { tag: '@composer' }, async ({ page, host }) => {
  await open(page, host, '#/global')
  let conflict = true
  await page.route('**/api/ui/posts', async (route) => {
    if (!conflict) return route.continue()
    conflict = false
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'refused', refused: 'conflict' }) })
  })
  await composer(page, 'New todo in #global').fill('Only once.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByText('Not saved: an earlier send of this message may already be on the board. Check the thread, then send again.')).toBeVisible()
  await expectDraft(composer(page, 'New todo in #global'), 'Only once.')
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)

  await composer(page, 'New todo in #global').press('Enter')
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  expect(host.writes).toHaveLength(1)
  expect((await posts(host, 'todos')).map((post) => post.text)).toEqual(['Only once.'])
})

test('Each tab keeps its own unconfirmed write: a work item sent meanwhile takes a new rid, and the todo still retries', async ({ page, host }) => {
  await open(page, host, '#/global')
  host.dropNextWriteResponse()
  await composer(page, 'New todo in #global').fill('Todo text.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()

  await page.getByRole('tab', { name: 'Work' }).click()
  await composer(page, 'New work item in #global').fill('Work text.')
  await composer(page, 'New work item in #global').press('Enter')
  await expect(rows(page, 'Open work items in #global')).toHaveCount(1)
  await expect(page.locator('.field-error')).toHaveCount(0)

  await page.getByRole('tab', { name: 'Todos' }).click()
  await expectDraft(composer(page, 'New todo in #global'), 'Todo text.')
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  const sent = host.writes.map((body) => JSON.parse(body) as { rid: string; kind: string; text: string })
  expect(sent.map(({ kind, text }) => [kind, text])).toEqual([['todo', 'Todo text.'], ['work', 'Work text.'], ['todo', 'Todo text.']])
  expect(sent[2]!.rid).toBe(sent[0]!.rid)
  expect(sent[1]!.rid).not.toBe(sent[0]!.rid)
  expect((await posts(host, 'todos')).map((post) => post.text)).toEqual(['Todo text.'])
  expect((await posts(host, 'work')).map((post) => post.text)).toEqual(['Work text.'])
})

test('Leaving a channel keeps its unconfirmed write: back there, Retry resends the same rid', async ({ page, host }) => {
  await open(page, host, '#/global')
  host.dropNextWriteResponse()
  await composer(page, 'New todo in #global').fill('Keep me.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()

  const nav = page.getByRole('navigation', { name: 'Views' })
  await nav.getByRole('link', { name: /Needs you/ }).click()
  await expect(page.getByRole('heading', { name: 'Needs you', level: 1 })).toBeVisible()
  await page.getByRole('navigation', { name: 'Channels' }).getByRole('link', { name: '#global' }).click()
  await expectDraft(composer(page, 'New todo in #global'), 'Keep me.')
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  expect(host.writes).toHaveLength(2)
  expect(host.writes[1]).toBe(host.writes[0])
})

test('Closing a thread keeps its unconfirmed answer: reopened, Retry resends it, and an edited draft keeps its question', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
  await host.pass()
  await open(page, host)
  await page.getByRole('link', { name: 'Reply', exact: true }).click()
  const pane = page.getByRole('complementary', { name: /Thread/ })
  const field = pane.getByRole('textbox')
  host.dropNextWriteResponse()
  await field.fill('Use 8443.')
  await field.press('Enter')
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()

  await pane.getByRole('button', { name: 'Close thread' }).click()
  await expect(pane).toHaveCount(0)
  // The board kept the answer even though its response was lost, so reopen it from the disclosure.
  await page.locator('.answered summary').click()
  await page.getByRole('list', { name: 'You answered' }).getByRole('link', { name: 'Ship the exporter.' }).click()
  await expectDraft(field, 'Use 8443.')
  // The draft changes before the retry: it stays, bound to the question it was written for.
  await field.fill('Use 8443, or 9443.')
  await pane.getByRole('button', { name: 'Retry' }).click()
  await expect(pane.getByText('The question you were answering is no longer open. Your reply is kept.')).toBeVisible()
  await expectDraft(field, 'Use 8443, or 9443.')
  await field.press('Enter')
  expect(host.writes).toHaveLength(2)
  expect(host.writes[1]).toBe(host.writes[0])
  expect((await posts(host, 'work')).filter((post) => post.labels.kind === 'answer').map((post) => post.text)).toEqual(['Use 8443.'])
})

test('After a failed answer, a new question offers only Retry or Discard; answering it takes a new write', { tag: '@composer' }, async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  const field = pane.getByRole('textbox')
  // The connection fails before the board sees the answer.
  await page.route('**/api/ui/posts', (route) => route.abort('connectionreset'), { times: 1 })
  await field.fill('Use 8443.')
  await field.press('Enter')
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()

  await host.submit({ ...agent, rid: 'ask-2', root: 'work-1', kind: 'ask', text: 'Which host?' })
  await host.pass()
  await page.clock.runFor(15_000)
  await expect(pane.getByText('A new question arrived: “Which host?” Your reply is kept.')).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Answer this question' })).toHaveCount(0)
  await field.press('Enter')
  expect(host.writes).toHaveLength(0)

  await pane.getByRole('button', { name: 'Discard' }).click()
  await pane.getByRole('button', { name: 'Answer this question' }).click()
  await field.press('Enter')
  await expect(pane.locator('.composer-hint')).toContainText('Saved to the board.')
  expect(host.writes).toHaveLength(1)
  expect(JSON.parse(host.writes[0]!)).toMatchObject({ kind: 'answer', re: 'ask-2', text: 'Use 8443.' })
})

test('A retry refused with 503 keeps the unconfirmed write: after recovery, Retry replays it and nothing is saved twice', async ({ page, host }) => {
  await open(page, host, '#/global')
  host.dropNextWriteResponse()
  await composer(page, 'New todo in #global').fill('Saved once.')
  await composer(page, 'New todo in #global').press('Enter')
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()

  // The host answers the retry with 503 before it checks the rid.
  await page.route('**/api/ui/posts', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"the text guard is not loaded"}' }), { times: 1 })
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.locator('.field-error')).toContainText("devchat's text guard isn't loaded")
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
  await composer(page, 'New todo in #global').press('Enter')
  await page.getByRole('button', { name: 'Send' }).click()
  expect(host.writes).toHaveLength(1)

  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  expect(host.writes).toHaveLength(2)
  expect(host.writes[1]).toBe(host.writes[0])
  expect((await posts(host, 'todos')).map((post) => post.text)).toEqual(['Saved once.'])
})

test('Resolve stays locked after the board confirms it until a read of the thread finishes after that', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Water the plants.' })
  await host.pass()
  await open(page, host, '#/global?thread=todo-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let hold = false
  await page.route('**/api/ui/**', async (route) => {
    if (hold && route.request().method() === 'GET') await held
    await route.continue()
  })
  hold = true
  await pane.getByRole('button', { name: 'Resolve' }).click()
  // The board confirmed it: focus moves to the heading, while the read after it is held.
  await expect(pane.getByRole('heading', { name: /Thread/ })).toBeFocused()
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeDisabled()
  await pane.getByRole('button', { name: 'Resolve' }).click({ force: true })
  expect(host.writes).toHaveLength(1)
  hold = false
  release()
  await expect(pane.locator('.pane-head .badge')).toHaveText('Done')
  await expect(pane.getByRole('button', { name: 'Resolve' })).toHaveCount(0)
  expect(host.writes).toHaveLength(1)
  expect((await posts(host, 'todos')).filter((post) => post.labels.kind === 'done')).toHaveLength(1)
})

test('An unconfirmed resolve survives closing the pane: reopened, it offers Retry or Discard, and Retry replays the same rid', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Water the plants.' })
  await host.pass()
  await open(page, host, '#/global?thread=todo-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  host.dropNextWriteResponse()
  await pane.getByRole('button', { name: 'Resolve' }).click()
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()

  // Closed and opened again in the same page: the list no longer shows the todo once a read finds it resolved.
  await pane.getByRole('button', { name: 'Close thread' }).click()
  await expect(pane).toHaveCount(0)
  await page.evaluate(() => { location.hash = '#/global?thread=todo-1' })
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Discard' })).toBeVisible()
  await pane.getByRole('button', { name: 'Retry' }).click()
  await expect(pane.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(pane.locator('.pane-head .badge')).toHaveText('Done')
  expect(host.writes).toHaveLength(2)
  expect(host.writes[1]).toBe(host.writes[0])
  expect((await posts(host, 'todos')).filter((post) => post.labels.kind === 'done')).toHaveLength(1)
})

test('While a resolve is unconfirmed, Resolve stays locked; only Retry or Discard moves past it', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Water the plants.' })
  await host.pass()
  await open(page, host, '#/global?thread=todo-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  // The connection fails before the board sees the resolve.
  await page.route('**/api/ui/posts', (route) => route.abort('connectionreset'), { times: 1 })
  await pane.getByRole('button', { name: 'Resolve' }).click()
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeDisabled()
  await pane.getByRole('button', { name: 'Resolve' }).click({ force: true })

  await pane.getByRole('button', { name: 'Discard' }).click()
  await expect(pane.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await pane.getByRole('button', { name: 'Resolve' }).click()
  await expect(pane.locator('.pane-head .badge')).toHaveText('Done')
  expect(host.writes).toHaveLength(1)
  expect((await posts(host, 'todos')).filter((post) => post.labels.kind === 'done')).toHaveLength(1)
})

test('A poll that shows the thread resolved before the 201 arrives leaves Resolve enabled once an agent reopens it', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let answered = () => {}
  const saved = new Promise<void>((resolve) => { answered = resolve })
  // The board saves the resolve at once; its answer reaches the page only later.
  await page.route('**/api/ui/posts', async (route) => {
    const response = await route.fetch()
    answered()
    await held
    await route.fulfill({ response })
  }, { times: 1 })
  await pane.getByRole('button', { name: 'Resolve' }).click()
  await saved
  await page.clock.runFor(15_000)
  await expect(pane.locator('.pane-head .badge')).toHaveText('Done')
  release()
  await expect(page.getByRole('status').filter({ hasText: 'Thread resolved' })).toBeAttached()

  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'Reopening: the build failed.' })
  await host.pass()
  await page.clock.runFor(15_000)
  await expect(pane.locator('.pane-head .badge')).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeEnabled()
})

test('A good read of the open thread is applied even when another read in the same refresh fails', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  // From here on, Needs you fails while the thread itself reads fine.
  await page.route('**/api/ui/needs-you', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }))
  await pane.getByRole('button', { name: 'Resolve' }).click()
  await expect(pane.locator('.pane-head .badge')).toHaveText('Done')

  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'Reopening: the build failed.' })
  await host.pass()
  await page.clock.runFor(15_000)
  await expect(pane.locator('.pane-head .badge')).toHaveCount(0)
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeEnabled()
})

test('A thread read from an older refresh that lands after a newer one is not applied', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  await expect(pane.getByText('No replies')).toBeVisible()
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let fetched = () => {}
  const stale = new Promise<void>((resolve) => { fetched = resolve })
  let delivered: Promise<void> = Promise.resolve()
  // The next poll reads the thread before the agent's note, and its answer arrives last.
  await page.route('**/api/ui/thread?*', async (route) => {
    const response = await route.fetch()
    fetched()
    await held
    delivered = route.fulfill({ response })
    await delivered
  }, { times: 1 })
  await page.clock.runFor(15_000)
  await stale

  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'Later note.' })
  await host.pass()
  await page.clock.runFor(15_000)
  await expect(pane.getByText('Later note.')).toBeVisible()
  release()
  await held
  await delivered
  await new Promise((resolve) => setTimeout(resolve, 500))
  await expect(pane.getByText('Later note.')).toBeVisible()
})

test('Retrying an answer to an earlier question keeps a newer draft, even one with the same text', { tag: '@composer' }, async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Ship today?' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  const field = pane.getByRole('textbox')
  await page.route('**/api/ui/posts', (route) => route.abort('connectionreset'), { times: 1 })
  await field.fill('Yes.')
  await field.press('Enter')
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()

  await host.submit({ ...agent, rid: 'ask-2', root: 'work-1', kind: 'ask', text: 'Tag it too?' })
  await host.pass()
  await page.clock.runFor(15_000)
  await expect(pane.getByText('A new question arrived: “Tag it too?” Your reply is kept.')).toBeVisible()
  // A new draft for the new question, with the same words.
  await field.fill('')
  await field.fill('Yes.')
  await pane.getByRole('button', { name: 'Retry' }).click()
  await expect(pane.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(pane.locator('.composer-hint')).toContainText('Saved to the board.')
  await expectDraft(field, 'Yes.')
  expect(host.writes).toHaveLength(1)
  expect(JSON.parse(host.writes[0]!)).toMatchObject({ re: 'ask-1', text: 'Yes.' })
})

test('Send stays locked until the confirmed draft is cleared, even while the read after it is held', { tag: '@composer' }, async ({ page, host }) => {
  await open(page, host, '#/global')
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let hold = false
  await page.route('**/api/ui/**', async (route) => {
    if (hold && route.request().method() === 'GET') await held
    await route.continue()
  })
  await composer(page, 'New todo in #global').fill('Save me once.')
  hold = true
  await composer(page, 'New todo in #global').press('Enter')
  await expect.poll(() => host.writes.length).toBe(1)
  await expectDraft(composer(page, 'New todo in #global'), '')
  await composer(page, 'New todo in #global').press('Enter')
  await page.getByRole('button', { name: 'Send' }).click()
  hold = false
  release()
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  expect(host.writes).toHaveLength(1)
  expect((await posts(host, 'todos')).map((post) => post.text)).toEqual(['Save me once.'])
})

test('A reply stays bound to the question it started under: a new question blocks sending until the user answers it', { tag: '@composer' }, async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/needs-you?thread=work-1')
  // By role alone: the field's name changes to "Reply to …" once a read shows the answer.
  const field = page.getByRole('complementary', { name: /Thread/ }).getByRole('textbox')
  await expect(field).toHaveAccessibleName('Answer laptop-claude')
  await field.fill('Use 8443.')

  await host.submit({ ...agent, rid: 'ask-2', root: 'work-1', kind: 'ask', text: 'Which host?' })
  await host.pass()
  await page.clock.runFor(15_000)
  await expect(page.getByText('A new question arrived: “Which host?” Your reply is kept.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await field.press('Enter')
  await expectDraft(field, 'Use 8443.')
  expect(host.writes).toHaveLength(0)

  await page.getByRole('button', { name: 'Answer this question' }).click()
  await field.fill('Use 8443 on the edge host.')
  await field.press('Enter')
  await expectDraft(field, '')
  expect(host.writes).toHaveLength(1)
  const answer = (await posts(host, 'work')).find((post) => post.labels.kind === 'answer')
  expect(answer?.labels).toMatchObject({ re: 'ask-2', by: 'user' })
  expect(answer?.text).toBe('Use 8443 on the edge host.')
})

test('"You answered" shows the user\'s answer, not an agent note posted after it', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one' })
  await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
  await host.pass()
  await open(page, host, '#/needs-you?thread=work-1')
  await composer(page, 'Answer laptop-claude').fill('Use 8443.')
  await composer(page, 'Answer laptop-claude').press('Enter')
  await expect(page.locator('.thread-pane .composer-hint')).toContainText('Saved to the board.')
  // The pending guard skips this note for the root's state, but it is the thread's last post.
  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'Still building.' })
  await host.pass()
  await page.reload()
  await page.locator('.answered summary').click()
  const answered = rows(page, 'You answered')
  await expect(answered).toHaveCount(1)
  await expect(answered.first()).toContainText('Use 8443.')
  await expect(answered.first()).not.toContainText('Still building.')
  await expect(answered.first()).toContainText('You')
})

test('A work item shows its issue and pull requests, linked only from values that check out, and its source thread ID to copy', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', repo: 'example/one', issue: 'example/one#12', thread: 'thread-7f3a' })
  await host.submit({ ...agent, rid: 'note-1', root: 'work-1', kind: 'note', text: 'Opened the PR.', pr: 'https://github.com/example/one/pull/34' })
  await host.submit({ ...agent, rid: 'note-2', root: 'work-1', kind: 'note', text: 'And one in the service.', pr: 'https://github.com/example/service/pull/35' })
  // The same number from another repo keeps its own label, pr.35.2.
  await host.submit({ ...agent, rid: 'note-5', root: 'work-1', kind: 'note', text: 'And one in the docs.', pr: 'https://github.com/example/docs/pull/35' })
  await host.submit({ ...agent, rid: 'work-2', kind: 'work', channel: 'work', text: 'Odd refs.', repo: 'example/one', issue: 'javascript:alert(1)', thread: 'https://example.com/t/1' })
  await host.submit({ ...agent, rid: 'note-3', root: 'work-2', kind: 'note', text: 'A PR.', pr: 'javascript:alert(1)//pull/7' })
  await host.submit({ ...agent, rid: 'note-4', root: 'work-2', kind: 'note', text: 'Elsewhere.', pr: 'https://gitlab.example.com/example/one/pull/8' })
  await host.pass()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])

  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  await expect(pane.getByRole('link', { name: 'Issue example/one#12' })).toHaveAttribute('href', 'https://github.com/example/one/issues/12')
  await expect(pane.getByRole('link', { name: 'PR #34' })).toHaveAttribute('href', 'https://github.com/example/one/pull/34')
  // A pull request in another repo opens there, never on the item's repo.
  await expect(pane.getByRole('link', { name: 'PR example/service#35' })).toHaveAttribute('href', 'https://github.com/example/service/pull/35')
  await expect(pane.getByRole('link', { name: 'PR example/docs#35' })).toHaveAttribute('href', 'https://github.com/example/docs/pull/35')
  // The source thread is a bare T3 Code thread ID: text, with a button that copies it.
  await expect(pane.getByText('From thread thread-7f3a')).toBeVisible()
  await expect(pane.getByRole('link', { name: /thread-7f3a/ })).toHaveCount(0)
  await pane.getByRole('button', { name: 'Copy ID' }).click()
  await expect(pane.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('thread-7f3a')

  await open(page, host, '#/needs-you?thread=work-2')
  await expect(pane.getByText('Issue javascript:alert(1)')).toBeVisible()
  await expect(pane.getByRole('link', { name: /^Issue/ })).toHaveCount(0)
  await expect(pane.getByText('PR #7')).toBeVisible()
  await expect(pane.getByText('PR #8')).toBeVisible()
  await expect(pane.getByRole('link', { name: /^PR/ })).toHaveCount(0)
  await expect(pane.getByRole('link', { name: /example\.com/ })).toHaveCount(0)
  await expect(pane.getByText('From thread https://example.com/t/1')).toBeVisible()
  expect(await page.locator('a[href^="javascript:" i]').count()).toBe(0)
})

test('Without the Clipboard API, as on the tailnet plain-http origin, Copy ID copies through the copy command', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.', thread: 'thread-7f3a' })
  await host.pass()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined })
    document.addEventListener('copy', () => {
      (window as unknown as { copied: string }).copied = document.getSelection()?.toString() ?? ''
    })
  })
  await open(page, host, '#/needs-you?thread=work-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  await pane.getByRole('button', { name: 'Copy ID' }).click()
  await expect(pane.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe('thread-7f3a')
})

test('A repo name with % links and opens its channel; a malformed link shows not found', async ({ page, host }) => {
  // Ingest now refuses a repo name GitHub would not allow, but a release 1 board may hold one, so
  // the owner writes the work item as the release 1 app did.
  await host.owner.post('work', { id: 'app:work-1', text: 'Percent repo.', labels: { rid: 'work-1', by: 'laptop-claude', repo: 'example/100%done' } })
  await host.pass()
  await open(page, host)
  await page.getByRole('navigation', { name: 'Channels' }).getByRole('link', { name: '#100%done' }).click()
  await page.getByRole('tab', { name: 'Work' }).click()
  await expect(rows(page, 'Open work items in #100%done')).toHaveCount(1)
  expect(page.url()).toContain('#/repo/example/100%25done')
  // A new item there would carry that repo, which no write may name now.
  await page.getByRole('tab', { name: 'Todos' }).click()
  await composer(page, 'New todo in #100%done').fill('Check the import.')
  await composer(page, 'New todo in #100%done').press('Enter')
  await expect(page.locator('.field-error')).toHaveText("Not saved: devchat takes only a GitHub repo name whose owner is on the host's allowlist.")

  for (const hash of ['#/repo/example/100%done', '#/repo/example/', '#/repo/', '#/repo', '#/repo//one', '#/repo/example', '#/repo/example/one%2Ftwo', '#/repo/a/b/c']) {
    await page.goto(`${host.url}#/needs-you`)
    await expect(page.getByRole('heading', { name: 'Needs you', level: 1 })).toBeVisible()
    await page.goto(`${host.url}${hash}`)
    await expect(page.getByRole('heading', { name: 'Not found', level: 1 }), hash).toBeVisible()
  }
})

test('Guarded text is refused with the guard\'s reason and never echoed, and nothing is saved', { tag: '@composer' }, async ({ page, host }) => {
  await open(page, host, '#/global')
  await composer(page, 'New todo in #global').fill('Set api_key=hunter2secret on the box.')
  await composer(page, 'New todo in #global').press('Enter')
  const error = page.locator('.field-error')
  const refusal = 'Not saved: the text guard refused this text (credential assignment). Remove that part and send again.'
  await expect(error).toHaveText(refusal)
  const field = composer(page, 'New todo in #global')
  await expect(field).toHaveAccessibleErrorMessage(refusal)
  await expectDraft(field, 'Set api_key=hunter2secret on the box.')
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  expect(await posts(host, 'todos')).toEqual([])
})

test.describe('without a guard', () => {
  test.use({ hostOptions: { guard: false } })
  test('every write is refused with 503 and the text is kept', async ({ page, host }) => {
    await open(page, host, '#/global')
    await composer(page, 'New todo in #global').fill('Check the logs.')
    await composer(page, 'New todo in #global').press('Enter')
    await expect(page.locator('.field-error')).toHaveText("Not sent: devchat's text guard isn't loaded, so it refuses every write until the host is fixed. Your text is kept; retry then.")
    await expectDraft(composer(page, 'New todo in #global'), 'Check the logs.')
    // A 503 proves nothing about the rid, so the write waits for Retry or Discard.
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Discard' })).toBeVisible()
    expect(await posts(host, 'todos')).toEqual([])
  })
})

test('The page polls every 15 s; offline it says so, keeps what it shows, and disables sending', { tag: '@composer' }, async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Already here.' })
  await host.pass()
  await page.clock.install()
  await open(page, host, '#/global')
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)

  await host.submit({ ...agent, rid: 'todo-2', kind: 'todo', channel: 'todos', text: 'Arrived later.' })
  await host.pass()
  await page.clock.runFor(14_000)
  await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
  await page.clock.runFor(1_000)
  await expect(rows(page, 'Open todos in #global')).toHaveCount(2)

  await composer(page, 'New todo in #global').fill('Draft while offline.')
  await takeHostDown(page, host)
  await page.clock.runFor(15_000)
  await expect(page.getByRole('status').filter({ hasText: "Offline: devchat can't be reached." })).toBeVisible()
  await expect(rows(page, 'Open todos in #global')).toHaveCount(2)
  const field = composer(page, 'New todo in #global')
  await expect(field).toBeDisabled()
  await expect(field).toHaveAttribute('contenteditable', 'false')
  await expectDraft(field, 'Draft while offline.')
  await expect(page.getByRole('button', { name: 'Formatting', exact: true, includeHidden: true })).toBeDisabled()
  const formatButtons = page.getByRole('group', { name: 'Formatting', includeHidden: true }).getByRole('button', { includeHidden: true })
  await expect(formatButtons).toHaveCount(6)
  for (const button of await formatButtons.all()) await expect(button).toBeDisabled()
  await expect(page.getByText("Offline: devchat can't be reached. Sending comes back when it can.")).toBeVisible()

  host.setReachable(true)
  await page.clock.runFor(15_000)
  await expect(page.getByText("Offline: devchat can't be reached.", { exact: false })).toHaveCount(0)
  await expect(composer(page, 'New todo in #global')).toBeEnabled()
})

test('On a phone the thread replaces the list; Back, or the browser\'s Back, returns to the list and its opener', async ({ page, host }) => {
  for (let n = 1; n <= 12; n++) {
    await host.submit({ ...agent, rid: `work-${n}`, kind: 'work', channel: 'work', text: `Work item ${n}.`, repo: 'example/one' })
  }
  await host.pass()
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, host, '#/repo/example/one?tab=work')
  const list = page.getByRole('list', { name: 'Open work items in #one', exact: true })
  const opener = list.getByRole('link', { name: 'Work item 12.', exact: true })
  await expect(opener).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const scrolled = await page.evaluate(() => window.scrollY)
  expect(scrolled).toBeGreaterThan(0)

  for (const back of ['button', 'browser'] as const) {
    await opener.click()
    const pane = page.getByRole('complementary', { name: /Thread/ })
    await expect(pane.getByRole('heading', { name: /Thread/ })).toBeFocused()
    await expect(list).toBeHidden()
    await expect(page.getByRole('textbox', { name: 'New work item in #one' })).toBeHidden()
    await expect(pane.getByRole('button', { name: 'Close thread' })).toBeHidden()
    if (back === 'button') await pane.getByRole('button', { name: 'Back' }).click()
    else await page.goBack()
    await expect(pane).toHaveCount(0)
    await expect(list).toBeVisible()
    await expect(opener).toBeFocused()
    expect(await page.evaluate(() => window.scrollY), back).toBe(scrolled)
  }
  // Back took the history entry the thread made, so one more Back leaves this view.
  expect(page.url()).toContain('#/repo/example/one?tab=work')
})

test('On a phone the offline notice shows over an open thread, and Resolve is disabled', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'todo-1', kind: 'todo', channel: 'todos', text: 'Water the plants.' })
  await host.pass()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.clock.install()
  await open(page, host, '#/global?thread=todo-1')
  const pane = page.getByRole('complementary', { name: /Thread/ })
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeEnabled()
  await takeHostDown(page, host)
  await page.clock.runFor(15_000)
  await expect(page.getByRole('status').filter({ hasText: "Offline: devchat can't be reached." })).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Resolve' })).toBeDisabled()
})

test('Yes sends one answer on a double tap, then focus advances; No sends down and focuses the answered summary', async ({ page, host }) => {
  await host.seed()
  await open(page, host)
  const yes = page.getByRole('button', { name: /^Yes: Should the composer/ })
  const no = page.getByRole('button', { name: /^No: Should the composer/ })
  const next = page.getByRole('button', { name: /^Yes: Should wide tables/ })
  let releaseWrite = () => {}
  const waitForDoubleTap = new Promise<void>((resolve) => { releaseWrite = resolve })
  await page.route('**/api/ui/posts', async (route) => {
    await waitForDoubleTap
    await route.continue()
  }, { times: 1 })

  try {
    await yes.dblclick()
    await expect(yes).toHaveAttribute('aria-busy', 'true')
    await expect(no).toBeDisabled()
  } finally {
    releaseWrite()
  }

  await expect(yes).toHaveCount(0)
  const nextYes = page.getByRole('button', { name: 'Yes', exact: true })
  await expect(next).toHaveCount(0)
  await expect(nextYes).toBeFocused()
  await expect(page.getByRole('status').filter({ hasText: /^Answered$/ })).toBeAttached()
  expect(host.writes).toHaveLength(1)
  expect(JSON.parse(host.writes[0]!)).toEqual({
    kind: 'react', root: 'seed-work-1', re: 'seed-ask-1', react: 'up',
    rid: expect.stringMatching(/^ui-[0-9a-f-]{36}$/),
  })
  const answer = (await posts(host, 'work')).find((post) => post.labels.re === 'seed-ask-1')
  expect(answer?.labels).toMatchObject({ kind: 'answer', by: 'user', react: 'up' })

  await page.getByRole('button', { name: 'No', exact: true }).click()
  const summary = page.locator('.answered summary')
  // The two this test answered, and the seed's four: a message and the work items on desktop, laptop, and server.
  await expect(summary).toHaveText('You answered 6 · waiting for the agents')
  await expect(summary).toBeFocused()
  expect(host.writes).toHaveLength(2)
  expect(JSON.parse(host.writes[1]!)).toMatchObject({ kind: 'react', root: 'seed-work-2', re: 'seed-ask-2', react: 'down' })
  await summary.press('Enter')
  await expect(page.getByRole('list', { name: 'You answered' })).toContainText('Waiting for the agent')
  await expect(page.locator('main .answers')).toHaveCount(0)
  expect((await host.owner.posted('app:seed-ask-1')).labels.react).toBe('up')
})

test('A refused quick answer keeps the question and returns focus to the tapped button', async ({ page, host }) => {
  await host.seed()
  await open(page, host)
  await page.route('**/api/ui/posts', (route) => route.fulfill({ status: 400, json: { refused: 're' } }), { times: 1 })
  const no = page.getByRole('button', { name: /^No: Should the composer/ })
  await no.click()
  await expect(page.getByRole('alert')).toContainText('the question changed')
  await expect(no).toBeEnabled()
  await expect(no).toBeFocused()
  await expect(page.getByRole('button', { name: /^Yes: Should the composer/ })).toBeEnabled()
  expect((await rootLabels(host, 'seed-work-1')).ask).toBe('open')
})

test('A lost quick answer response retries the same reaction with its original rid', async ({ page, host }) => {
  await host.seed()
  await open(page, host)
  const yes = page.getByRole('button', { name: /^Yes: Should the composer/ })
  host.dropNextWriteResponse()
  await yes.click()
  await expect(page.getByRole('alert')).toContainText('Your answer is kept')
  await expect(yes).toBeFocused()
  await expect(page.getByRole('button', { name: /^No: Should the composer/ })).toBeDisabled()
  await yes.click()
  await expect(yes).toHaveCount(0)
  expect(host.writes).toHaveLength(2)
  expect(host.writes[1]).toBe(host.writes[0])
  expect((await posts(host, 'work')).filter((post) => post.labels.re === 'seed-ask-1')).toHaveLength(1)
})

test('Offline quick answers are disabled and Reply stays available', async ({ page, host }) => {
  await host.seed()
  await page.clock.install()
  await open(page, host)
  const yes = page.getByRole('button', { name: /^Yes: Should the composer/ })
  await expect(yes).toBeEnabled()
  await takeHostDown(page, host)
  await page.clock.runFor(15_000)
  await expect(page.getByRole('status').filter({ hasText: /^Offline/ })).toBeVisible()
  await expect(yes).toBeDisabled()
  await expect(page.getByRole('button', { name: /^No: Should the composer/ })).toBeDisabled()
  await expect(page.getByRole('link', { name: /^Reply: Should the composer/ })).toBeVisible()
  expect(host.writes).toEqual([])
})

test('Message Markdown renders structure and safe links, preserves stored text, and suppresses raw HTML and images', async ({ page, host }) => {
  const markdown = [
    '# Release check',
    '',
    '- Run `pnpm verify`',
    '- [x] **Read** the [notes](https://example.com/notes)',
    '',
    '```sh',
    'pnpm test:ui',
    '```',
    '',
    '| View | Status |',
    '| --- | --- |',
    '| Needs you | Ready |',
    '',
    '[Javascript link](javascript:alert%281%29), [Data link](data:text/plain,hi), [Relative link](/notes), [Fragment](#check), [Email](mailto:user@example.com), [![CI badge](https://example.com/ci.svg)](https://example.com/ci), [![](https://example.com/logo.svg)](https://example.com/home).',
    '',
    '<b>Plain words</b> ![Tracking pixel](https://example.com/pixel.png)',
    '',
    '<script>window.__xss = 1</script><img src=https://example.com/raw.png onerror="window.__xss = 2"><a href="javascript:window.__xss = 3">Raw link</a><svg onload="window.__xss = 4"></svg><iframe src="https://example.com/frame"></iframe>',
    '',
    '[VB link](vbscript:msgbox%281%29), [Tab link](java&#x09;script:alert%281%29), [Empty link](), [Space link](< >), [Null link](%00), []() and a [Protocol link](//example.com/x) and a note[^1].',
    '',
    '[^1]: The footnote.',
  ].join('\n')
  const requests: string[] = []
  page.on('request', (request) => { if (new URL(request.url()).hostname === 'example.com') requests.push(request.url()) })
  await host.submit({ ...agent, rid: 'work-md', kind: 'work', channel: 'work', text: markdown })
  await host.pass()
  await open(page, host, '#/global?tab=work&thread=work-md')
  const body = page.getByRole('list', { name: 'Thread root' }).locator('.msg-body')
  await expect(body.getByRole('heading', { name: 'Release check', level: 2 })).toBeVisible()
  await expect(body.locator(':scope > ul > li')).toHaveCount(2)
  await expect(body.locator('li code')).toHaveText('pnpm verify')
  await expect(body.locator('pre code')).toHaveText('pnpm test:ui')
  const task = body.getByRole('checkbox', { name: 'Read the notes' })
  await expect(task).toBeChecked()
  await expect(task).toBeDisabled()
  await expect(body.getByRole('link', { name: 'notes', exact: true })).toHaveAttribute('href', 'https://example.com/notes')
  await expect(body.getByRole('link', { name: 'Relative link' })).toHaveAttribute('href', '/notes')
  // The app routes on the hash: a fragment link would open Not found, so it shows as text.
  await expect(body.getByRole('link', { name: 'Fragment' })).toHaveCount(0)
  await expect(body.getByText('Fragment', { exact: true })).toBeVisible()
  // A linked image keeps its link, named by the image's alt text.
  await expect(body.getByRole('link', { name: 'CI badge' })).toHaveAttribute('href', 'https://example.com/ci')
  // One with no alt text shows its URL, so it is never an empty link.
  await expect(body.getByRole('link', { name: 'https://example.com/home' })).toHaveAttribute('href', 'https://example.com/home')
  await expect(body.getByRole('link', { name: 'Email' })).toHaveAttribute('href', 'mailto:user@example.com')
  await expect(body.getByRole('link', { name: /Javascript link|Data link|VB link|Tab link|Raw link/ })).toHaveCount(0)
  // An empty URL is no link: it would leave the hash route, and with no text it would have no name.
  await expect(body.getByText('Empty link', { exact: true })).toBeVisible()
  await expect(body.locator('a:not([href]), a[href=""]')).toHaveCount(0)
  await expect(body.getByRole('link', { name: 'Empty link' })).toHaveCount(0)
  await expect(body.getByText('Space link', { exact: true })).toBeVisible()
  await expect(body.getByRole('link', { name: 'Space link' })).toHaveCount(0)
  await expect(body.getByText('Null link', { exact: true })).toBeVisible()
  await expect(body.getByRole('link', { name: 'Null link' })).toHaveCount(0)
  // A link leaves the app without telling the site where it came from or a handle on this window.
  for (const link of await body.locator('a[href^="http"], a[href^="mailto:"], a[href^="//"]').all()) await expect(link).toHaveAttribute('rel', 'noreferrer noopener')
  await expect(body.getByRole('link', { name: 'Protocol link' })).toHaveAttribute('rel', 'noreferrer noopener')
  await expect(body.getByRole('link', { name: 'Relative link' })).not.toHaveAttribute('rel')
  await expect(body.locator('script, svg, iframe, img, b')).toHaveCount(0)
  // Two messages on one page must not repeat an id, so Markdown adds none (footnotes and headings would).
  await expect(body.locator('[id]')).toHaveCount(0)
  expect(await page.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined()
  expect(requests).toEqual([])
  await expect(body.getByText('Plain words')).toBeVisible()
  const table = body.getByRole('region', { name: 'Table' })
  await expect(table).toHaveAttribute('tabindex', '0')
  await expect(table.getByRole('columnheader', { name: 'Status' })).toBeVisible()
  expect((await host.owner.posted('app:work-md')).text).toBe(markdown)
})

test('A line the author broke stays broken in the rendered message, once for a Markdown hard break too', async ({ page, host }) => {
  for (const [rid, text] of [['work-lines', 'Step one\nStep two'], ['work-hard', 'Step one  \nStep two'], ['work-slash', 'Step one\\\nStep two']] as const) {
    await host.submit({ ...agent, rid, kind: 'work', channel: 'work', text })
    await host.pass()
    await open(page, host, `#/global?tab=work&thread=${rid}`)
    const paragraph = page.getByRole('list', { name: 'Thread root' }).locator('.msg-body p').first()
    expect(await paragraph.evaluate((element) => (element as HTMLElement).innerText), rid).toBe('Step one\nStep two')
  }
})

test('At 390px the bottom bar\'s Channels opens a focus-trapped drawer that closes on Escape or a backdrop tap', async ({ page, host }) => {
  await host.seed()
  await page.setViewportSize({ width: 390, height: 844 })
  await open(page, host)
  const menu = page.getByRole('navigation', { name: 'Switch view' }).getByRole('button', { name: 'Channels', exact: true })
  const drawer = page.getByRole('dialog', { name: 'devchat' })
  await expect(page.locator('.appbar').getByRole('heading', { name: 'Needs you', level: 1 })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Channels' })).toHaveCount(0)
  await expect(page.locator('.sidebar')).toBeHidden()
  // The bottom bar replaces the app bar's Menu.
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toHaveCount(0)

  await menu.press('Enter')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByRole('link', { name: /Needs you/ })).toBeFocused()
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press(key)
      await expect(drawer.locator(':focus')).toHaveCount(1)
    }
  }
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  await expect(menu).toBeFocused()
  await expect(menu).toHaveAttribute('aria-expanded', 'false')

  await menu.click()
  await expect(drawer).toBeVisible()
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await expect(menu).toHaveAttribute('aria-controls', await drawer.getAttribute('id') ?? '')
  // The backdrop, right of the drawer and above the bottom bar.
  await page.mouse.click(380, 420)
  await expect(drawer).toBeHidden()
  await expect(menu).toBeFocused()

  await menu.click()
  await drawer.getByRole('link', { name: '#devchat', exact: true }).click()
  await expect(drawer).toBeHidden()
  const heading = page.getByRole('heading', { name: '#devchat', level: 1 })
  await expect(heading).toBeFocused()
  await expect(page.getByRole('tab', { name: 'Todos' })).toBeVisible()

  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const field = page.getByRole('searchbox', { name: 'Search todos and work' })
  await expect(field).toBeFocused()
  await field.fill('release notes')
  await field.press('Enter')
  await expect(page.getByRole('status').filter({ hasText: /match(?:es)? “release notes”/ })).toBeVisible()
})

test('A row keeps its metadata whole; at 390px a row with a state shows the state without the time', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'A work item whose goal is long enough to need an ellipsis on a phone screen.' })
  await host.submit({ ...agent, rid: 'ask-1', kind: 'ask', root: 'work-1', block: 1, text: 'Which port?' })
  await host.submit({ ...agent, rid: 'work-2', kind: 'work', channel: 'work', text: 'Quiet work item.' })
  await host.pass()
  await open(page, host, '#/global?tab=work')
  const meta = (text: string) => rows(page, 'Open work items in #global').filter({ hasText: text }).locator('.row-meta')
  await expect(meta('long enough')).toHaveText(/^Blocked on you · Today \d/)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(meta('long enough')).toHaveText('Blocked on you', { useInnerText: true })
  await expect(meta('Quiet work item')).toHaveText(/^Today \d/, { useInnerText: true })
  for (const text of ['long enough', 'Quiet work item']) {
    const box = await meta(text).evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }))
    expect(box.scroll, text).toBeLessThanOrEqual(box.client)
  }
})

/** Every live post the app wrote in `msg`. */
async function messagePosts(host: UiHost) {
  const all: MessageView[] = []
  for (let page = await host.owner.channel('msg').messages({ after: '0' }); page.messages.length > 0;
    page = await host.owner.channel('msg').messages({ after: page.cursor })) all.push(...page.messages)
  return all.filter((message) => !message.deleted)
}

test('With no coordinator, Needs you is a composer that saves a message to the board, and Messages says only that it is saved', async ({ page, host }) => {
  await open(page, host)
  await expect(page.getByText('Nothing needs you. Agents ask here when they need an answer. You can also message the coordinator.')).toBeVisible()
  await expect(page.locator('.composer-hint')).toHaveText('No coordinator is set up, so it stays on the board.')
  await composer(page, 'Message the coordinator').fill('Rerun the nightly import.')
  await composer(page, 'Message the coordinator').press('Enter')
  await expect(page.locator('.composer-hint')).toHaveText('Saved to the board. No coordinator is set up, so it stays on the board.')
  const [message] = await messagePosts(host)
  expect(message?.labels).toMatchObject({ by: 'user', status: 'open' })
  expect(message?.labels.repo).toBeUndefined()

  await open(page, host, '#/global?tab=messages')
  await expect(page.getByRole('tab', { name: 'Messages' })).toHaveAttribute('aria-selected', 'true')
  await expect(rows(page, 'Open messages in #global')).toHaveCount(1)
  await expect(rows(page, 'Open messages in #global').locator('.delivery')).toHaveText('Saved to the board')
})

test.describe('with a coordinator', () => {
  test.use({ hostOptions: { t3: 'connected' } })

  test('A message from the Messages tab is saved, then sent to the coordinator once the bridge forwards it', async ({ page, host }) => {
    // The bridge's first run finds T3 connected.
    await host.pass()
    await open(page, host, '#/repo/example/one?tab=messages')
    await expect(page.locator('.composer-hint')).toHaveText('The coordinator gets it from the board.')
    await composer(page, 'Message #one').fill('Pick up the sync timer todo.')
    await composer(page, 'Message #one').press('Enter')
    const list = rows(page, 'Open messages in #one')
    await expect(list.locator('.delivery')).toHaveText(['Saved to the board'])
    const [message] = await messagePosts(host)
    expect(message?.labels).toMatchObject({ by: 'user', repo: 'example/one' })

    await host.pass()
    await page.reload()
    await expect(list.locator('.delivery')).toHaveText(['Sent to the coordinator'])
    await expect(list.locator('.delivery .icon')).toHaveCount(1)
    expect(host.t3?.accepted.send).toBe(1)
    await list.getByRole('link', { name: 'Open thread' }).click()
    await expect(page.getByRole('list', { name: 'Thread root' }).locator('.delivery')).toHaveText('Sent to the coordinator')
    await expect(page.locator('body')).not.toContainText(/\bseen\b/i)
  })

  test('A message the bridge has not sent reads as not delivered after 10 minutes, and as not connected while T3 refuses every call', async ({ page, host }) => {
    await page.clock.install()
    host.t3?.failAll('not-connected')
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await expect(page.locator('.composer-hint')).toHaveText('The coordinator is not connected, so it waits on the board.')
    await composer(page, 'Message #global').fill('Rotate the backup drive.')
    await composer(page, 'Message #global').press('Enter')
    const line = rows(page, 'Open messages in #global').locator('.delivery')
    await expect(line).toHaveText('Coordinator not connected')
    await host.pass()
    expect(host.t3?.accepted.send).toBe(0)

    // T3 is back, but the bridge has not run: saved, and after 10 minutes not delivered.
    host.t3?.failAll(null)
    host.t3?.failNext({ kind: 'definite' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(line).toHaveText('Saved to the board')
    await page.clock.runFor(10 * 60_000)
    await expect(line).toHaveText('Not delivered to the coordinator')
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(line).toHaveText('Sent to the coordinator')
  })

  test('A reply in a work thread gets no delivery line, since one from before the bridge was on is never sent', async ({ page, host }) => {
    await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.' })
    await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
    await host.pass()
    await open(page, host, '#/global?tab=work&thread=work-1')
    await composer(page, 'Answer laptop-claude').fill('Use port 4101.')
    await composer(page, 'Answer laptop-claude').press('Enter')
    await expect(page.getByRole('list', { name: 'Replies' })).toContainText('Use port 4101.')
    await expect(page.locator('.thread-pane .delivery')).toHaveCount(0)
  })
})

test.describe('delivery lines with a coordinator', () => {
  test.use({ hostOptions: { t3: 'connected' } })

  test('A message from before the bridge was on never reads as not delivered, however old', async ({ page, host }) => {
    await page.clock.install()
    // Written before the bridge's first run: first enable leaves it unsent, and it has no record.
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Written before the bridge.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await page.clock.runFor(11 * 60_000)
    await expect(rows(page, 'Open messages in #global').locator('.delivery')).toHaveText('Saved to the board')
  })

  test('A forwarded answer in a work thread reads Sent to the coordinator, and the thread still waits for the agent', async ({ page, host }) => {
    await host.pass()
    await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.' })
    await host.submit({ ...agent, rid: 'ask-1', root: 'work-1', kind: 'ask', text: 'Which port?' })
    await host.pass()
    await open(page, host, '#/global?tab=work&thread=work-1')
    await composer(page, 'Answer laptop-claude').fill('Use port 4101.')
    await composer(page, 'Answer laptop-claude').press('Enter')
    await host.pass()
    await page.reload()
    const answer = page.getByRole('list', { name: 'Replies' }).locator('li.msg', { hasText: 'Use port 4101.' })
    await expect(answer.locator('.delivery')).toHaveText('Sent to the coordinator')
    await expect(page.locator('.composer-hint')).toHaveText('Waiting for the agent.')
  })

  test('A send whose answer was lost reads Delivery uncertain, and Send again sends it once', async ({ page, host }) => {
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    // The day's first message starts the coordinator thread; the next one is a send.
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    // Only the bridge's read of the thread passes; the send acts and its answer is lost.
    host.t3?.failNext({ kind: 'lost' })
    await host.pass()
    await page.reload()
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.locator('.delivery')).toHaveText('Sending again')
    await expect(row.getByRole('button', { name: 'Send again' })).toHaveCount(0)
    // A new token session, so T3's request dedupe can't hide a second send.
    host.t3?.changeNamespace()
    await host.pass()
    await page.reload()
    await expect(row.locator('.delivery')).toHaveText('Sent to the coordinator')
    // The lost send had reached T3: the resend found its attempt key and sent no second copy.
    expect(host.t3?.messages('thread-1').filter(({ text }) => text.includes('Lost in flight.'))).toHaveLength(1)
  })

  test('Send again after an unknown answer sends the same request again, so the bridge sends once', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    const requests: string[] = []
    page.on('request', (request) => {
      const body = request.postDataJSON() as { kind?: string; rid?: string } | null
      if (request.url().endsWith('/api/ui/posts') && body?.kind === 'resend') requests.push(body.rid ?? '')
    })
    // The app takes the request, and its answer is lost: the UI can't tell whether it was taken.
    host.dropNextWriteResponse()
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.getByRole('alert')).toBeVisible()
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.locator('.delivery')).toHaveText('Sending again')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toBe(requests[0])
    // The bridge took that request; its send times out too, so the delivery is held again.
    host.t3?.failNext({ kind: 'ok' }, { kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    // Another click whose answer is lost, and no retry: the next poll shows the bridge took it.
    host.dropNextWriteResponse()
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.getByRole('alert')).toBeVisible()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Sending again')
    host.t3?.failNext({ kind: 'ok' }, { kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    // A click in this new held spell is a new request, which the bridge sends.
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.locator('.delivery')).toHaveText('Sending again')
    expect(requests).toHaveLength(4)
    expect(requests[3]).not.toBe(requests[2])
    host.t3?.changeNamespace()
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Sent to the coordinator')
    expect(host.t3?.messages('thread-1').filter(({ text }) => text.includes('Lost in flight.'))).toHaveLength(1)
  })

  test('Send again whose check of the earlier send fails says it waits for T3 to check, then sends', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.locator('.delivery')).toHaveText('Sending again')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Waiting for T3 to check the earlier send')
    await expect(row.getByRole('button', { name: 'Send again' })).toHaveCount(0)
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Sent to the coordinator')
  })

  test('A held message older than 50 waiting ones still reads Delivery uncertain, with Send again', async ({ page, host }) => {
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Held, older than the rest.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    // 51 newer messages that no pass has taken up yet, written through the UI route.
    const rids = Array.from({ length: 51 }, () => `ui-${randomUUID()}`)
    const statuses = await page.evaluate(async (all) => Promise.all(all.map(async (rid, n) => (await fetch('/api/ui/posts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'msg', rid, text: `Waiting message ${n + 1}.` }),
    })).status)), rids)
    expect(new Set(statuses)).toEqual(new Set([201]))
    await page.reload()
    const held = rows(page, 'Open messages in #global').filter({ hasText: 'Held, older than the rest.' })
    await expect(held.locator('.delivery')).toHaveText('Delivery uncertain')
    await expect(held.getByRole('button', { name: 'Send again' })).toBeVisible()
  })

  test('A send whose answer is in flight reads Waiting for T3 to confirm, however old, with no Send again', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    // The bridge's answer for every message asked about: a try T3 has not confirmed yet.
    await page.route('**/api/ui/deliveries?*', (route) => {
      const rids = new URL(route.request().url()).searchParams.getAll('rid')
      return route.fulfill({ json: { deliveries: Object.fromEntries(rids.map((rid) => [rid, 'confirming'])) } })
    })
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('On its way.')
    await composer(page, 'Message #global').press('Enter')
    await page.clock.runFor(11 * 60_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'On its way.' })
    await expect(row.locator('.delivery')).toHaveText('Waiting for T3 to confirm')
    await expect(row.getByRole('button', { name: 'Send again' })).toHaveCount(0)
  })

  test('A lost Send again that the bridge sent and lost again between two polls is not replayed: the next click is a new request', async ({ page, host }) => {
    // A paused clock: only the test's runFor polls, so no poll lands between the click and the bridge pass.
    const now = Date.now()
    await page.clock.install({ time: now - 60_000 })
    await page.clock.pauseAt(now)
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    const requests: string[] = []
    page.on('request', (request) => {
      const body = request.postDataJSON() as { kind?: string; rid?: string } | null
      if (request.url().endsWith('/api/ui/posts') && body?.kind === 'resend') requests.push(body.rid ?? '')
    })
    host.dropNextWriteResponse()
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.getByRole('alert')).toBeVisible()
    // Before the next poll the bridge sends that request, and its answer is lost too.
    host.t3?.failNext({ kind: 'ok' }, { kind: 'timeout' })
    // The same pass folds an agent's question. The row already reads Delivery uncertain, so it can't
    // show the poll landed; the Needs you count can, and the app applies it with the resend count.
    await host.submit({ ...agent, rid: 'work-poll', kind: 'work', channel: 'work', text: 'Marks the poll.' })
    await host.submit({ ...agent, rid: 'ask-poll', root: 'work-poll', kind: 'ask', text: 'Did the poll land?' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Needs you 1' })).toBeVisible()
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    await row.getByRole('button', { name: 'Send again' }).click()
    await expect(row.locator('.delivery')).toHaveText('Sending again')
    expect(requests).toHaveLength(2)
    expect(requests[1]).not.toBe(requests[0])
    const before = host.t3?.calls.send ?? 0
    await host.pass()
    expect(host.t3?.calls.send).toBe(before + 1)
  })

  test('A send T3 refuses reads Paused: T3 refuses this send; Stop trying, once confirmed, gives it up', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('T3 refuses this one.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'definite' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'T3 refuses this one.' })
    await expect(row.locator('.delivery')).toHaveText('Paused: T3 refuses this send')
    await expect(row.getByRole('button', { name: 'Send again' })).toHaveCount(0)
    await row.getByRole('button', { name: 'Stop trying' }).click()
    // Stopping can't be undone, so it asks once more.
    await expect(row).toContainText('The coordinator will not get this message.')
    await row.getByRole('button', { name: 'Keep trying' }).click()
    await expect(row.locator('.delivery')).toHaveText('Paused: T3 refuses this send')
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await expect(row.locator('.delivery')).toHaveText('Stopped: T3 refused this send')
    await expect(row.getByRole('button', { name: 'Stop trying' })).toHaveCount(0)
  })

  test('A Send again whose check keeps failing offers Stop trying; once confirmed, it stops and says delivery could not be confirmed', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await row.getByRole('button', { name: 'Send again' }).click()
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Waiting for T3 to check the earlier send')
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await expect(row).toContainText('devchat will stop trying. An earlier try may already have reached T3.')
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await expect(row.locator('.delivery')).toHaveText('Stopped trying; delivery could not be confirmed')
    const sends = host.t3?.calls.send
    await host.pass()
    expect(host.t3?.calls.send).toBe(sends)
  })

  test('Stop trying a send whose Send again T3 refuses says an earlier try may already have reached T3', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    // The first try's answer never comes, and no read shows it.
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await row.getByRole('button', { name: 'Send again' }).click()
    // The bridge's read before the resend passes; T3 refuses the resend.
    host.t3?.failNext({ kind: 'ok' }, { kind: 'definite' })
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(row.locator('.delivery')).toHaveText('Paused: T3 refuses this send')
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await expect(row).toContainText('devchat will stop trying. An earlier try may already have reached T3.')
    await expect(row).not.toContainText('The coordinator will not get this message.')
  })

  test('A send left Delivery uncertain offers Stop trying beside Send again; its confirmation says an earlier try may have reached T3', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'Lost in flight.' })
    await expect(row.locator('.delivery')).toHaveText('Delivery uncertain')
    await expect(row.getByRole('button', { name: 'Send again' })).toHaveCount(1)
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await expect(row).toContainText('devchat will stop trying. An earlier try may already have reached T3.')
    await row.getByRole('button', { name: 'Stop trying' }).click()
    await expect(row.locator('.delivery')).toHaveText('Stopped trying; delivery could not be confirmed')
    const sends = host.t3?.calls.send
    await host.pass()
    expect(host.t3?.calls.send).toBe(sends)
  })

  test('A failed deliveries read keeps the last delivery lines and the rest of the page', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('Lost in flight.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'timeout' })
    await host.pass()
    await page.clock.runFor(15_000)
    const list = rows(page, 'Open messages in #global')
    const lost = list.filter({ hasText: 'Lost in flight.' }).locator('.delivery')
    await expect(lost).toHaveText('Delivery uncertain')
    await page.route('**/api/ui/deliveries?*', (route) => route.fulfill({ status: 500, json: { error: 'the board did not answer' } }))
    await composer(page, 'Message #global').fill('Shown all the same.')
    await composer(page, 'Message #global').press('Enter')
    await expect(list.filter({ hasText: 'Shown all the same.' })).toHaveCount(1)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(lost).toHaveText('Delivery uncertain')
  })

  test('A held message whose coordinator thread is gone reads that its delivery could not be confirmed', async ({ page, host }) => {
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Starts the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await composer(page, 'Message #global').fill('T3 took it; the answer was lost.')
    await composer(page, 'Message #global').press('Enter')
    host.t3?.failNext({ kind: 'lost' })
    await host.pass()
    host.t3?.removeThread('thread-1')
    await host.pass()
    await page.reload()
    const row = rows(page, 'Open messages in #global').filter({ hasText: 'T3 took it' })
    await expect(row.locator('.delivery')).toHaveText('Thread is gone; delivery could not be confirmed')
    await expect(row.getByRole('button', { name: 'Send again' })).toHaveCount(0)
  })

  test('A message whose coordinator thread is gone reads Not delivered: thread is gone', async ({ page, host }) => {
    await host.pass()
    await open(page, host, '#/global?tab=messages')
    await composer(page, 'Message #global').fill('Goes to the thread.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    host.t3?.removeThread('thread-1')
    await composer(page, 'Message #global').fill('Its thread is gone.')
    await composer(page, 'Message #global').press('Enter')
    await host.pass()
    await page.reload()
    await expect(rows(page, 'Open messages in #global').locator('.delivery')).toHaveText(['Sent to the coordinator', 'Not delivered: thread is gone'])
  })
})

test('With push off on the host, Needs you offers no notifications and no service worker is installed', async ({ page, host }) => {
  await fakePushService(page, host)
  await open(page, host)
  await expect(page.getByText('Nothing needs you.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Turn on notifications' })).toHaveCount(0)
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0)
})

test.describe('with push on', () => {
  test.use({ hostOptions: { push: true } })

  const blocked = async (host: UiHost, n: number) => {
    await host.submit({ ...agent, rid: `work-${n}`, kind: 'work', channel: 'work', text: `Migrate table ${n}.` })
    await host.submit({ ...agent, rid: `ask-${n}`, root: `work-${n}`, kind: 'ask', block: 1, text: 'May I drop the old table?' })
    await host.pass()
  }

  test('Turn on notifications subscribes this device, and a blocked ask then pushes the fixed text once; Turn off stops it', async ({ page, host }) => {
    await fakePushService(page, host)
    await open(page, host)
    await expect(page.getByRole('status').filter({ hasText: 'Get a notification on this device when an agent is waiting on you.' })).toBeVisible()
    await page.getByRole('button', { name: 'Turn on notifications' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Notifications are on for this device.' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Turn off' })).toBeFocused()

    await blocked(host, 1)
    await host.pass()
    expect(host.pushes).toEqual([{ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', text: 'An agent is waiting on you' }])

    // A reload reads the same state from the browser's subscription.
    await page.reload()
    await page.getByRole('button', { name: 'Turn off' }).click()
    await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeFocused()
    await blocked(host, 2)
    expect(host.pushes).toHaveLength(1)
  })

  test('A device the host no longer keeps reads off after a reload, though the browser kept its subscription, and Turn on enrolls it again', async ({ page, host }) => {
    await fakePushService(page, host)
    await open(page, host)
    await page.getByRole('button', { name: 'Turn on notifications' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Notifications are on for this device.' })).toBeVisible()

    // The host forgets the device; the browser keeps its subscription and the key it was made with.
    await page.evaluate(() => fetch('/api/ui/push/subscriptions', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device' }) }))
    await page.reload()
    await expect(page.getByRole('status').filter({ hasText: 'Get a notification on this device when an agent is waiting on you.' })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('devchat-test-push'))).not.toBeNull()
    await blocked(host, 1)
    expect(host.pushes).toEqual([])

    await page.getByRole('button', { name: 'Turn on notifications' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Notifications are on for this device.' })).toBeVisible()
    await blocked(host, 2)
    // Both items: the first still waited on a device when this one came back.
    expect(host.pushes).toEqual([1, 2].map(() => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', text: 'An agent is waiting on you' })))
  })

  test('An open page reads off at its next refresh once the host no longer keeps the device', async ({ page, host }) => {
    await fakePushService(page, host)
    await page.clock.install()
    await open(page, host)
    await page.getByRole('button', { name: 'Turn on notifications' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Notifications are on for this device.' })).toBeVisible()

    await page.evaluate(() => fetch('/api/ui/push/subscriptions', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device' }) }))
    await page.clock.runFor(15_000)
    await expect(page.getByRole('status').filter({ hasText: 'Get a notification on this device when an agent is waiting on you.' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible()
  })

  test('A slow check spans refreshes as the only one out, and its false answer reads off', async ({ page, host }) => {
    await fakePushService(page, host)
    const held: Route[] = []
    await page.route('**/api/ui/push/subscribed', (route) => void held.push(route))
    await open(page, host)
    await page.getByRole('button', { name: 'Turn on notifications' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Notifications are on for this device.' })).toBeVisible()
    await expect.poll(() => held.length).toBe(1)

    await page.evaluate(() => fetch('/api/ui/push/subscriptions', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device' }) }))
    // Two refreshes while the check is out, as the browser coming back on line starts them.
    for (let n = 0; n < 2; n++) {
      const read = page.waitForResponse('**/api/ui/needs-you')
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await read
    }
    // The first check gets the app's real answer.
    await held[0]?.continue()
    await expect(page.getByRole('status').filter({ hasText: 'Get a notification on this device when an agent is waiting on you.' })).toBeVisible()
    expect(held).toHaveLength(1)
  })

  test('Notifications the browser blocks say where to allow them, with no button', async ({ page, host }) => {
    await fakePushService(page, host, { permission: 'denied' })
    await open(page, host)
    await expect(page.getByRole('status').filter({ hasText: "Notifications are blocked for devchat. Allow them in this browser's site settings to turn them on." })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Turn on notifications' })).toHaveCount(0)
  })

  test('A subscription the host refuses is dropped in the browser too, and the reason shows', async ({ page, host }) => {
    await fakePushService(page, host)
    await page.route('**/api/ui/push/subscriptions', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"full","refused":"full"}' }))
    await open(page, host)
    await page.getByRole('button', { name: 'Turn on notifications' }).click()
    await expect(page.getByRole('alert')).toHaveText('Not turned on: This host already sends notifications to 20 devices. Turn them off on one you no longer use.')
    await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('devchat-test-push'))).toBeNull()
  })

  test('With the service worker installed, an outage still shows the offline notice and keeps the page', async ({ page, host }) => {
    await fakePushService(page, host)
    await page.clock.install()
    await open(page, host)
    await page.evaluate(() => navigator.serviceWorker.ready)
    await takeHostDown(page, host)
    await page.clock.runFor(15_000)
    await expect(page.getByRole('status').filter({ hasText: "Offline: devchat can't be reached." })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Turn on notifications' })).toBeDisabled()
  })
})

test.describe('the dev host at localhost', () => {
  test.use({ hostOptions: { loopbackAliases: ['localhost'] } })
  test('reads and writes at localhost as at 127.0.0.1', async ({ page, host }) => {
    const local = host.urls.find((url) => url.startsWith('http://localhost:'))!
    await page.goto(`${local}#/global`)
    const field = composer(page, 'New todo in #global')
    await expect(page.getByText('No open todos in #global.')).toBeVisible()
    await field.fill('Back up the photos.')
    await field.press('Enter')
    await expect(rows(page, 'Open todos in #global')).toHaveCount(1)
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect((await posts(host, 'todos')).map((post) => post.text)).toEqual(['Back up the photos.'])
  })
})

test.describe('a page at an address the host does not take', () => {
  // The dev host names the addresses it takes; `localhost` is not one of them here.
  test.use({ hostOptions: { loopbackAliases: ['devchat.invalid'] } })
  test('the alert names each address the dev host takes, as a link to this view there', async ({ page, host }) => {
    const port = new URL(host.url).port
    await page.goto(`http://localhost:${port}/#/global`)
    const alert = page.getByRole('alert')
    await expect(alert).toHaveText(`devchat doesn't answer at localhost:${port}. Open it at 127.0.0.1:${port} or devchat.invalid:${port}.`)
    await expect(alert.getByRole('link', { name: `127.0.0.1:${port}` })).toHaveAttribute('href', `http://127.0.0.1:${port}/#/global`)
  // The refusal takes the board's place: nothing loads, and there is nowhere to type.
  await expect(page.getByText('Loading…')).toHaveCount(0)
  await expect(page.getByRole('textbox')).toHaveCount(0)
  })
})

test('A page at an address the host does not take says so without naming the host, as the host app answers', async ({ page, host }) => {
  const port = new URL(host.url).port
  await page.goto(`http://localhost:${port}/#/needs-you`)
  await expect(page.getByRole('alert')).toHaveText(`devchat doesn't answer at localhost:${port}. Open it at its tailnet address, the one devchat-host set up.`)
  await expect(page.getByRole('alert').getByRole('link')).toHaveCount(0)
  // The refusal takes the board's place: nothing loads, and there is nowhere to type.
  await expect(page.getByText('Loading…')).toHaveCount(0)
  await expect(page.getByRole('textbox')).toHaveCount(0)
})

/** The bottom edge of each part of a phone screen, in CSS pixels from the top of the viewport. */
const bottomOf = (locator: Locator) => locator.evaluate((element) => element.getBoundingClientRect().bottom)
const topOf = (locator: Locator) => locator.evaluate((element) => element.getBoundingClientRect().top)
const phone = { width: 375, height: 812 }
/**
 * Sets what `visualViewport` reports, as an on-screen keyboard or a pinch zoom would, and fires the
 * resize the browser would; null puts the real values back. Playwright cannot open a soft keyboard.
 */
async function simulateVisualViewport(page: Page, value: { height: number; offsetTop: number; scale: number } | null) {
  await page.evaluate((next) => {
    const viewport = window.visualViewport!
    for (const key of ['height', 'offsetTop', 'scale'] as const) {
      if (next) Object.defineProperty(viewport, key, { configurable: true, get: () => next[key] })
      else delete (viewport as unknown as Record<string, unknown>)[key]
    }
    viewport.dispatchEvent(new Event('resize'))
  }, value)
}
/** Two edges meet, to the device pixel: WebKit's iPhone at 3x can round a sticky edge by a fraction. */
const expectEdge = (actual: number, expected: number) => expect(Math.abs(actual - expected), `${actual} ≈ ${expected}`).toBeLessThanOrEqual(1)

test('On a phone the bottom bar goes to Needs you, the last channel, or the drawer in one tap, and its count follows the board', async ({ page, host }) => {
  await host.seed()
  await page.setViewportSize(phone)
  await open(page, host)
  const bar = page.getByRole('navigation', { name: 'Switch view' })
  const needsYou = bar.getByRole('link', { name: 'Needs you, 2 waiting', exact: true })
  await expect(needsYou).toHaveAttribute('aria-current', 'page')
  await expect(needsYou).toHaveText('Needs you 2')
  // Before any channel, the channel item is #global.
  await bar.getByRole('link', { name: '#global', exact: true }).click()
  await expect(page.getByRole('heading', { name: '#global', level: 1 })).toBeVisible()
  await expect(bar.getByRole('link', { name: '#global', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(needsYou).not.toHaveAttribute('aria-current')

  // A channel picked in the drawer becomes the bar's channel, on the tab it was left on.
  await bar.getByRole('button', { name: 'Channels', exact: true }).click()
  const drawer = page.getByRole('dialog', { name: 'devchat' })
  await drawer.getByRole('link', { name: '#devchat', exact: true }).click()
  // The drawer takes taps outside it until it has finished closing.
  await expect(drawer).toHaveCount(0)
  await page.getByRole('tab', { name: 'Work' }).click()
  await needsYou.click()
  await expect(page.getByRole('heading', { name: 'Needs you', level: 1 })).toBeVisible()
  await bar.getByRole('link', { name: '#devchat', exact: true }).click()
  await expect(page.getByRole('heading', { name: '#devchat', level: 1 })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Work' })).toHaveAttribute('aria-selected', 'true')

  // Each item is a 44px touch target, and the keyboard reaches each with a visible ring.
  for (const item of await bar.locator(':scope > *').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  await bar.getByRole('button', { name: 'Channels', exact: true }).focus()
  await page.keyboard.press('Shift+Tab')
  const channel = bar.getByRole('link', { name: '#devchat', exact: true })
  await expect(channel).toBeFocused()
  expect(await channel.evaluate((link) => getComputedStyle(link).outlineStyle)).toBe('solid')

  // A new question raises the count at the next read, here the one the browser coming back on line makes.
  await host.submit({ ...agent, rid: 'work-new', kind: 'work', channel: 'work', text: 'Pick a port.' })
  await host.submit({ ...agent, rid: 'ask-new', root: 'work-new', kind: 'ask', text: 'Which port?' })
  await host.pass()
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(bar.getByRole('link', { name: 'Needs you, 3 waiting', exact: true })).toBeVisible()
})

test('On the desktop there is no bottom bar, and the sidebar and the composer keep their places', async ({ page, host }) => {
  await host.seed()
  await page.setViewportSize({ width: 1280, height: 800 })
  await open(page, host, '#/global')
  await expect(page.locator('.tabbar')).toBeHidden()
  await expect(page.locator('.appbar')).toBeHidden()
  await expect(page.getByRole('complementary', { name: 'devchat' })).toBeVisible()
  expect((await page.locator('.sidebar').boundingBox())!.width).toBe(240)
  // The composer is the foot of the view's own column, not pinned to the screen.
  expect(await page.locator('.view-foot').evaluate((foot) => getComputedStyle(foot).position)).toBe('static')
  expect(await bottomOf(page.locator('.view-foot'))).toBe(800)
})

for (const { tab, label } of [{ tab: '', label: 'New todo in #global' }, { tab: '?tab=messages', label: 'Message #global' }]) {
  test(`On a phone the ${label} composer sits at the screen's foot above the bottom bar, which hides while it has focus @composer`, async ({ page, host }) => {
    await page.setViewportSize(phone)
    await open(page, host, `#/global${tab}`)
    const foot = page.locator('.view-foot')
    const bar = page.getByRole('navigation', { name: 'Switch view' })
    await expect(bar).toBeVisible()
    // An empty channel still puts its composer at the foot, right on the bar, and the bar at the screen's edge.
    expectEdge(await bottomOf(bar), phone.height)
    expectEdge(await bottomOf(foot), await topOf(bar))

    await composer(page, label).focus()
    await expect(bar).toBeHidden()
    expectEdge(await bottomOf(foot), phone.height)
    // Above the keyboard, at any zoom: a keyboard shrinks the visual viewport, and the composer
    // follows the visible edge, here at 1 and while pinch-zoomed to 1.5.
    for (const keyboard of [{ height: 512, offsetTop: 0, scale: 1 }, { height: 240, offsetTop: 120, scale: 1.5 }]) {
      await simulateVisualViewport(page, keyboard)
      expectEdge(await bottomOf(foot), keyboard.offsetTop + keyboard.height)
    }
    await simulateVisualViewport(page, null)
    expectEdge(await bottomOf(foot), phone.height)

    await page.getByRole('heading', { name: '#global', level: 1 }).click()
    await expect(bar).toBeVisible()
    expectEdge(await bottomOf(foot), await topOf(bar))
  })
}

test('On a phone a long list scrolls behind the pinned composer, and its last row ends above it @composer', async ({ page, host }) => {
  for (let n = 1; n <= 30; n++) await host.submit({ ...agent, rid: `todo-${n}`, kind: 'todo', channel: 'todos', text: `Todo ${n}.` })
  await host.pass()
  await page.setViewportSize(phone)
  await open(page, host, '#/global')
  const foot = page.locator('.view-foot')
  const bar = page.getByRole('navigation', { name: 'Switch view' })
  await page.evaluate(() => window.scrollTo(0, 0))
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(phone.height)
  expectEdge(await bottomOf(foot), await topOf(bar))
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  expectEdge(await bottomOf(foot), await topOf(bar))
  const last = rows(page, 'Open todos in #global').last()
  await expect(last).toContainText('Todo 30.')
  expect(await bottomOf(last)).toBeLessThanOrEqual(await topOf(foot))

  // Tabbing down the list from the top scrolls each focused row fully into view above the footer (WCAG
  // 2.4.11), and still does once a long draft has made the footer taller.
  for (const draft of ['', 'One\nTwo\nThree\nFour']) {
    if (draft) {
      await composer(page, 'New todo in #global').fill(draft)
      await expect.poll(async () => (await foot.boundingBox())!.height).toBeGreaterThan(100)
    }
    await page.evaluate(() => window.scrollTo(0, 0))
    await rows(page, 'Open todos in #global').first().getByRole('link').focus()
    for (let n = 2; n <= 30; n++) {
      await page.keyboard.press('Tab')
      const row = page.locator('li:has(> a:focus)')
      await expect(row).toContainText(`Todo ${n}.`)
      expect(await topOf(row), `Todo ${n} top`).toBeGreaterThanOrEqual(0)
      expect(await bottomOf(row), `Todo ${n} bottom, draft ${JSON.stringify(draft)}`).toBeLessThanOrEqual(await topOf(foot))
    }
  }
})

test('On a phone the reply composer of an open thread sits above the bottom bar @composer', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'work-1', kind: 'work', channel: 'work', text: 'Ship the exporter.' })
  await host.pass()
  await page.setViewportSize(phone)
  await open(page, host, '#/global?tab=work&thread=work-1')
  const reply = page.locator('.thread-pane > .composer')
  const bar = page.getByRole('navigation', { name: 'Switch view' })
  await expect(reply.getByRole('textbox')).toBeVisible()
  expectEdge(await bottomOf(bar), phone.height)
  expectEdge(await bottomOf(reply), await topOf(bar))
  await reply.getByRole('textbox').focus()
  await expect(bar).toBeHidden()
  expectEdge(await bottomOf(reply), phone.height)
})

test('On a phone the bar remembers the last channel across a reload, and falls back to #global without storage', async ({ page, host }) => {
  await page.setViewportSize(phone)
  const bar = page.getByRole('navigation', { name: 'Switch view' })
  await open(page, host, '#/repo/example/devchat?tab=work')
  await open(page, host, '#/needs-you')
  await page.reload()
  await expect(bar.getByRole('link', { name: '#devchat', exact: true })).toHaveAttribute('href', '#/repo/example/devchat?tab=work')

  // Storage that throws, as in a locked-down private window: the bar still works, from #global.
  const blocked = await page.context().newPage()
  await blocked.setViewportSize(phone)
  await blocked.addInitScript(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError') } }))
  const errors: string[] = []
  blocked.on('pageerror', (error) => errors.push(error.message))
  await open(blocked, host, '#/needs-you')
  const blockedBar = blocked.getByRole('navigation', { name: 'Switch view' })
  await expect(blockedBar.getByRole('link', { name: '#global', exact: true })).toBeVisible()
  await open(blocked, host, '#/repo/example/devchat')
  await expect(blockedBar.getByRole('link', { name: '#devchat', exact: true })).toHaveAttribute('aria-current', 'page')
  expect(errors).toEqual([])
  await blocked.close()
})

test('At 375px a thread link at an address the host does not take still shows the refusal', async ({ page, host }) => {
  await page.setViewportSize(phone)
  const port = new URL(host.url).port
  await page.goto(`http://localhost:${port}/#/global?thread=seed-work-1`)
  await expect(page.getByRole('alert')).toContainText(`devchat doesn't answer at localhost:${port}.`)
  await expect(page.getByRole('alert')).toBeInViewport()
})

test('A refusal that follows an outage replaces the offline notice and the board', async ({ page, host }) => {
  await open(page, host, '#/global')
  await takeHostDown(page, host)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  const offline = page.getByRole('status').filter({ hasText: "Offline: devchat can't be reached." })
  await expect(offline).toBeVisible()
  // The host comes back answering at another address only, as after a move to a new tailnet name.
  host.setReachable(true)
  await page.route('**/api/ui/**', (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'wrong host' }) }))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByRole('alert')).toContainText("devchat doesn't answer at")
  await expect(offline).toHaveCount(0)
  await expect(page.getByRole('textbox')).toHaveCount(0)
})

test('A refusal stays until a read succeeds: a failed read after it does not bring back the board', async ({ page, host }) => {
  await open(page, host, '#/global')
  await page.route('**/api/ui/**', (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'wrong host' }) }))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  const refusal = page.getByRole('alert').filter({ hasText: "devchat doesn't answer at" })
  await expect(refusal).toBeVisible()
  // The next read fails some other way: the page still can't trust what it showed, so the refusal stays.
  await page.unroute('**/api/ui/**')
  await page.route('**/api/ui/**', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'the board did not answer' }) }))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.waitForResponse((response) => response.url().includes('/api/ui/') && response.status() === 500)
  await expect(refusal).toBeVisible()
  await expect(page.getByRole('textbox')).toHaveCount(0)
  // A read that succeeds brings the board back.
  await page.unroute('**/api/ui/**')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(refusal).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'New todo in #global' })).toBeVisible()
})

test('A saved channel the page cannot link to falls back to #global, and the page still renders', async ({ page, host }) => {
  await page.setViewportSize(phone)
  // A repo segment with a lone surrogate parses as a route, but cannot be encoded back into one.
  await page.addInitScript(() => localStorage.setItem('devchat:last-channel', '#/repo/example/a\uD800b'))
  await open(page, host, '#/needs-you')
  await expect(page.getByRole('navigation', { name: 'Switch view' }).getByRole('link', { name: '#global', exact: true })).toBeVisible()
})

test.describe('the T3 connection notice, with a token that ends in 2 days', () => {
  test.use({ hostOptions: { t3: 'expiring' } })

  test('says when the connection ends and which code to make; a new code connects it again and the notice goes', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/needs-you')
    const notice = page.locator('.t3-notice')
    await expect(notice).toContainText("devchat's connection to T3 ends on")
    await expect(notice).toContainText('Choose Auto, then Get code')
    await notice.getByRole('textbox', { name: 'T3 approval code' }).fill('AUTO-DEVCHAT00001')
    await notice.getByRole('button', { name: 'Connect' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Connected to T3' })).toHaveCount(1)
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(notice).toHaveCount(0)
  })
})

test.describe('the T3 connection notice, when T3 does not answer its status check', () => {
  test.use({ hostOptions: { t3: 'unanswered' } })

  test('says T3 is not answering and asks for no code: the token may still be good', async ({ page, host }) => {
    await host.pass()
    await open(page, host, '#/needs-you')
    const notice = page.locator('.t3-notice')
    await expect(notice).toContainText("T3 isn't answering, so messages wait on the board. devchat tries again on its own.")
    await expect(notice.getByRole('textbox')).toHaveCount(0)
    await expect(notice.getByRole('button', { name: 'Connect' })).toHaveCount(0)
  })
})

test.describe('the T3 connection notice, not connected', () => {
  test.use({ hostOptions: { t3: 'not-connected' } })

  test('says messages wait; a code T3 refuses says so without repeating it, and a good one connects', async ({ page, host }) => {
    await page.clock.install()
    await host.pass()
    await open(page, host, '#/needs-you')
    const notice = page.locator('.t3-notice')
    await expect(notice).toContainText("devchat isn't connected to T3, so messages wait on the board.")
    await notice.getByRole('textbox', { name: 'T3 approval code' }).fill('no good')
    await notice.getByRole('button', { name: 'Connect' }).click()
    await expect(notice.getByRole('alert')).toHaveText('T3 refused this code. Make a new one at the level shown, and paste it within 5 minutes: each code works once.')
    await notice.getByRole('textbox', { name: 'T3 approval code' }).fill('AUTO-DEVCHAT00001')
    await notice.getByRole('button', { name: 'Connect' }).click()
    await host.pass()
    await page.clock.runFor(15_000)
    await expect(notice).toHaveCount(0)
  })
})

test.describe('the T3 connection notice, when the connect answer is a redirect', () => {
  test.use({ hostOptions: { t3: 'not-connected' } })

  test('the code is not carried on to where the redirect points', async ({ page, host }) => {
    const carried: string[] = []
    page.on('request', (request) => { if (request.url().includes('/api/ui/elsewhere')) carried.push(`${request.method()} ${request.postData() ?? ''}`) })
    await page.route('**/api/ui/t3/connect', (route) => route.fulfill({ status: 307, headers: { location: '/api/ui/elsewhere' } }))
    await host.pass()
    await open(page, host, '#/needs-you')
    const notice = page.locator('.t3-notice')
    await notice.getByRole('textbox', { name: 'T3 approval code' }).fill('AUTO-DEVCHAT00001')
    await notice.getByRole('button', { name: 'Connect' }).click()
    await expect(notice.getByRole('alert')).toBeVisible()
    expect(carried).toEqual([])
  })
})

test.describe('the T3 connection notice, mode denied', () => {
  test.use({ hostOptions: { t3: 'mode-denied' } })

  test('says the coordinator thread runs above devchat\'s level, with no code field', async ({ page, host }) => {
    await host.pass()
    await open(page, host, '#/needs-you')
    const notice = page.locator('.t3-notice')
    await expect(notice).toContainText("it runs in a mode above devchat's Auto access. Lower that thread's mode in T3")
    await expect(notice.getByRole('textbox')).toHaveCount(0)
  })
})

// The Guidance tab (D3.2), over the seed's guidance records.

/** The live guidance roots in a channel, by their text. */
async function guidance(host: UiHost, channel: string) {
  const { threads } = await host.owner.threads({ channel, limit: 100 })
  return new Map(threads.map(({ message }) => message).filter((message) => !message.deleted && message.re === null).map((message) => [message.text, message.labels]))
}
const guideList = (page: Page, name = 'Guidance in Global') => page.getByRole('list', { name, exact: true }).locator(':scope > li')
const guideItem = (page: Page, text: string) => page.locator('.guide-record').filter({ has: page.getByText(text, { exact: true }) })

test('Guidance opens from the sidebar and from the phone drawer; its picker lists Global and allowlisted repos only; an empty one says so', async ({ page, host }) => {
  await host.seedGuidance()
  await page.setViewportSize({ width: 1280, height: 800 })
  await open(page, host, '#/needs-you')
  await page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Guidance' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Guidance' })).toBeVisible()
  await expect(guideList(page)).toHaveCount(4)
  // Pinned first, then newest first; retired records below, replaced ones folded away.
  await expect(guideList(page).first()).toContainText('Run the full test suite before you open a pull request.')
  await expect(guideList(page, 'Retired guidance in Global')).toHaveCount(2)
  await expect(page.getByRole('list', { name: 'Replaced guidance in Global' })).toBeHidden()
  await page.getByText('Replaced by an edit · 1').click()
  await expect(guideList(page, 'Replaced guidance in Global')).toContainText('Keep pull request descriptions under ten lines.')
  const picker = page.getByRole('combobox', { name: 'Scope' })
  await expect(picker.locator('option')).toHaveText(['Global', 'example/annoterm', 'example/devchat'])
  await picker.selectOption('guide/gh/example/devchat')
  await expect(page).toHaveURL(/#\/guidance\?channel=guide%2Fgh%2Fexample%2Fdevchat$/)
  await expect(guideList(page, 'Guidance in example/devchat')).toHaveCount(2)
  await picker.selectOption('guide/gh/example/annoterm')
  await expect(page.getByText('No guidance in example/annoterm yet.')).toBeVisible()
  // On a phone the drawer holds Guidance beside Needs you; the bottom bar keeps its three items.
  await page.setViewportSize({ width: 375, height: 812 })
  await open(page, host, '#/needs-you')
  await expect(page.getByRole('navigation', { name: 'Switch view' }).locator(':scope > *')).toHaveCount(3)
  await page.getByRole('button', { name: 'Channels', exact: true }).click()
  await page.getByRole('dialog', { name: 'devchat' }).getByRole('link', { name: 'Guidance' }).click()
  await expect(page.getByRole('dialog', { name: 'devchat' })).toBeHidden()
  await expect(page.locator('.appbar h1')).toHaveText('Guidance')
  await expect(guideList(page)).toHaveCount(4)
})

test('Edit saves the edited text as a new explicit record and keeps the old one as replaced; the 400 limit and [confirmed] keep Save off', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const old = 'Write the commit subject in the imperative mood.'
  const next = 'Write the commit subject in the imperative mood, under 60 characters.'
  await guideItem(page, old).getByRole('button', { name: 'Edit' }).click()
  const field = page.getByRole('textbox', { name: 'Edit guidance' })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue(old)
  await expect(page.getByText(`${old.length} of 400 characters`)).toBeVisible()
  const save = page.getByRole('button', { name: 'Save' })
  await field.fill('a'.repeat(401))
  await expect(field).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByText('401 of 400 characters: shorten it by 1.')).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: 'Over the 400-character limit' })).toBeAttached()
  await expect(save).toBeDisabled()
  await field.fill(`${next} [confirmed]`)
  await expect(page.getByText('Guidance can’t hold the marker [confirmed]. Remove it to save.')).toBeVisible()
  await expect(save).toBeDisabled()
  const before = host.writes.length
  await field.fill(next)
  await save.click()
  await expect(field).toBeHidden()
  await expect(guideItem(page, next)).toContainText('Set by you')
  await expect(page.locator(`#${await guideItem(page, next).locator('.guide-text').getAttribute('id')}`)).toBeFocused()
  await expect(page.getByRole('status').filter({ hasText: 'Saved the edit as a new record' })).toBeAttached()
  // The board: a new active explicit record, and the old one superseded by it.
  const records = await guidance(host, 'guide/global')
  const written = records.get(next)!
  expect([written.state, written.origin, written.act]).toEqual(['active', 'explicit', '1'])
  expect(written.rid).toMatch(/^g-[0-9a-f]{32}$/)
  expect([records.get(old)!.state, records.get(old)!['superseded-by']]).toEqual(['superseded', written.rid])
  // One write, which carried no label, `by`, or marker.
  const sent = host.writes.slice(before).map((body) => JSON.parse(body) as Record<string, unknown>)
  expect(sent).toHaveLength(1)
  expect(Object.keys(sent[0]!).sort()).toEqual(['act', 'channel', 'kind', 'rid', 'target', 'text'])
  await page.getByText('Replaced by an edit · 2').click()
  await expect(guideList(page, 'Replaced guidance in Global').filter({ hasText: old })).toContainText('Replaced')
})

test('Retire moves a record to Retired and Undo restores it; Pin and Unpin keep act; each write is the board’s', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const text = 'Write the commit subject in the imperative mood.'
  await guideItem(page, text).getByRole('button', { name: 'Pin' }).click()
  await expect(guideItem(page, text).getByText('Pinned')).toBeVisible()
  expect((await guidance(host, 'guide/global')).get(text)).toMatchObject({ pin: '1', act: '1', state: 'active' })
  await guideItem(page, text).getByRole('button', { name: 'Unpin' }).click()
  await expect(guideItem(page, text).getByRole('button', { name: 'Pin' })).toBeVisible()
  expect((await guidance(host, 'guide/global')).get(text)?.pin).toBeUndefined()
  await guideItem(page, text).getByRole('button', { name: 'Retire' }).click()
  await expect(guideList(page, 'Retired guidance in Global').filter({ hasText: text })).toContainText('Retired')
  expect((await guidance(host, 'guide/global')).get(text)).toMatchObject({ state: 'withdrawn', act: '2' })
  await guideItem(page, text).getByRole('button', { name: 'Undo' }).click()
  await expect(guideList(page).filter({ hasText: text })).toBeVisible()
  expect((await guidance(host, 'guide/global')).get(text)).toMatchObject({ state: 'active', act: '3' })
})

test('A write the board finds stale reloads the record and says so; an open edit keeps its draft', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const text = 'Write the commit subject in the imperative mood.'
  await expect(guideItem(page, text)).toBeVisible()
  // Every read of the page's first load has finished, so the records stay as read until a write.
  await page.waitForLoadState('networkidle')
  // Another device retires the record and restores it, after the page read it at act 1.
  const id = (await host.owner.threads({ channel: 'guide/global', text, limit: 5 })).threads[0]!.message.id
  await host.owner.label(id, { set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } })
  await host.owner.label(id, { set: { state: 'active', act: '3' }, if: { state: 'withdrawn', act: '2' } })
  await guideItem(page, text).getByRole('button', { name: 'Retire' }).click()
  await expect(guideItem(page, text).locator('.alert')).toHaveText('Not saved: this guidance changed since it loaded. It now shows the current version.')
  expect((await guidance(host, 'guide/global')).get(text)).toMatchObject({ state: 'active', act: '3' })
  // Now at act 3, the same Retire goes through.
  await guideItem(page, text).getByRole('button', { name: 'Retire' }).click()
  await expect(guideList(page, 'Retired guidance in Global').filter({ hasText: text })).toBeVisible()
  // An edit begun before another write: Save is refused, the draft stays, and the record shows its new state.
  const other = 'Run the full test suite before you open a pull request.'
  await guideItem(page, other).getByRole('button', { name: 'Edit' }).click()
  await page.getByRole('textbox', { name: 'Edit guidance' }).fill('Run the whole test suite before every pull request.')
  const otherId = (await host.owner.threads({ channel: 'guide/global', text: other, limit: 5 })).threads[0]!.message.id
  await host.owner.label(otherId, { set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } })
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(guideItem(page, other).locator('.alert')).toContainText('Not saved: this guidance changed since it loaded.')
  await expect(page.getByRole('textbox', { name: 'Edit guidance' })).toHaveValue('Run the whole test suite before every pull request.')
  await expect(guideItem(page, other).getByText('Retired', { exact: true })).toBeVisible()
  expect([...(await guidance(host, 'guide/global')).keys()]).not.toContain('Run the whole test suite before every pull request.')
})

test('A failed guidance read shows why; a link to a channel devchat does not list offers Global', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance?channel=guide/gh/other/tools')
  await expect(page.getByRole('alert')).toContainText("devchat doesn't list this guidance channel")
  await page.getByRole('link', { name: 'Show Global guidance' }).click()
  await expect(guideList(page)).toHaveCount(4)
  await page.route('**/api/ui/guide*', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"board unreachable"}' }))
  await open(page, host, '#/guidance?channel=guide/gh/example/devchat')
  await expect(page.getByRole('alert')).toContainText('devchat refused a read (500): board unreachable')
})

test('Guidance on a board with none yet says so', async ({ page, host }) => {
  await open(page, host, '#/guidance')
  await expect(page.getByText('No guidance in Global yet.')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Scope' }).locator('option')).toHaveText(['Global'])
})

test('A stale answer that carries the replacement record leaves the draft on the edited record’s act', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const text = 'Write the commit subject in the imperative mood.'
  await guideItem(page, text).getByRole('button', { name: 'Edit' }).click()
  await page.getByRole('textbox', { name: 'Edit guidance' }).fill('Write the commit subject in the imperative mood, briefly.')
  // The first save meets a replacement another writer changed: the answer carries that record, at act 7.
  let first = true
  await page.route('**/api/ui/posts', async (route) => {
    if (!first) return route.continue()
    first = false
    const body = { error: 'changed', refused: 'stale', record: { id: '99', channel: 'guide/global', text: 'Another record.', labels: { rid: 'g-77777777777777777777777777777777', state: 'active', act: '7', subject: 'commit-messages', origin: 'explicit', created: '2026-12-01' }, createdAt: '2026-12-01T00:00:00.000Z' } }
    await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(guideItem(page, text).locator('.alert')).toContainText('changed since it loaded')
  // Saved again, the edit still holds on the edited record's act 1, and goes through.
  const before = host.writes.length
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('textbox', { name: 'Edit guidance' })).toBeHidden()
  expect((JSON.parse(host.writes[before]!) as { act: string | null }).act).toBe('1')
})

test('While Save is in flight the edit field is read-only, so a keystroke then cannot be lost', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const text = 'Write the commit subject in the imperative mood.'
  const draft = 'Write the commit subject in the imperative mood, briefly.'
  await guideItem(page, text).getByRole('button', { name: 'Edit' }).click()
  const field = page.getByRole('textbox', { name: 'Edit guidance' })
  await field.fill(draft)
  let release = () => {}
  const held = new Promise<void>((done) => { release = done })
  await page.route('**/api/ui/posts', async (route) => {
    await held
    await route.continue()
  })
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(field).toHaveAttribute('readonly', '')
  await field.press('End')
  await page.keyboard.type(' More.')
  await expect(field).toHaveValue(draft)
  release()
  await expect(field).toBeHidden()
  expect([...(await guidance(host, 'guide/global')).keys()]).toContain(draft)
})

test('While a Guidance save is in flight every other action waits, so its answer cannot close a draft opened since', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const text = 'Write the commit subject in the imperative mood.'
  const other = guideItem(page, 'Run the full test suite before you open a pull request.')
  await guideItem(page, text).getByRole('button', { name: 'Edit' }).click()
  await page.getByRole('textbox', { name: 'Edit guidance' }).fill('Write the commit subject in the imperative mood, briefly.')
  let release = () => {}
  const held = new Promise<void>((done) => { release = done })
  await page.route('**/api/ui/posts', async (route) => {
    await held
    await route.continue()
  })
  await page.getByRole('button', { name: 'Save' }).click()
  for (const name of ['Edit', 'Retire', 'Unpin']) await expect(other.getByRole('button', { name })).toBeDisabled()
  await expect(guideItem(page, 'Ask before running a database migration.').getByRole('button', { name: 'Undo' })).toBeDisabled()
  release()
  await expect(page.getByRole('textbox', { name: 'Edit guidance' })).toBeHidden()
  // Once the save answers, the other record's actions come back, and a draft opened there stays open.
  await other.getByRole('button', { name: 'Edit' }).click()
  await expect(other.getByRole('textbox', { name: 'Edit guidance' })).toHaveValue('Run the full test suite before you open a pull request.')
})

test('While a Guidance save is in flight, Cancel and Escape wait, so a save that fails keeps its draft', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const edited = guideItem(page, 'Write the commit subject in the imperative mood.')
  await edited.getByRole('button', { name: 'Edit' }).click()
  const draft = 'Use an imperative verb in the commit subject.'
  const field = edited.getByRole('textbox', { name: 'Edit guidance' })
  await field.fill(draft)
  let fail = () => {}
  const held = new Promise<void>((done) => { fail = done })
  await page.route('**/api/ui/posts', async (route) => {
    await held
    await route.abort()
  })
  await edited.getByRole('button', { name: 'Save' }).click()
  await expect(edited.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  await field.press('Escape')
  await expect(field).toBeVisible()
  fail()
  await expect(edited.getByRole('status').filter({ hasText: "Not saved: devchat can't be reached." })).toBeVisible()
  await expect(field).toHaveValue(draft)
  await expect(edited.getByRole('button', { name: 'Cancel' })).toBeEnabled()
})

test('A Guidance save that never answers times out: the actions come back, and Save again sends the same request ID', async ({ page, host }) => {
  await host.seedGuidance()
  await page.clock.install()
  await open(page, host, '#/guidance')
  const edited = guideItem(page, 'Write the commit subject in the imperative mood.')
  const other = guideItem(page, 'Run the full test suite before you open a pull request.')
  await edited.getByRole('button', { name: 'Edit' }).click()
  await edited.getByRole('textbox', { name: 'Edit guidance' }).fill('Use an imperative verb in the commit subject.')
  let end = () => {}
  const never = new Promise<void>((done) => { end = done })
  await page.route('**/api/ui/posts', async (route) => {
    await never
    await route.abort()
  }, { times: 1 })
  const first = page.waitForRequest('**/api/ui/posts')
  await edited.getByRole('button', { name: 'Save' }).click()
  const sent = (await first).postDataJSON() as { rid: string }
  await expect(other.getByRole('button', { name: 'Edit' })).toBeDisabled()
  await page.clock.runFor(30_000)
  await expect(edited.getByRole('status').filter({ hasText: "Not saved: devchat didn't answer in time." })).toBeVisible()
  await expect(other.getByRole('button', { name: 'Edit' })).toBeEnabled()
  const again = page.waitForRequest('**/api/ui/posts')
  await edited.getByRole('button', { name: 'Save' }).click()
  expect(((await again).postDataJSON() as { rid: string }).rid).toBe(sent.rid)
  await expect(edited.getByRole('textbox', { name: 'Edit guidance' })).toBeHidden()
  end()
})

test('An edit that saved only in part says so, closes its editor, shows both records, and keeps the draft to copy', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const text = 'Write the commit subject in the imperative mood.'
  const draft = 'Use an imperative verb in the commit subject.'
  const edited = guideItem(page, text)
  await edited.getByRole('button', { name: 'Edit' }).click()
  await edited.getByRole('textbox', { name: 'Edit guidance' }).fill(draft)
  // The edit lands; another device retires its replacement before the app's read, which answers incomplete.
  await page.route('**/api/ui/posts', async (route) => {
    const landed = await route.fetch()
    const { record } = await landed.json() as { record: { id: string; labels: Record<string, string> } }
    const act = Number(record.labels.act)
    await host.owner.label(record.id, { set: { state: 'withdrawn', act: String(act + 1) }, if: { state: 'active', act: String(act) } })
    const now = (await host.owner.threads({ channel: 'guide/global', text, limit: 5 })).threads[0]!.message
    await route.fulfill({ status: 409, json: { error: 'incomplete', refused: 'incomplete', record: { ...now, createdAt: now.createdAt } } })
  }, { times: 1 })
  await edited.getByRole('button', { name: 'Save' }).click()
  const notice = edited.getByRole('status').filter({ hasText: 'Saved only in part: check both records below.' })
  await expect(notice).toBeVisible()
  await expect(notice).toContainText(`Your edit: “${draft}”`)
  await expect(page.getByRole('textbox', { name: 'Edit guidance' })).toBeHidden()
  // Both records show as they are: the edited one under Replaced, opened for its notice; the replacement under Retired.
  await expect(edited.getByText('Replaced', { exact: true })).toBeVisible()
  await expect(guideItem(page, draft).getByText('Retired', { exact: true })).toBeVisible()
})

test('While a Guidance save is in flight, a script submitting the form sends no second request', async ({ page, host }) => {
  await host.seedGuidance()
  await open(page, host, '#/guidance')
  const edited = guideItem(page, 'Write the commit subject in the imperative mood.')
  await edited.getByRole('button', { name: 'Edit' }).click()
  await edited.getByRole('textbox', { name: 'Edit guidance' }).fill('Use an imperative verb in the commit subject.')
  const sent: string[] = []
  let release = () => {}
  const held = new Promise<void>((done) => { release = done })
  await page.route('**/api/ui/posts', async (route) => {
    sent.push((route.request().postDataJSON() as { rid: string }).rid)
    await held
    await route.continue()
  })
  await edited.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => sent.length).toBe(1)
  await edited.locator('form.guide-edit').evaluate((form: HTMLFormElement) => form.requestSubmit())
  // Give a second request time to reach the route before the first one answers.
  await page.waitForTimeout(300)
  release()
  await expect(edited.getByRole('textbox', { name: 'Edit guidance' })).toBeHidden()
  expect(sent).toHaveLength(1)
})

test('A Guidance read that fails alone says so, and keeps the records it already showed', async ({ page, host }) => {
  await host.seedGuidance()
  await page.route('**/api/ui/guide*', (route) => route.fulfill({ status: 502 }))
  await open(page, host, '#/guidance')
  await expect(page.getByRole('alert')).toContainText("devchat can't be reached")
  await expect(page.getByText('Loading…')).toBeHidden()
  await page.unroute('**/api/ui/guide*')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(guideList(page)).toHaveCount(4)
  await expect(page.getByRole('alert')).toBeHidden()
  await page.route('**/api/ui/guide*', (route) => route.fulfill({ status: 502 }))
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByRole('alert')).toContainText("devchat can't be reached")
  await expect(guideList(page)).toHaveCount(4)
})

test('The scope picker fills the phone toolbar, and a record’s alert is as wide as its edit field', async ({ page, host }) => {
  await host.seedGuidance()
  await page.setViewportSize({ width: 375, height: 812 })
  await open(page, host, '#/guidance?channel=guide/gh/example/annoterm')
  const picker = page.getByRole('combobox', { name: 'Scope' })
  const toolbar = (await page.locator('.toolbar').boundingBox())!
  const select = (await picker.boundingBox())!
  // The select runs to the toolbar's end padding (16px), past its own content.
  expect(toolbar.x + toolbar.width - (select.x + select.width)).toBeLessThanOrEqual(17)
  await page.setViewportSize({ width: 1280, height: 800 })
  await open(page, host, '#/guidance')
  await page.waitForLoadState('networkidle')
  const text = 'Write the commit subject in the imperative mood.'
  await guideItem(page, text).getByRole('button', { name: 'Edit' }).click()
  const id = (await host.owner.threads({ channel: 'guide/global', text, limit: 5 })).threads[0]!.message.id
  await host.owner.label(id, { set: { state: 'withdrawn', act: '2' }, if: { state: 'active', act: '1' } })
  await host.owner.label(id, { set: { state: 'active', act: '3' }, if: { state: 'withdrawn', act: '2' } })
  await page.getByRole('button', { name: 'Save' }).click()
  const alert = guideItem(page, text).locator('.alert')
  await expect(alert).toBeVisible()
  const field = page.getByRole('textbox', { name: 'Edit guidance' })
  expect((await alert.boundingBox())!.width).toBeCloseTo((await field.boundingBox())!.width, 0)
})

test('Each todo and work row shows its origin on a muted second line, and the thread pane shows it too', async ({ page, host }) => {
  await host.seed()
  const origin = (list: string) => rows(page, list).locator('.row-origin')
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    await open(page, host, '#/repo/example/devchat?tab=work')
    await expect(origin('Open work items in #devchat')).toHaveText([
      'desktop · Claude Code · thread 0d6a71fb',
      'desktop · Codex · thread 4b9e2c17',
      'laptop · T3 Code · thread a3f81c0e',
    ])
    // The row's link reads as the item's text alone; the origin is not part of its name.
    await expect(rows(page, 'Open work items in #devchat').first().getByRole('link')).toHaveAccessibleName('devchat: build the web UI')
    // Each row is a whole number of pixels tall: a fractional one makes a long list's scroll extent
    // fractional, and WebKit, which rounds it, then leaves the last row under a phone's pinned composer.
    const heights = await rows(page, 'Open work items in #devchat').evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height))
    expect(heights.filter((height) => !Number.isInteger(height)), `row heights at ${width}px: ${heights.join(', ')}`).toEqual([])
    await open(page, host, '#/repo/example/devchat?tab=todos')
    await expect(origin('Open todos in #devchat')).toHaveText(['laptop', 'laptop · Claude Code', 'You · devchat'])
    await open(page, host, '#/global?tab=todos')
    await expect(origin('Open todos in #global')).toHaveText(['Origin not recorded'])
    // A long machine name ends in an ellipsis inside the row, never wider than the page.
    await open(page, host, '#/repo/example/annoterm?tab=work')
    const long = origin('Open work items in #annoterm').first()
    await expect(long).toHaveText('build-workstation-in-the-back-office-rack · Claude Code · thread e52b7d14')
    expect(await long.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(width === 375)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
  await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-3')
  await expect(page.locator('#thread-pane .thread-origin')).toHaveText('desktop · Codex · thread 4b9e2c17')
})

test.describe('with T3 connected', () => {
  test.use({ hostOptions: { t3: 'connected' } })

  test('An origin line shows the T3 thread\'s title and T3\'s harness once the app read them, and the short thread ID until then', async ({ page, host }) => {
    await host.seed()
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      await open(page, host, '#/repo/example/devchat?tab=work')
      await expect(rows(page, 'Open work items in #devchat').locator('.row-origin')).toHaveText([
        // T3 has no such thread in the seed: the short ID stays.
        'desktop · Claude Code · thread 0d6a71fb',
        'desktop · Codex · Docs preview deploys for pull requests',
        // The client said T3 Code; T3 runs the thread under Claude, and T3 wins.
        'laptop · Claude Code · Restore the board from a backup',
        // The items whose answers the bridge watches.
        'desktop · Codex · Check how long a board restore takes',
        'desktop · Codex · Upgrade the board to Board 0.57',
        'desktop · Codex · Fix the flaky push test',
        'desktop · Codex · Trim the export size',
      ])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    }
    await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-3')
    await expect(page.locator('#thread-pane .thread-origin')).toHaveText('desktop · Codex · Docs preview deploys for pull requests')
  })
})

test.describe('with T3 connected, answers to a root\'s own thread', () => {
  test.use({ hostOptions: { t3: 'connected' } })

  test('An answer in a work thread names the thread and machine it goes to: delivered, link expired, offline, and sending', async ({ page, host }) => {
    await host.seed()
    const answer = (text: string) => page.getByRole('list', { name: 'Replies' }).locator('li.msg', { hasText: text }).locator('.delivery')
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-3')
      await expect(answer('Only for pull requests.')).toHaveText('Delivered to Docs preview deploys for pull requests on desktop')
      await expect(answer('Only for pull requests.').locator('.icon')).toHaveCount(1)
      await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-4')
      await expect(answer('Into a fresh board, please.')).toHaveText('Not sent: the link to laptop expired')
      await open(page, host, '#/global?tab=work&thread=seed-work-6')
      await expect(answer('Yes, keep it for a month.')).toHaveText('Waiting: server is offline')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    }
    expect(host.t3?.messages('4b9e2c17-8a3d-4e6f-b1c2-7d5a9f0e3c28').map(({ text }) => text.split('\n', 1)[0]))
      .toEqual(['[devchat delivery] id=ui-00000000-0000-4000-8000-000000000001'])
    // A second reply waits behind the first, so the two arrive in order: it reads as sending.
    const reply = page.getByRole('textbox', { name: /^Reply to / })
    await reply.fill('And label it.')
    await reply.press('Enter')
    await host.pass()
    await page.reload()
    await expect(answer('And label it.')).toHaveText('Sending to Rotate the nightly backup on server…')
    await expect(answer('Yes, keep it for a month.')).toHaveText('Waiting: server is offline')
  })

  test('Once delivered, an answer says what came of the thread\'s turn: waiting for it, answered with the mirrored final message, ended, or no answer yet', async ({ page, host }) => {
    await host.seed()
    const answer = (text: string) => page.getByRole('list', { name: 'Replies' }).locator('li.msg', { hasText: text }).locator('.delivery')
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-21')
      await expect(answer('Yes, both drives.')).toHaveText('Delivered · no answer yet')
      await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-22')
      await expect(answer('After the release.')).toHaveText('Delivered · waiting for the thread\'s turn')
      await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-24')
      await expect(answer('Keep them, but compress.')).toHaveText('Delivered · the thread\'s turn ended without an answer')
      await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-23')
      await expect(answer('Yes, wait for it.')).toHaveText('Answered')
      await expect(answer('Yes, wait for it.').locator('.icon')).toHaveCount(1)
      // The turn's final message, which the app wrote as the thread's note.
      await expect(page.getByRole('list', { name: 'Replies' }).locator('li.msg').last()).toContainText('The push test now waits for the subscription write')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    }
  })

  test('A board whose only delivery is forwarded still reads its watch: the answer goes from Delivered to Answered', async ({ page, host }) => {
    const fake = host.t3
    if (!fake) throw new Error('the host runs no T3')
    const thread = '5d8a0c62-bf71-42de-a0c5-a1624fbd7e58'
    host.setLinks([{ environmentId: 'env-desktop', label: 'desktop', status: 'reachable', access: 'full-access', expiresAt: new Date(Date.now() + 86_400_000).toISOString() }])
    fake.addThread({ threadId: thread, title: 'Fix the flaky push test', providerInstanceId: 'codex', environmentId: 'env-desktop' })
    const by = { v: 1, by: 'desktop-codex', machine: 'desktop', harness: 'codex', repo: 'example/devchat' } as const
    await host.submit({ ...by, rid: 'work-x', kind: 'work', channel: 'work', text: 'Fix the flaky push test', thread })
    await host.submit({ v: 1, by: by.by, rid: 'ask-x', root: 'work-x', kind: 'ask', text: 'Wait for the subscription write?' })
    await host.pass()
    const answer = page.getByRole('list', { name: 'Replies' }).locator('li.msg', { hasText: 'Yes, wait for it.' }).locator('.delivery')
    await open(page, host, '#/repo/example/devchat?tab=work&thread=work-x')
    await composer(page, 'Answer desktop-codex').fill('Yes, wait for it.')
    await composer(page, 'Answer desktop-codex').press('Enter')
    await expect(answer).toHaveText(/^Sending to/)
    await host.pass()
    await page.reload()
    await expect(answer).toHaveText('Delivered to Fix the flaky push test on desktop')
    const run = fake.runs(thread).at(-1)?.runId ?? ''
    fake.post(thread, 'assistant', 'The test now waits for the write.', { runId: run })
    fake.setRun(run, 'completed')
    // One pass sees the turn complete; the next mirrors its final message.
    await host.pass()
    await host.pass()
    await page.reload()
    await expect(answer).toHaveText('Answered')
    await expect(page.getByRole('list', { name: 'Replies' }).locator('li.msg').last()).toContainText('The test now waits for the write.')
  })
})

test('An origin line shows whichever parts a root has, as plain text, and cuts a thread at 8 characters, not code units', async ({ page, host }) => {
  await host.submit({ ...agent, rid: 'origin-odd', kind: 'work', channel: 'work', text: 'Odd labels.', machine: '<svg onload=x>', thread: '1234567😀suffix' })
  await host.submit({ ...agent, rid: 'origin-partial', kind: 'work', channel: 'work', text: 'No machine.', harness: 'codex', thread: '0d6a71fb-more' })
  await host.submit({ ...agent, rid: 'origin-none', kind: 'work', channel: 'work', text: 'No origin.' })
  // A harness devchat does not know, as a later host might write it, shows no name.
  await host.owner.post('work', { id: 'origin-unknown', text: 'Unknown harness.', labels: {
    rid: 'origin-unknown', status: 'open', by: 'agent', machine: 'laptop', harness: '__proto__', thread: '0d6a71fb-more',
  } })
  await host.pass()
  await page.setViewportSize({ width: 375, height: 800 })
  await open(page, host, '#/global?tab=work')
  // Soft, so one run reports every form that renders wrong.
  const origin = (text: string) => rows(page, 'Open work items in #global').filter({ hasText: text }).locator('.row-origin')
  await expect.soft(origin('Odd labels.')).toHaveText('<svg onload=x> · thread 1234567😀')
  await expect(origin('Odd labels.').locator('*')).toHaveCount(0)
  await expect.soft(origin('No machine.')).toHaveText('Codex · thread 0d6a71fb')
  await expect.soft(origin('No origin.')).toHaveText('Origin not recorded')
  await expect.soft(origin('Unknown harness.')).toHaveText('laptop · thread 0d6a71fb')
  await open(page, host, '#/global?tab=work&thread=origin-odd')
  await expect(page.locator('#thread-pane .thread-origin')).toHaveText('<svg onload=x> · thread 1234567😀')
  await expect(page.locator('#thread-pane .thread-origin *')).toHaveCount(0)
})
