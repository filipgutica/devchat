import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'
import { expect, open, test } from './fixtures.ts'

// Send work (hub plan §3.4, §3.5) over the seed's in-memory T3: desktop is online with repos, laptop's
// link expired, server is offline, and studio (the host) has no repo devchat may show.
test.use({ hostOptions: { t3: 'connected' } })

const messages = '#/repo/example/devchat?tab=messages'
const sheetOf = (page: Page) => page.getByRole('dialog', { name: 'Send work' })
const rootLine = (page: Page) => page.getByRole('list', { name: 'Thread root' }).locator('.delivery')

test('Send work starts a T3 thread from the keyboard, then opens its work item', async ({ page, host }) => {
  await host.seed()
  await open(page, host, messages)
  // Send work waits for the page's first read of the coordinator's state.
  await expect(page.getByRole('button', { name: 'Send work' })).toBeEnabled()
  await page.getByRole('button', { name: 'Send work' }).focus()
  await page.keyboard.press('Enter')
  const sheet = sheetOf(page)
  await expect(sheet.getByRole('radio', { name: /laptop/ })).toBeDisabled()
  await expect(sheet.getByRole('radio', { name: /server/ })).toBeDisabled()
  // Focus moves to the first online machine once the machines arrive; Space picks it.
  const desktop = sheet.getByRole('radio', { name: /desktop/ })
  await expect(desktop).toBeFocused()
  await page.keyboard.press('Space')
  await expect(desktop).toBeChecked()
  // The channel's repo is picked, and only repos on the allowlist are offered.
  const repo = sheet.getByRole('combobox', { name: 'Repo' })
  await expect(repo.locator('option')).toHaveText(['example/annoterm', 'example/devchat'])
  await expect(repo.locator('option:checked')).toHaveText('example/devchat')
  await page.keyboard.press('Tab')
  await expect(repo).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(sheet.getByRole('radio', { name: /Claude Code/ })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(sheet.getByRole('radio', { name: /Codex/ })).toBeChecked()
  await page.keyboard.press('Tab')
  await expect(sheet.getByRole('textbox', { name: 'Task' })).toBeFocused()
  await page.keyboard.type('Fix the flaky push test.')
  await page.keyboard.press('Enter')
  await page.keyboard.type('It fails one run in ten on CI.')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(sheet.getByRole('button', { name: 'Start thread' })).toBeFocused()
  const before = host.t3?.launched.length ?? 0
  await page.keyboard.press('Enter')

  await expect(sheet).toBeHidden()
  await expect(page.getByRole('status').filter({ hasText: 'Work sent to desktop' })).toBeAttached()
  await expect(page.getByRole('tab', { name: 'Work' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('list', { name: 'Thread root' })).toContainText('Fix the flaky push test.')

  await host.pass()
  expect(host.t3?.launched.slice(before)).toEqual([expect.objectContaining({
    projectId: 'p-devchat', model: 'codex/gpt-6.2-sol', title: 'Fix the flaky push test.', environmentId: 'env-desktop',
  })])
  await page.reload()
  await expect(rootLine(page)).toContainText(/^Started/)
  await expect(page.getByRole('list', { name: 'Thread root' }).locator('.thread-origin')).toHaveText('desktop · Codex · Fix the flaky push test.')
})

test('Send work says what is missing, explains a machine with no repo, and starts nothing until both are there', { tag: '@composer' }, async ({ page, host }) => {
  await host.seed()
  await open(page, host, messages)
  await page.getByRole('button', { name: 'Send work' }).click()
  const sheet = sheetOf(page)
  const start = sheet.getByRole('button', { name: 'Start thread' })
  const before = host.t3?.launched.length ?? 0
  await expect(sheet.getByRole('radio', { name: /desktop/ })).toBeFocused()

  await start.click()
  const machines = sheet.getByRole('group', { name: 'Machine' })
  await expect(machines).toHaveAttribute('aria-invalid', 'true')
  await expect(machines).toHaveAccessibleDescription('Pick an online machine with a repo.')
  await expect(sheet.getByRole('textbox', { name: 'Task' })).toHaveAccessibleDescription('Write what the thread should do.')
  await expect(sheet.getByRole('radio', { name: /desktop/ })).toBeFocused()

  // studio is online, but its T3 has no project devchat may show (P10).
  await sheet.getByRole('radio', { name: /studio/ }).check()
  await expect(sheet.getByRole('combobox', { name: 'Repo' })).toBeDisabled()
  await expect(sheet.getByRole('combobox', { name: 'Repo' })).toHaveAccessibleDescription(/^studio has no repo devchat can use/)
  await sheet.getByRole('textbox', { name: 'Task' }).fill('Tidy the notes.')
  await start.click()
  await expect(sheet.getByText('Pick an online machine with a repo.')).toBeVisible()
  expect(host.t3?.launched.length).toBe(before)

  await sheet.getByRole('radio', { name: /desktop/ }).check()
  await expect(sheet.getByText('Pick an online machine with a repo.')).toBeHidden()
  await start.click()
  await expect(sheet).toBeHidden()
  await host.pass()
  expect(host.t3?.launched.slice(before)).toEqual([expect.objectContaining({ projectId: 'p-devchat', title: 'Tidy the notes.' })])
})

test('Send work shows the repos of the machine picked last, even when an earlier machine\'s answer comes later', async ({ page, host }) => {
  await host.seed()
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route((url) => url.pathname.endsWith('/api/ui/send-work/projects') && url.searchParams.get('machine') === 'desktop', async (route) => {
    await released
    await route.continue()
  }, { times: 1 })
  await open(page, host, messages)
  await page.getByRole('button', { name: 'Send work' }).click()
  const sheet = sheetOf(page)
  const repo = sheet.getByRole('combobox', { name: 'Repo' })
  await sheet.getByRole('radio', { name: /desktop/ }).check()
  await sheet.getByRole('radio', { name: /studio/ }).check()
  await expect(repo).toHaveAccessibleDescription(/^studio has no repo devchat can use/)
  const desktopAnswered = page.waitForResponse((response) => new URL(response.url()).searchParams.get('machine') === 'desktop')
  release()
  await desktopAnswered
  await expect(sheet.getByRole('radio', { name: /studio/ })).toBeChecked()
  await expect(repo).toBeDisabled()
  await expect(repo).toHaveAccessibleDescription(/^studio has no repo devchat can use/)
})

test('Start uncertain warns that sending again may start a second thread; Send again starts none when T3 already did', async ({ page, host }) => {
  await host.seed()
  await open(page, host, '#/repo/example/devchat?tab=work&thread=ui-00000000-0000-4000-8000-000000000032')
  const root = page.getByRole('list', { name: 'Thread root' })
  await expect(rootLine(page)).toContainText('Start uncertain')
  await expect(root).toContainText('Sending again may start a second thread.')
  await expect(root.getByRole('button', { name: 'Stop trying' })).toBeVisible()
  // A reply waits for the thread instead of going to the coordinator.
  await page.getByRole('textbox', { name: 'Reply in this thread', exact: true }).fill('Run them twice.')
  await page.getByRole('textbox', { name: 'Reply in this thread', exact: true }).press('Enter')
  const reply = page.getByRole('list', { name: 'Replies' }).locator('.delivery')
  await expect(reply).toHaveText('Sent once the thread starts')
  await root.getByRole('button', { name: 'Send again' }).click()
  await host.pass()
  await page.reload()
  await expect(rootLine(page)).toContainText(/^Started/)
  await expect(reply).toHaveText(/^Delivered to .* on desktop$/)
  // T3 answers the second try with the thread the lost one started (one `clientRequestId`).
  const started = host.t3?.launched.filter(({ title }) => title === 'Bump Board to 0.57 and run the board tests.') ?? []
  expect(new Set(started.map(({ threadId }) => threadId)).size).toBe(1)
})

test('A launch T3 refuses for its model says so, offers Stop trying, and no second-thread warning or Send again', async ({ page, host }) => {
  await host.seed()
  await open(page, host, '#/repo/example/devchat?tab=work&thread=ui-00000000-0000-4000-8000-000000000034')
  const root = page.getByRole('list', { name: 'Thread root' })
  await expect(rootLine(page)).toHaveText('Paused: the model is not available on that machine')
  await expect(root.getByRole('button', { name: 'Stop trying' })).toBeVisible()
  await expect(root.getByRole('button', { name: 'Send again' })).toHaveCount(0)
  await expect(root).not.toContainText('second thread')
})

test('A reply whose thread is gone offers Start a new thread with this, which opens Send work filled in', async ({ page, host }) => {
  await host.seed()
  await open(page, host, '#/repo/example/devchat?tab=work&thread=seed-work-33')
  const replies = page.getByRole('list', { name: 'Replies' })
  await expect(replies.locator('.delivery')).toContainText('Not delivered: thread is gone')
  await replies.getByRole('button', { name: 'Start a new thread with this' }).click()
  const sheet = sheetOf(page)
  await expect(sheet.getByRole('radio', { name: /desktop/ })).toBeChecked()
  await expect(sheet.getByRole('radio', { name: /desktop/ })).toBeFocused()
  await expect(sheet.getByRole('combobox', { name: 'Repo' }).locator('option:checked')).toHaveText('example/devchat')
  await expect(sheet.getByRole('textbox', { name: 'Task' })).toHaveValue('Yes, and keep the newest ten whatever their age.')
  // Escape closes the sheet and returns focus to what opened it.
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(replies.getByRole('button', { name: 'Start a new thread with this' })).toBeFocused()
})

test.describe('with no coordinator', () => {
  test.use({ hostOptions: {} })

  test('Messages keeps Send work in the composer\'s place, disabled, and says it needs T3 Code', async ({ page, host }) => {
    await open(page, host, messages)
    await expect(page.getByRole('button', { name: 'Send work' })).toBeDisabled()
    await expect(page.getByText('Send work needs T3 Code')).toBeVisible()
  })
})

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Axe finds no WCAG 2.2 A or AA violation in the Send work sheet, with picks and with errors, in ${colorScheme}`, async ({ page, host }) => {
    await host.seed()
    await page.emulateMedia({ colorScheme })
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 })
      await open(page, host, messages)
      await page.getByRole('button', { name: 'Send work' }).click()
      const sheet = sheetOf(page)
      await expect(sheet.getByRole('radio', { name: /desktop/ })).toBeFocused()
      await sheet.getByRole('button', { name: 'Start thread' }).click()
      await expect(sheet.getByText('Write what the thread should do.')).toBeVisible()
      const axe = () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa']).analyze()
      const errors = await axe()
      await sheet.getByRole('radio', { name: /studio/ }).check()
      await expect(sheet.getByText('studio has no repo devchat can use', { exact: false })).toBeVisible()
      const noRepo = await axe()
      await sheet.getByRole('radio', { name: /desktop/ }).check()
      await expect(sheet.getByRole('combobox', { name: 'Repo' })).toBeEnabled()
      const picked = await axe()
      const found = [['errors', errors], ['no repo', noRepo], ['picked', picked]] as const
      expect(found.flatMap(([name, { violations }]) => violations.map(({ id, nodes }) => `${name} at ${width}px: ${id} ${nodes.map((node) => node.target.join(' ')).join(', ')}`))).toEqual([])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await page.keyboard.press('Escape')
      await expect(sheet).toBeHidden()
    }
  })
}
