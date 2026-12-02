import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, fakePushService, open, test } from './fixtures.ts'

// Screenshots for visual review: set DEVCHAT_SHOTS to the folder to write them to.
const folder = process.env.DEVCHAT_SHOTS
test.skip(!folder, 'set DEVCHAT_SHOTS to take screenshots')

// The seed's coordinator runs over an in-memory T3; DEVCHAT_T3=not-connected fails every call. Push is
// on, as in `pnpm dev`, over a stand-in for the browser's push service.
test.use({ hostOptions: { t3: process.env.DEVCHAT_T3 === 'not-connected' ? 'not-connected' : 'connected', push: true } })

const screens = [
  { name: 'needs-you', hash: '#/needs-you', ready: 'You answered' },
  { name: 'needs-you-answered', hash: '#/needs-you', ready: 'You answered' },
  // The user's case: a channel's Todos with one open item, whose composer belongs at the screen's foot.
  { name: 'todos-few', hash: '#/global', ready: 'Rotate the backup drive' },
  { name: 'channel', hash: '#/repo/example/devchat?tab=work', ready: 'devchat: build the web UI' },
  { name: 'messages', hash: '#/repo/example/devchat?tab=messages', ready: 'Draft the release notes' },
  // #global's messages: every delivery line, among them one checking with Stop trying.
  { name: 'messages-global', hash: '#/global?tab=messages', ready: 'Renew the staging certificate' },
  // The same, with Stop trying's confirmation open on the send left Delivery uncertain.
  { name: 'messages-global-stop-uncertain', hash: '#/global?tab=messages', ready: 'Renew the staging certificate', stop: 'Pause the nightly import until Monday.' },
  { name: 'message-thread', hash: '#/repo/example/devchat?tab=messages&thread=ui-00000000-0000-4000-8000-000000000005', ready: 'Started a thread' },
  { name: 'drawer', hash: '#/needs-you', ready: 'You answered' },
  { name: 'thread', hash: '#/repo/example/devchat?tab=work&thread=seed-work-1', ready: 'Should the composer keep a draft' },
  // A phone composer with focus: the bottom bar hides, so the composer sits on the keyboard's edge.
  { name: 'composer-focused', hash: '#/global', ready: 'Rotate the backup drive' },
]

test('Needs you, a channel, and the thread pane at phone and desktop width, light and dark', async ({ page, host }) => {
  await fakePushService(page, host)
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
          await page.getByRole('button', { name: 'Channels', exact: true }).click()
          await expect(page.getByRole('dialog', { name: 'devchat' })).toBeVisible()
        }
        if (screen.name === 'composer-focused') await page.getByRole('textbox', { name: 'New todo in #global' }).focus()
        if (screen.stop) {
          const row = page.getByRole('list', { name: 'Open messages in #global', exact: true }).locator(':scope > li:not(.day)').filter({ hasText: screen.stop })
          await row.getByRole('button', { name: 'Stop trying' }).click()
          await expect(row).toContainText('An earlier try may already have reached T3.')
          await row.scrollIntoViewIfNeeded()
        }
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
  await fakePushService(page, host)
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

/** Each state of Turn on notifications, as Needs you shows it (§14), and how the browser gets there. */
const pushStates = [
  { name: 'on', permission: 'granted', ready: 'Notifications are on for this device.' },
  { name: 'refused', permission: 'granted', ready: 'Not turned on:' },
  { name: 'denied', permission: 'denied', ready: 'Notifications are blocked for devchat.' },
  { name: 'install', permission: 'default', ready: 'add devchat to your Home Screen' },
] as const

for (const state of pushStates) {
  test(`Turn on notifications, ${state.name}: at phone and desktop width, light and dark`, async ({ page, host }) => {
    await fakePushService(page, host, { permission: state.permission })
    // Safari on an iPhone outside the Home Screen app: no PushManager, and `standalone` false.
    if (state.name === 'install') await page.addInitScript(() => {
      Reflect.deleteProperty(window, 'PushManager')
      Object.defineProperty(navigator, 'standalone', { value: false })
    })
    if (state.name === 'refused') await page.route('**/api/ui/push/subscriptions', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: '{"refused":"full"}' }))
    await host.seed()
    await mkdir(folder!, { recursive: true })
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      for (const [width, height, label] of [[390, 844, 'phone'], [1280, 800, 'desktop']] as const) {
        await page.setViewportSize({ width, height })
        await open(page, host, '#/needs-you')
        if (state.name === 'on' || state.name === 'refused') {
          // The first visit turns notifications on; later ones find them on, unless the host refused.
          const action = page.getByRole('button', { name: /^Turn (on notifications|off)$/ })
          await expect(action).toBeVisible()
          if (await action.textContent() === 'Turn on notifications') await action.click()
        }
        await expect(page.getByText(state.ready, { exact: false })).toBeVisible()
        await page.evaluate(() => document.fonts.ready)
        await page.mouse.move(width - 1, height - 1)
        await page.screenshot({ path: join(folder!, `push-${state.name}-${label}-${colorScheme}.png`), animations: 'disabled' })
      }
    }
  })
}

