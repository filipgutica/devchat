import { test as base, expect, type Page } from '@playwright/test'
import { startUiHost, type UiHost } from '../../scripts/ui-host.ts'

type Fixtures = {
  /** A fresh local host with an empty board. */
  host: UiHost
  /** Options for the host, set per file or test with `test.use`. */
  hostOptions: Parameters<typeof startUiHost>[0]
}

export const test = base.extend<Fixtures>({
  hostOptions: [{}, { option: true }],
  host: async ({ hostOptions }, use) => {
    const host = await startUiHost(hostOptions)
    await use(host)
    await host.stop()
  },
  // Every test fails on a console error or a blocked resource, such as a Content-Security-Policy violation.
  // It takes `host` so the host stops after this check: a request the last view started, such as a
  // font first used there, then ends against a running host instead of failing as the host stops.
  page: async ({ page, host: _host }, use) => {
    const problems: string[] = []
    page.on('console', (message) => {
      // A refused or dropped write, and a read while the host is down, log a failed request under
      // /api/ui/ or of /devchat.json, which the page polls for the coordinator's state; a test causes
      // those on purpose. Any other failed load, such as a missing asset, fails.
      const { url } = message.location()
      const expected = (url.includes('/api/ui/') || new URL(url, 'http://page.invalid').pathname === '/devchat.json') && /Failed to load resource/.test(message.text())
      if (message.type() === 'error' && !expected) problems.push(`${message.text()} ${message.location().url}`)
    })
    page.on('pageerror', (error) => problems.push(error.message))
    await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (event) => console.error(`CSP: ${event.violatedDirective} ${event.blockedURI}`)))
    await use(page)
    expect(problems).toEqual([])
  },
})

export { expect }

export const agent = { v: 1, by: 'laptop-claude' } as const

/** Opens the UI at a hash route and waits for its first read. */
export async function open(page: Page, host: UiHost, hash = '#/needs-you') {
  await page.goto(`${host.url}${hash}`)
  // On a phone an open thread replaces the view, so its heading stands in for the view's.
  await expect(page.getByRole('heading', { level: 1 }).or(page.getByRole('heading', { name: /^Thread/ })).filter({ visible: true }).first()).toBeVisible()
}

/**
 * Takes the host down once the page's fonts have loaded. A font the page is still fetching would fail
 * with the host, as it would in a real outage, and the console check above would fail the test.
 */
export async function takeHostDown(page: Page, host: UiHost) {
  await page.evaluate(() => document.fonts.ready)
  host.setReachable(false)
}

/**
 * Stands in for the browser's push service, so no test registers a real subscription or reaches
 * one: `subscribe` and `getSubscription` keep a made-up FCM subscription in the page's storage.
 * `permission` sets what the page reads for notifications; the default grants them, to the service
 * worker too. Headless Chromium reports `Notification.permission` as denied even after a grant, so
 * the page's answer is set here.
 */
export async function fakePushService(page: Page, host: UiHost, { permission = 'granted' }: { permission?: NotificationPermission } = {}) {
  if (permission === 'granted') await page.context().grantPermissions(['notifications'], { origin: new URL(host.url).origin })
  await page.addInitScript((answer) => {
    const stored = 'devchat-test-push'
    Object.defineProperty(Notification, 'permission', { get: () => answer })
    Notification.requestPermission = async () => answer
    const subscription = (key: number[]) => ({
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-device',
      options: { applicationServerKey: new Uint8Array(key).buffer, userVisibleOnly: true },
      toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-device', expirationTime: null, keys: { p256dh: 'BB4YUy_UdUwC8wQdnHXOszuD_9gax85P6ILMscmLxYlupGwxHE4v9A3ZajZT5uRURdMt_khuztdcepDGoYiBwKM', auth: `${'s'.repeat(21)}g` } }),
      unsubscribe: async () => {
        localStorage.removeItem(stored)
        return true
      },
    })
    PushManager.prototype.getSubscription = async function () {
      const key = localStorage.getItem(stored)
      return key ? subscription(JSON.parse(key) as number[]) as unknown as PushSubscription : null
    }
    PushManager.prototype.subscribe = async function (options) {
      const raw = options?.applicationServerKey
      const key = raw instanceof Uint8Array ? Array.from(raw) : []
      localStorage.setItem(stored, JSON.stringify(key))
      return subscription(key) as unknown as PushSubscription
    }
  }, permission)
}
