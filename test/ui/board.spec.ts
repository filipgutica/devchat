import type { Thread, ThreadSummary } from '../../ui/src/api.ts'
import { expect, open, test } from './fixtures.ts'

const board = '#/items/board'
const list = '#/items/list'
const statusList = list + '?group=status'
const projectName = 'example/project'
const seededDone = 'ui-10000000-0000-4000-8000-000000000003'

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
  const rid = seededDone
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString()
  let closeDate = old
  let waitForHistory: Promise<void> | undefined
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
    await waitForHistory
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

  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString()
  closeDate = recent
  let releaseHistory = () => {}
  waitForHistory = new Promise<void>((resolve) => { releaseHistory = resolve })
  await open(page, host, board + '?done=all')
  await page.reload()
  try {
    await expect(card).toBeVisible()
    await expect(card.locator('time')).toHaveCount(0)
  } finally {
    releaseHistory()
  }
  await expect(card.locator('time')).toHaveAttribute('datetime', recent, { timeout: 3_000 })

  await open(page, host, statusList)
  await page.reload()
  const doneRow = page.getByRole('region', { name: 'Done', exact: true }).getByRole('listitem')
    .filter({ hasText: 'Document the restore settings' })
  await expect(doneRow.locator('time')).toHaveAttribute('datetime', recent)
})

test('A slow completion read does not hide another recently finished item', async ({ page, host }) => {
  const rid = seededDone
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString()
  const recent = new Date(Date.now() - 2 * 86_400_000).toISOString()
  await page.route('**/api/ui/items', async (route) => {
    const response = await route.fetch()
    const body: { threads: ThreadSummary[] } = await response.json()
    const item = body.threads.find(({ message }) => message.labels.rid === rid)!
    item.message.createdAt = old
    body.threads.push({
      ...item,
      message: { ...item.message, id: 'slow-item', labels: { ...item.message.labels, rid: 'slow-item', name: 'Another older item' } },
      last: { ...item.last!, id: 'slow-comment' },
    })
    await route.fulfill({ response, json: body })
  })
  await page.route('**/api/ui/thread?rid=' + rid, async (route) => {
    const response = await route.fetch()
    const thread: Thread = await response.json()
    const close = thread.replies.find(({ labels }) => labels.kind === 'done')!
    close.createdAt = recent
    await route.fulfill({ response, json: thread })
  })
  let releaseSlow = () => {}
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve })
  await page.route('**/api/ui/thread?rid=slow-item', async (route) => {
    await slow
    await route.fulfill({ status: 404 })
  })
  try {
    await open(page, host, board)
    const done = page.getByRole('region', { name: 'Done', exact: true })
    const card = done.getByRole('link', { name: 'Document the restore settings' })
    await expect(card.locator('time')).toHaveAttribute('datetime', recent, { timeout: 3_000 })
  } finally {
    releaseSlow()
  }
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

test('Desktop search applies after a pause without Enter', async ({ page, host }) => {
  await open(page, host, board)
  const main = page.getByRole('main')
  await main.getByRole('searchbox', { name: 'Search items' }).fill('Compare the new schedule')
  await expect(page).toHaveURL(/q=Compare\+the\+new\+schedule/)
  await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()
  await expect(main.getByRole('link', { name: 'Check the export format' })).toHaveCount(0)
})

test('A pause between desktop search words preserves the space', async ({ page, host }) => {
  await open(page, host, board)
  const search = page.getByRole('searchbox', { name: 'Search items' })
  await search.fill('export ')
  await expect(page).toHaveURL(/q=export$/)
  await expect(search).toHaveValue('export ')
  await search.press('End')
  await search.pressSequentially('format')
  await expect(page).toHaveURL(/q=export\+format$/)
  await expect(page.getByRole('link', { name: 'Check the export format' })).toBeVisible()
  await page.goBack()
  await expect(search).toHaveValue('export')
})