/** The T3 connection's notice in each state that shows one (§13), over the seeded board. */
for (const state of ['expiring', 'not-connected', 'mode-denied', 'unanswered'] as const) {
  test.describe(`T3 notice, ${state}`, () => {
    test.use({ hostOptions: { t3: state, push: true } })

    test(`at phone and desktop width, light and dark`, async ({ page, host }) => {
      await fakePushService(page, host)
      await host.seed()
      await mkdir(folder!, { recursive: true })
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        for (const [width, height, label] of [[375, 812, 'phone'], [1280, 800, 'desktop']] as const) {
          await page.setViewportSize({ width, height })
          await open(page, host, '#/needs-you')
          await expect(page.locator('.t3-notice')).toBeVisible()
          await page.evaluate(() => document.fonts.ready)
          await page.mouse.move(width - 1, height - 1)
          await page.screenshot({ path: join(folder!, `t3-${state}-${label}-${colorScheme}.png`), animations: 'disabled' })
        }
      }
    })
  })
}

test('Guidance: the records, an edit, a stale save reloaded, a save that landed only in part, and an empty channel, at phone and desktop width, light and dark', async ({ page, host }) => {
  await fakePushService(page, host)
  await host.seed()
  await mkdir(folder!, { recursive: true })
  const text = 'Write the commit subject in the imperative mood.'
  const record = page.locator('.guide-record').filter({ has: page.getByText(text, { exact: true }) })
  const draft = 'Write the commit subject in the imperative mood, in 60 characters or fewer.'
  /** Retires and restores the record behind the page's back, so the act the page read is stale. */
  const changeUnderneath = async () => {
    const { message } = (await host.owner.threads({ channel: 'guide/global', text, limit: 5 })).threads[0]!
    const act = Number(message.labels.act)
    await host.owner.label(message.id, { set: { state: 'withdrawn', act: String(act + 1) }, if: { state: 'active', act: String(act) } })
    await host.owner.label(message.id, { set: { state: 'active', act: String(act + 2) }, if: { state: 'withdrawn', act: String(act + 1) } })
  }
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    for (const [width, height, label] of [[375, 812, 'phone'], [1280, 800, 'desktop']] as const) {
      await page.setViewportSize({ width, height })
      const shot = async (name: string) => {
        await page.evaluate(() => document.fonts.ready)
        await page.mouse.move(width - 1, height - 1)
        await page.screenshot({ path: join(folder!, `guidance-${name}-${label}-${colorScheme}.png`), animations: 'disabled' })
      }
      await page.goto(`${host.url}#/guidance?channel=guide/gh/example/annoterm`)
      await expect(page.getByText('No guidance in example/annoterm yet.')).toBeVisible()
      await shot('empty')
      await page.goto(`${host.url}#/guidance`)
      await expect(record).toBeVisible()
      await page.waitForLoadState('networkidle')
      await shot('list')
      await page.getByText('Replaced by an edit · 1').click()
      await page.getByRole('heading', { name: 'Retired' }).scrollIntoViewIfNeeded()
      await shot('retired-replaced')
      await record.getByRole('button', { name: 'Edit' }).click()
      await page.getByRole('textbox', { name: 'Edit guidance' }).fill(draft)
      await record.scrollIntoViewIfNeeded()
      await shot('edit')
      await changeUnderneath()
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(record.locator('.alert')).toContainText('changed since it loaded')
      await expect(page.getByRole('textbox', { name: 'Edit guidance' })).toHaveValue(draft)
      await record.scrollIntoViewIfNeeded()
      await shot('stale')
      await page.getByRole('button', { name: 'Cancel' }).click()
      // An edit that saved only in part: the answer alone, so the board stays as the next pass needs it.
      await record.getByRole('button', { name: 'Edit' }).click()
      await page.getByRole('textbox', { name: 'Edit guidance' }).fill(draft)
      await page.route('**/api/ui/posts', (route) => route.fulfill({ status: 409, json: { error: 'incomplete', refused: 'incomplete' } }), { times: 1 })
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(record.locator('.alert')).toContainText('Saved only in part')
      await record.scrollIntoViewIfNeeded()
      await shot('incomplete')
    }
  }
})
