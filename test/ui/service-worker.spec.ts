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

  // A push as the push service delivers it, through the DevTools protocol.
  const cdp = await page.context().newCDPSession(page)
  const registered = new Promise<string>((resolve) => cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    const found = registrations.find(({ scopeURL, isDeleted }) => scopeURL === host.url && !isDeleted)
    if (found) resolve(found.registrationId)
  }))
  await cdp.send('ServiceWorker.enable')
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(host.url).origin, registrationId: await registered, data: 'An agent is waiting on you' })
  await expect.poll(() => worker.evaluate(async () => (await (self as unknown as WorkerScope).registration.getNotifications()).map(({ title, body }) => ({ title, body }))))
    .toEqual([{ title: 'devchat', body: 'An agent is waiting on you' }])

  // A click on it: the page in view goes to Needs you. The test's click event is untrusted, so the
  // browser may refuse to focus the window; the navigation needs no user activation.
  await worker.evaluate(async () => {
    const scope = self as unknown as WorkerScope
    const [notification] = await scope.registration.getNotifications()
    if (notification) scope.dispatchEvent(new scope.NotificationEvent('notificationclick', { notification }))
  })
  await expect(page).toHaveURL(/#\/needs-you$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Needs you' })).toBeVisible()
  // Full Chromium loads the favicon late; closing the page now keeps that load from meeting the stopped host.
  await page.close()
})
