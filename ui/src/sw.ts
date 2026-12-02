/**
 * devchat's service worker (§14): it shows a push and opens Needs you when the user taps it. It has no
 * fetch handler, so it caches nothing and serves nothing: every request, `/api/` included, goes to
 * the network as if it were not installed. It imports nothing, so the build emits it as one classic
 * script at the unhashed `/sw.js`.
 */
declare const self: ServiceWorkerGlobalScope
// A module to the type checker, so `self` above is its own; it exports nothing at run time.
export {}

/** What a push without a payload shows: the app only ever sends this text or the T3 reminder. */
const fallbackText = 'An agent is waiting on you'
const needsYou = new URL('/#/needs-you', self.location.origin).href

// A new version takes over open pages at once: it has no cache that an old page could depend on.
self.addEventListener('install', () => void self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

// No tag: each push alerts, so a new block is never folded silently into an older notification.
self.addEventListener('push', (event) => {
  const body = event.data?.text() || fallbackText
  event.waitUntil(self.registration.showNotification('devchat', { body, icon: '/icons/icon-192.png' }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(openNeedsYou())
})

/** Shows Needs you in an open devchat window, or opens one. */
async function openNeedsYou() {
  const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  // Only the hash changes, so the page routes without a reload. A window this worker does not
  // control can't be navigated: then a new one opens.
  const shown = open && await open.navigate(needsYou).catch(() => null)
  if (shown) await shown.focus()
  else await self.clients.openWindow(needsYou)
}
