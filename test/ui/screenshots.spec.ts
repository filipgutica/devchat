import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, open, test } from './fixtures.ts'

// Screenshots for visual review: set DEVCHAT_SHOTS to the folder to write them to.
const folder = process.env.DEVCHAT_SHOTS
test.skip(!folder, 'set DEVCHAT_SHOTS to take screenshots')

// The seed's coordinator runs over an in-memory T3; DEVCHAT_T3=not-connected fails every call.
test.use({ hostOptions: { t3: process.env.DEVCHAT_T3 === 'not-connected' ? 'not-connected' : 'connected' } })

const screens = [
  { name: 'needs-you', hash: '#/needs-you', ready: 'You answered' },
  { name: 'needs-you-answered', hash: '#/needs-you', ready: 'You answered' },
  // The user's case: a channel's Todos with one open item, whose composer belongs at the screen's foot.
  { name: 'todos-few', hash: '#/global', ready: 'Rotate the backup drive' },
  { name: 'channel', hash: '#/repo/example/devchat?tab=work', ready: 'devchat: build the web UI' },
  { name: 'messages', hash: '#/repo/example/devchat?tab=messages', ready: 'Draft the release notes' },
  { name: 'message-thread', hash: '#/repo/example/devchat?tab=messages&thread=ui-00000000-0000-4000-8000-000000000005', ready: 'Started a thread' },
  { name: 'drawer', hash: '#/needs-you', ready: 'You answered' },
  { name: 'thread', hash: '#/repo/example/devchat?tab=work&thread=seed-work-1', ready: 'Should the composer keep a draft' },
  // A phone composer with focus: the bottom bar hides, so the composer sits on the keyboard's edge.
  { name: 'composer-focused', hash: '#/global', ready: 'Rotate the backup drive' },
]
/** The button that opens the navigation drawer: Menu in the app bar before the bottom bar, Channels after. */
const drawerButton = /^(Menu|Channels)$/

test('Needs you, a channel, and the thread pane at phone and desktop width, light and dark', async ({ page, host }) => {
  await host.seed()
  await mkdir(folder!, { recursive: true })
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    for (const [width, height, label] of [[375, 812, 'phone'], [1280, 800, 'desktop']] as const) {
      await page.setViewportSize({ width, height })
      for (const screen of screens) {
        if ((screen.name === 'drawer' || screen.name === 'composer-focused') && label !== 'phone') continue
        await open(page, host, screen.hash)
        await expect(page.getByText(screen.ready).first()).toBeVisible()
        if (screen.name === 'needs-you-answered') await page.locator('.answered summary').click()
        if (screen.name === 'drawer') {
          await page.getByRole('button', { name: drawerButton }).click()
          await expect(page.getByRole('dialog', { name: 'devchat' })).toBeVisible()
        }
        if (screen.name === 'composer-focused') await page.getByRole('textbox', { name: 'New todo in #global' }).focus()
        await page.evaluate(() => document.fonts.ready)
        // Park the pointer on the page's edge, so no row shows its hover fill.
        await page.mouse.move(width - 1, height - 1)
        await page.screenshot({ path: join(folder!, `${screen.name}-${label}-${colorScheme}${process.env.DEVCHAT_T3 === 'not-connected' ? '-not-connected' : ''}.png`), animations: 'disabled' })
        if (screen.name === 'drawer') await page.keyboard.press('Escape')
      }
    }
  }
})

test('Needs you with nothing open: the coordinator composer, at phone and desktop width', async ({ page, host }) => {
  await mkdir(folder!, { recursive: true })
  // The bridge's first run reads the coordinator's state.
  await host.pass()
  for (const [width, height, label] of [[375, 812, 'phone'], [1280, 800, 'desktop']] as const) {
    await page.setViewportSize({ width, height })
    await open(page, host, '#/needs-you')
    await expect(page.getByRole('textbox', { name: 'Message the coordinator' })).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(width - 1, height - 1)
    await page.screenshot({ path: join(folder!, `needs-you-empty-${label}.png`), animations: 'disabled' })
  }
})
