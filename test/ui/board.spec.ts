import type { Thread, ThreadSummary } from '../../ui/src/api.ts'
import { expect, open, test } from './fixtures.ts'

const board = '#/items/board'
const list = '#/items/list'
const projectName = 'example/project'

test.beforeEach(async ({ host }) => {
  await host.seedItems()
})

test('Board columns follow the folded groups and a question can stay In progress', async ({ page, host }) => {
  await open(page, host, board)
  const main = page.getByRole('main')
  const column = (name: string) => main.getByRole('region', { name: new RegExp('^' + name) })
  await expect(column('Planned').getByRole('link', { name: 'Check the backup schedule' })).toBeVisible({ timeout: 3_000 })
  await expect(column('In progress').getByRole('link', { name: 'Review the export checklist' })).toBeVisible()
  await expect(column('In progress').getByRole('listitem').filter({ hasText: 'Check the export format' })).toContainText('Question')
  await expect(column('Blocked').getByRole('link', { name: 'Verify the next restore' })).toBeVisible()
  await expect(column('Done').getByRole('link', { name: 'Document the restore settings' })).toBeVisible()
  await expect(column('Done').getByRole('link', { name: 'All 1 done' })).toBeVisible()
})

test('A recent comment on an old Done item does not bring it into the last seven days', async ({ page, host }) => {
  const rid = 'ui-10000000-0000-4000-8000-000000000003'
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString()
  let closeDate = old
  await page.route('**/api/ui/items', async (route) => {
    const response = await route.fetch()
    const body: { threads: ThreadSummary[] } = await response.json()
    const item = body.threads.find(({ message }) => message.labels.rid === rid)!
    item.message.createdAt = old
    await route.fulfill({ response, json: body })
  })
  await page.route('**/api/ui/thread?rid=' + rid, async (route) => {
    const response = await route.fetch()
    const thread: Thread = await response.json()
    thread.root.createdAt = old
    const close = thread.replies.find(({ labels }) => labels.kind === 'done')!
    close.createdAt = closeDate
    await route.fulfill({ response, json: thread })
  })
  await open(page, host, board)
  const done = page.getByRole('region', { name: 'Done', exact: true })
  const card = done.getByRole('link', { name: 'Document the restore settings' })
  await expect(done.getByText('Nothing done in the last 7 days.')).toBeVisible()
  await expect(card).toHaveCount(0)
  await done.getByRole('link', { name: 'All 1 done' }).click()
  await expect(card).toBeVisible()

  closeDate = new Date().toISOString()
  await open(page, host, board)
  await page.reload()
  await expect(done.getByRole('link', { name: 'Last 7 days' })).toHaveCount(0)
  await expect(card).toBeVisible()
})

test('Board filters survive reload and search finds text inside a reply', async ({ page, host }) => {
  await open(page, host, board)
  const main = page.getByRole('main')
  const project = main.getByRole('combobox', { name: 'Project' })
  const machine = main.getByRole('combobox', { name: 'Machine' })
  await expect(project).toBeVisible({ timeout: 3_000 })
  await project.selectOption(projectName)
  await machine.selectOption({ label: 'laptop' })
  await expect(main.getByRole('link', { name: 'Review the export checklist' })).toHaveCount(0)
  await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toHaveCount(0)
  await expect(main.getByRole('link', { name: 'Check the export format' })).toBeVisible()
  await page.reload()
  await expect(project).toHaveValue(projectName)
  await expect(machine).toHaveValue('machine:laptop')
  const search = main.getByRole('searchbox', { name: 'Search items' })
  await search.fill('Keep CSV as the default format?')
  await search.press('Enter')
  await expect(main.getByRole('link', { name: 'Check the export format' })).toBeVisible()
  await expect(main.getByRole('link', { name: 'Verify the backup checksum' })).toHaveCount(0)
  await page.reload()
  await expect(search).toHaveValue('Keep CSV as the default format?')
  await expect(main.getByRole('link', { name: 'Check the export format' })).toBeVisible()
})

test('List groups by project and expands a project beyond five rows', async ({ page, host }) => {
  await host.submit({ v: 1, by: 'laptop-codex', kind: 'item', rid: 'board-sixth', channel: 'work', repo: projectName, text: 'Check the snapshot log' })
  await host.pass()
  await open(page, host, list)
  const main = page.getByRole('main')
  await expect(main.getByRole('combobox', { name: 'Group by' })).toBeVisible({ timeout: 3_000 })
  await main.getByRole('combobox', { name: 'Group by' }).selectOption('project')
  await expect(page).toHaveURL(/group=project/)
  const section = main.locator('details').filter({ has: page.locator('summary').getByText('project', { exact: true }) })
  await expect(section.getByRole('listitem')).toHaveCount(5)
  await expect(section.getByText(/needs? you/)).toBeVisible()
  await section.getByRole('button', { name: 'Show 1 more' }).click()
  await expect(section.getByRole('listitem')).toHaveCount(6)
})

test.describe('Board on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true })

  for (const width of [320, 390]) {
    test(`One column fits at ${width}px, and filter sheet fields stay at 16px @composer`, async ({ page, host }) => {
      await page.setViewportSize({ width, height: 844 })
      await open(page, host, '#/items/in-progress')
      const main = page.getByRole('main')
      const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
      const columns = main.getByRole('radiogroup', { name: 'Column', exact: true })
      await expect(columns.getByRole('radio', { name: 'In progress' })).toBeChecked({ timeout: 3_000 })
      await expect(main.getByRole('region')).toHaveCount(1)
      await expect(main.getByRole('link', { name: 'Review the export checklist' })).toBeVisible()
      await expect(main.getByRole('link', { name: 'Verify the next restore' })).toHaveCount(0)
      await columns.getByRole('radio', { name: 'In progress' }).press('ArrowLeft')
      await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()
      expect(await fits()).toBe(true)

      const filters = main.getByRole('button', { name: 'Filters' })
      await filters.click()
      const dialog = page.getByRole('dialog', { name: 'Filters' })
      await expect(dialog.getByRole('combobox', { name: 'Project' })).toBeVisible()
      const sizes = await dialog.locator('input, select, textarea').evaluateAll((fields) =>
        fields.map((field) => parseFloat(getComputedStyle(field).fontSize)))
      expect(sizes).toHaveLength(3)
      for (const size of sizes) expect(size).toBeGreaterThanOrEqual(16)
      await dialog.getByRole('combobox', { name: 'Machine' }).selectOption({ label: 'No thread' })
      expect(await fits()).toBe(true)
      await dialog.getByRole('button', { name: 'Show 4 items' }).click()
      await expect(dialog).toBeHidden()
      await expect(main.getByRole('button', { name: 'Filters (1 active)' })).toBeFocused()
      await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()

      await main.getByRole('radio', { name: 'List', exact: true }).click()
      const byProject = main.getByRole('radiogroup', { name: 'Group by' }).getByRole('radio', { name: 'Project' })
      await byProject.click()
      await expect(page).toHaveURL(/#\/items\/list\?.*group=project/)
      await expect(byProject).toBeChecked()
      await expect(main.locator('summary').getByText('project', { exact: true })).toBeVisible()
      expect(await fits()).toBe(true)
    })
  }
})
