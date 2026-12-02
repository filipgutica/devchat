import { expect, fakePushService, open, test } from './fixtures.ts'

// Headless Chromium's shell build refuses every notification, so this file runs the full Chromium
// build (`playwright install chromium` installs both) in its new headless mode.
test.use({ channel: 'chromium', hostOptions: { push: true } })
test.skip(({ browserName }) => browserName !== 'chromium', 'the DevTools protocol delivers the push')

/** The service worker's globals the tests use: the tests' own types are the page's. */
type WorkerScope = {
  registration: ServiceWorkerRegistration
  NotificationEvent: new (type: string, init: { notification: Notification }) => Event
  dispatchEvent: (event: Event) => boolean
  /** The worker's first `showNotification` call, once it settled; the test sets it. */
  shown?: Promise<{ title: string; options: NotificationOptions | undefined; error?: string }>
}

test('The service worker at /sw.js shows a push with the fixed text, opens Needs you on a click, and never answers /api/', async ({ page, host }) => {
  await fakePushService(page, host)
  // Needs you registers the worker; the page then moves on to a channel.
  await open(page, host)
  await page.evaluate(() => navigator.serviceWorker.ready)
  const worker = page.context().serviceWorkers()[0] ?? await page.context().waitForEvent('serviceworker')
  expect(new URL(worker.url()).pathname).toBe('/sw.js')
  await open(page, host, '#/global')
  const read = page.waitForResponse((response) => response.url().includes('/api/ui/needs-you'))
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: '#global' })).toBeVisible()
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toMatch(/\/sw\.js$/)

  // It has no fetch handler: a read under /api/ui/ from the page it controls reaches the network.
  expect((await read).fromServiceWorker()).toBe(false)

  // The worker's call to show a notification, recorded once it settles. Headless Chromium now and then
  // leaves a notification with an icon out of getNotifications() right after showing it, so the test
  // reads the call devchat makes, not the browser's list.
  await worker.evaluate(() => {
    const scope = self as unknown as WorkerScope
    const show = scope.registration.showNotification.bind(scope.registration)
    scope.shown = new Promise((resolve) => {
      scope.registration.showNotification = (title, options) => {
        const shown = show(title, options)
        shown.then(() => resolve({ title, options }), (error: Error) => resolve({ title, options, error: error.message }))
        return shown
      }
    })
  })

  // A push as the push service delivers it, through the DevTools protocol.
  const cdp = await page.context().newCDPSession(page)
  const registered = new Promise<string>((resolve) => cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    const found = registrations.find(({ scopeURL, isDeleted }) => scopeURL === host.url && !isDeleted)
    if (found) resolve(found.registrationId)
  }))
  await cdp.send('ServiceWorker.enable')
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(host.url).origin, registrationId: await registered, data: 'An agent is waiting on you' })
  expect(await worker.evaluate(() => (self as unknown as WorkerScope).shown))
    .toEqual({ title: 'devchat', options: { body: 'An agent is waiting on you', icon: '/icons/icon-192.png' } })

  // A click on a notification: the page in view goes to Needs you. The test shows its own, without
  // an icon, which the browser always lists. Its click event is untrusted, so the browser may refuse
  // to focus the window; the navigation needs no user activation.
  await worker.evaluate(async () => {
    const scope = self as unknown as WorkerScope
    await scope.registration.showNotification('devchat', { body: 'An agent is waiting on you', tag: 'click' })
    const [notification] = await scope.registration.getNotifications({ tag: 'click' })
    if (notification) scope.dispatchEvent(new scope.NotificationEvent('notificationclick', { notification }))
  })
  await expect(page).toHaveURL(/#\/needs-you$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Needs you' })).toBeVisible()
  // Full Chromium loads the favicon late; closing the page now keeps that load from meeting the stopped host.
  await page.close()
})