test('An empty Board search shows the query and can be cleared', async ({ page, host }) => {
  await open(page, host, board + '?q=missing+export+fixture')
  const main = page.getByRole('main')
  const search = main.getByRole('searchbox', { name: 'Search items' })
  await expect(main.getByText('No items match "missing export fixture"', { exact: true })).toBeVisible()
  await expect(main.getByRole('region', { name: 'Planned', exact: true })).toHaveCount(0)
  await expect(main.getByText(/Showing.*missing export fixture/)).toBeVisible()
  const clear = main.getByRole('button', { name: 'Clear filters' })
  expect((await clear.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  await clear.click()
  await expect(search).toHaveValue('')
  await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()
})

test('List shows a single recovery state for filters without a search query', async ({ page, host }) => {
  await open(page, host, list + '?project=&machine=laptop')
  const main = page.getByRole('main')
  await expect(main.getByText('No items match these filters', { exact: true })).toBeVisible()
  await expect(main.getByRole('list')).toHaveCount(0)
  await main.getByRole('button', { name: 'Clear filters' }).click()
  await expect(page).toHaveURL(/#\/items\/list$/)
  await expect(main.locator('summary').getByText('project', { exact: true })).toBeVisible()
})

test('Clear filters cancels an unapplied desktop search', async ({ page, host }) => {
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1_000)
  await open(page, host, list + '?project=&machine=laptop')
  const main = page.getByRole('main')
  const search = main.getByRole('searchbox', { name: 'Search items' })
  const clear = main.getByRole('button', { name: 'Clear filters' })
  await expect(clear).toBeVisible()
  await search.fill('export')
  await clear.press('Enter')
  await expect(page).toHaveURL(/#\/items\/list$/)
  await page.clock.fastForward(180)
  await expect(search).toHaveValue('')
  await expect(page).toHaveURL(/#\/items\/list$/)
})

test('Project search finds matches beyond the global search cap', async ({ page, host }) => {
  // Simulate a full page of matches in another repo. The project's own search still uses the local server.
  const query = 'backup schedule'
  const globalSearch = host.url + 'api/ui/items?q=' + encodeURIComponent(query)
  const response = await page.request.get(globalSearch)
  const { threads }: { threads: ThreadSummary[] } = await response.json()
  const first = threads[0]!
  const archive = Array.from({ length: 50 }, (_, index) => {
    const id = `archive-${index}`
    return {
      ...first,
      last: null,
      message: { ...first.message, id, text: `Check the archive backup schedule ${index}`,
        labels: { ...first.message.labels, rid: id, repo: 'example/archive', name: `Check the archive backup schedule ${index}` } },
    }
  })
  await page.route((url) => url.pathname === '/api/ui/items' && url.searchParams.get('q') === query &&
    !url.searchParams.has('repo'), (route) => route.fulfill({ json: { threads: archive } }))

  await open(page, host, board + '?q=' + encodeURIComponent(query) + '&machine=&project=example%2Fproject')
  const main = page.getByRole('main')
  const planned = main.getByRole('region', { name: 'Planned', exact: true })
  await expect(planned.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible({ timeout: 3_000 })
  await expect(main.getByText(/up to 50 matches before filtering by machine/i)).toHaveCount(0)

  await main.getByRole('combobox', { name: 'Project' }).selectOption({ label: 'All projects' })
  await expect(main.getByRole('link', { name: 'Check the archive backup schedule 49' })).toBeVisible()
  await expect(main.getByText(/up to 50 matches before filtering by machine/i)).toBeVisible()
})

test('List defaults to project and expands a project beyond five rows', async ({ page, host }) => {
  await host.submit({ v: 1, by: 'laptop-codex', kind: 'item', rid: 'board-sixth', channel: 'work', repo: projectName, text: 'Check the snapshot log' })
  await host.pass()
  await open(page, host, list)
  const main = page.getByRole('main')
  const grouping = main.getByRole('combobox', { name: 'Group by' })
  await expect(grouping).toHaveValue('project')
  const section = main.locator('details').filter({ has: page.locator('summary').getByText('project', { exact: true }) })
  await expect(section.getByRole('listitem')).toHaveCount(5)
  await expect(section.getByText('2 need you · 3 in progress', { exact: true })).toBeVisible({ timeout: 3_000 })
  await section.getByRole('button', { name: 'Show 1 more' }).click()
  await expect(section.getByRole('listitem')).toHaveCount(6)
  await grouping.selectOption('status')
  await expect(page).toHaveURL(/group=status/)
  await page.reload()
  await expect(grouping).toHaveValue('status')
})

test('Status List shows five rows per group and offers older Done items', async ({ page, host }) => {
  for (let index = 0; index < 5; index++) {
    await host.submit({ v: 1, by: 'laptop-codex', kind: 'item', rid: `status-planned-${index}`, channel: 'work',
      repo: projectName, text: `Check snapshot ${index}` })
  }
  await host.pass()
  await page.clock.setFixedTime(new Date(Date.now() + 8 * 86_400_000))
  await open(page, host, statusList)
  const main = page.getByRole('main')
  const planned = main.getByRole('region', { name: 'Planned', exact: true })
  await expect(planned.getByRole('listitem')).toHaveCount(5)
  await expect(main.getByRole('heading', { level: 2 })).toHaveText([/^Planned/, /^In progress/, /^Blocked/, /^Done/])
  await expect(planned.getByRole('link').first()).toHaveCSS('font-weight', '400')
  const more = planned.getByRole('button', { name: 'Show 1 more' })
  await expect(more).toHaveCSS('text-decoration-line', 'underline')
  await more.click()
  await expect(planned.getByRole('listitem')).toHaveCount(6)
  await planned.getByRole('button', { name: 'Show fewer' }).click()
  await expect(planned.getByRole('listitem')).toHaveCount(5)

  const done = main.getByRole('region', { name: 'Done', exact: true })
  const oldItem = done.getByRole('link', { name: 'Document the restore settings', exact: true })
  await expect(oldItem).toHaveCount(0)
  const all = done.getByRole('link', { name: 'All 1 done' })
  await expect(all).toHaveCSS('text-decoration-line', 'underline')
  await all.click()
  await expect(oldItem).toBeVisible()
  await done.getByRole('link', { name: 'Last 7 days' }).click()
  await expect(oldItem).toHaveCount(0)
})

test.describe('Board on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true })

  test('Board folds the active filters into the phone summary @composer', async ({ page, host }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, host, board + '?project=example%2Fproject&machine=laptop&q=export')
    const main = page.getByRole('main')
    await expect(main.getByText('1 in progress · project · laptop · “export”', { exact: true })).toBeVisible()
    await expect(main.getByText(/Showing.*export/)).toBeHidden()
    await expect(main.getByRole('button', { name: 'Filters, 3 active' })).toBeVisible()
  })

  test('A filtered List shows the active filters on a phone @composer', async ({ page, host }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, host, list + '?project=example%2Fproject&machine=laptop&q=export')
    const main = page.getByRole('main')
    await expect(main.getByText('project · laptop · “export”', { exact: true })).toBeVisible()
    await expect(main.getByText(/Showing.*export/)).toBeHidden()
    await expect(main.getByRole('link', { name: 'Check the export format' })).toBeVisible()
  })

  test('A phone filter preview with zero matches cannot be applied @composer', async ({ page, host }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, host, board)
    await page.getByRole('button', { name: 'Filters', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Filters' })
    const search = dialog.getByRole('searchbox', { name: 'Search' })
    await search.fill('missing export fixture')
    await expect(dialog.getByRole('button', { name: 'No matches' })).toBeDisabled()
    await search.press('Enter')
    await expect(dialog).toBeVisible()
    await expect(page).toHaveURL(/#\/items\/board$/)
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click()
    await expect(dialog.getByRole('button', { name: /^Show \d+ items$/ })).toBeEnabled()
  })

  test('Phone Board and List switches have 44px touch targets @composer', async ({ page, host }) => {
    await page.setViewportSize({ width: 320, height: 844 })
    await open(page, host, board)
    const main = page.getByRole('main')
    const view = main.getByRole('radiogroup', { name: 'View' })
    const columns = main.getByRole('radiogroup', { name: 'Column' })
    for (const item of await columns.getByRole('radio').all()) {
      expect((await item.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    }
    for (const item of await view.getByRole('radio').all()) {
      const box = await item.boundingBox()
      expect([box?.width, box?.height]).toEqual([44, 44])
    }
    await view.getByRole('radio', { name: 'List' }).click()
    const grouping = main.getByRole('radiogroup', { name: 'Group by' })
    await expect(grouping).toBeVisible()
    for (const item of await grouping.getByRole('radio').all()) {
      expect((await item.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    }
  })

  test('Applying a filter reveals the matching column on a phone @composer', async ({ page, host }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, host, board)
    const main = page.getByRole('main')
    await main.getByRole('button', { name: 'Filters', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Filters' })
    await dialog.getByRole('searchbox', { name: 'Search' }).fill('Compare the new schedule')
    await dialog.getByRole('button', { name: 'Show 1 item', exact: true }).click()
    const column = main.getByRole('radiogroup', { name: 'Column', exact: true })
    await expect(column.getByRole('radio', { name: 'Planned', exact: true })).toBeChecked({ timeout: 3_000 })
    await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()
  })

  test('Phone filters prefer a visible match before opening Done history @composer', async ({ page, host }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.clock.setFixedTime(new Date(Date.now() + 8 * 86_400_000))
    await open(page, host, board + '?column=done')
    const main = page.getByRole('main')
    await expect(main.getByText('Nothing done in the last 7 days.')).toBeVisible()
    const dialog = page.getByRole('dialog', { name: 'Filters' })
    await main.getByRole('button', { name: 'Filters', exact: true }).click()
    await dialog.getByRole('combobox', { name: 'Project' }).selectOption(projectName)
    await dialog.getByRole('combobox', { name: 'Machine' }).selectOption({ label: 'No thread' })
    await dialog.getByRole('button', { name: 'Show 3 items', exact: true }).click()
    await expect(main.getByRole('radio', { name: 'Planned', exact: true })).toBeChecked({ timeout: 3_000 })
    await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()

    await main.getByRole('button', { name: 'Filters, 2 active' }).click()
    await dialog.getByRole('searchbox', { name: 'Search' }).fill('Document the restore settings')
    await dialog.getByRole('button', { name: 'Show 1 item', exact: true }).click()
    await expect(main.getByRole('radio', { name: 'Done', exact: true })).toBeChecked()
    await expect(main.getByRole('link', { name: 'Document the restore settings' })).toBeVisible()
    await expect(main.getByRole('link', { name: 'Last 7 days' })).toBeVisible()
  })

  for (const scenario of ['fresh search', 'repeat search', 'unchanged filters', 'change column', 'failed date read'] as const) {
    test(`A pending completion date after ${scenario} @composer`, async ({ page, host }) => {
      const old = new Date(Date.now() - 15 * 86_400_000).toISOString()
      const completed = new Date(Date.now() - 9 * 86_400_000).toISOString()
      const title = 'Document the restore settings'
      const refreshedTitle = 'Document the amended restore settings'
      let didRefresh = false
      let showPlanned = scenario === 'repeat search'
      await page.route((url) => url.pathname === '/api/ui/items', async (route) => {
        const response = await route.fetch()
        const body: { threads: ThreadSummary[] } = await response.json()
        const item = body.threads.find(({ message }) => message.labels.rid === seededDone)
        if (item) {
          item.message.createdAt = old
          if (didRefresh) item.message.labels.name = refreshedTitle
          if (showPlanned && new URL(route.request().url()).searchParams.has('q')) {
            item.message.labels.status = 'open'
            item.message.labels.stage = 'planned'
          }
        }
        await route.fulfill({ response, json: body })
      })
      let releaseHistory = () => {}
      const history = new Promise<void>((resolve) => { releaseHistory = resolve })
      await page.route('**/api/ui/thread?rid=' + seededDone, async (route) => {
        // Fail every read until the test comes back online: a list refresh can retry the read before the check.
        if (scenario === 'failed date read' && !didRefresh) {
          await history
          await route.fulfill({ status: 503 })
          return
        }
        const response = await route.fetch()
        const thread: Thread = await response.json()
        thread.root.createdAt = old
        const close = thread.replies.find(({ labels }) => labels.kind === 'done')!
        close.createdAt = completed
        await history
        await route.fulfill({ response, json: thread })
      })
      await page.setViewportSize({ width: 390, height: 844 })
      if (scenario === 'failed date read') await page.clock.setFixedTime(new Date())
      const main = page.getByRole('main')
      let beforeApply: string
      try {
        const q = new URLSearchParams({ q: title })
        if (scenario === 'unchanged filters') await open(page, host, board + `?${q}&column=done`)
        else if (scenario === 'repeat search') {
          await open(page, host, board + `?${q}&column=planned`)
          await expect(main.getByRole('region', { name: 'Planned', exact: true }).getByRole('link', { name: title })).toBeVisible()
          showPlanned = false
          await main.getByRole('button', { name: 'Filters, 1 active', exact: true }).click()
          const dialog = page.getByRole('dialog', { name: 'Filters' })
          await dialog.getByRole('button', { name: 'Clear', exact: true }).click()
          await dialog.getByRole('button', { name: /^Show \d+ items$/ }).click()
          await expect(page).toHaveURL(/column=planned$/)
        } else await open(page, host, board)

        beforeApply = page.url()
        await main.getByRole('button', { name: scenario === 'unchanged filters' ? 'Filters, 1 active' : 'Filters', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Filters' })
        await dialog.getByRole('searchbox', { name: 'Search' }).fill(title)
        await dialog.getByRole('button', { name: 'Show 1 item', exact: true }).click()
        await expect(main.getByRole('radio', { name: 'Done', exact: true })).toBeChecked()
        if (scenario !== 'repeat search') await expect(main.getByText('Checking completion dates…')).toBeVisible()
        if (scenario === 'change column') await main.getByRole('radio', { name: 'Planned', exact: true }).click()
      } finally {
        releaseHistory()
      }

      if (scenario === 'failed date read') {
        await expect(main.getByText('Some completion dates couldn’t load.')).toBeVisible()
        didRefresh = true
        await page.evaluate(() => window.dispatchEvent(new Event('online')))
      }

      if (scenario === 'change column') {
        // Returning to Done after the read settles must still show the seven-day preview.
        await main.getByRole('radio', { name: 'Done', exact: true }).click()
        await expect(main.getByText('Nothing done in the last 7 days.')).toBeVisible()
        await expect(main.getByRole('link', { name: 'All 1 done' })).toBeVisible()
      } else {
        await expect(main.getByRole('link', { name: didRefresh ? refreshedTitle : title })).toBeVisible({ timeout: 3_000 })
        await expect(main.getByRole('link', { name: 'Last 7 days' })).toBeVisible()
        await page.goBack()
        await expect(page).toHaveURL(beforeApply)
      }
    })
  }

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
      await expect(main.getByRole('button', { name: 'Filters, 1 active' })).toBeFocused()
      await expect(main.getByRole('link', { name: 'Check the backup schedule' })).toBeVisible()

      await main.getByRole('radio', { name: 'List', exact: true }).click()
      const byProject = main.getByRole('radiogroup', { name: 'Group by' }).getByRole('radio', { name: 'Project' })
      await expect(byProject).toBeChecked()
      await expect(page).toHaveURL(/#\/items\/list\?machine=/)
      await expect(main.locator('summary').getByText('project', { exact: true })).toBeVisible()
      expect(await fits()).toBe(true)
    })
  }
})
