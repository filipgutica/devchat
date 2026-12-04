import AxeBuilder from '@axe-core/playwright'
import { recordDailyFlow } from '../../scripts/hub-record.ts'
import { expect, test } from './fixtures.ts'

test.use({ hostOptions: { t3: 'connected', coordinator: false } })

test('Start work daily flow captures, launches across repos, mirrors and retries', async ({ page, host }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await host.seedItems()
  await recordDailyFlow({ page, host, log: () => {} })
})

for (const width of [390, 1280]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`Start work focus, targets, contrast and reflow at ${width} in ${colorScheme}`, async ({ page, host }) => {
      await page.setViewportSize({ width, height: 844 })
      await page.emulateMedia({ colorScheme })
      await host.seedItems()
      await page.goto(host.url + '#/items/repo/example/project?thread=ui-10000000-0000-4000-8000-000000000001')
      const openSheet = page.getByRole('button', { name: 'Start work' })
      await openSheet.focus()
      await openSheet.press('Enter')
      const sheet = page.getByRole('dialog', { name: 'Start work' })
      const instructions = sheet.getByRole('textbox', { name: /Instructions/ })
      const change = sheet.getByRole('button', { name: 'Change' })
      await expect(instructions).toBeFocused()
      await expect(change).toBeVisible()
      const start = sheet.getByRole('button', { name: 'Start', exact: true })
      const close = sheet.getByRole('button', { name: 'Close' })
      for (const expected of [change, start, close, instructions]) {
        await page.keyboard.press('Tab')
        await expect(expected).toBeFocused()
      }
      expect(await instructions.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe('none')
      for (const control of [openSheet, instructions, change, start, close]) {
        const box = await control.boundingBox()
        expect(box?.height).toBeGreaterThanOrEqual(44)
        expect(box?.width).toBeGreaterThanOrEqual(44)
      }
      const bounds = await sheet.boundingBox()
      expect(bounds?.x ?? -1).toBeGreaterThanOrEqual(0)
      expect((bounds?.x ?? 0) + (bounds?.width ?? width)).toBeLessThanOrEqual(width)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
      const results = await new AxeBuilder({ page }).include('.start-work').withRules(['color-contrast', 'aria-dialog-name']).analyze()
      expect(results.violations).toEqual([])
      await page.keyboard.press('Escape')
      await expect(sheet).toBeHidden()
      await expect(openSheet).toBeFocused()
    })
  }
}

test('A held Start work warns before Send again and offers a fresh start after Stop', async ({ page, host }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await host.seedItems()
  await host.seedStartWork()
  await page.goto(host.url + '#/items/repo/example/project?thread=ui-10000000-0000-4000-8000-000000000102')
  const pane = page.locator('.item-pane')
  await expect(pane.getByText('Sending again may start a second thread.')).toBeVisible()
  await expect(pane.getByRole('button', { name: 'Send again' })).toBeVisible()
  await pane.getByRole('button', { name: 'Stop trying' }).click()
  await expect(pane.getByText('devchat will stop trying. T3 may already have started a thread.')).toBeVisible()
  await pane.getByRole('button', { name: 'Stop trying' }).click()
  await expect(pane.getByRole('button', { name: 'Retry' })).toBeVisible()
})
