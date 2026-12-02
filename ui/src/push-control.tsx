import { Button } from '@ui-sdk/react/button'
import { useEffect, useRef, useState } from 'react'
import { isPushSubscribed, readPush, sendPushSubscription, type PushInfo } from './api.ts'

/**
 * Where notifications stand in this browser. `hidden` while the host has push off or the browser
 * has no service worker; `install` on an iPhone or iPad outside the Home Screen app, the only place
 * Safari offers push (§14).
 */
type PushState = 'hidden' | 'install' | 'denied' | 'off' | 'on'

const texts: Record<Exclude<PushState, 'hidden'>, string> = {
  install: 'To get notifications on iPhone or iPad, add devchat to your Home Screen, then open it from there.',
  denied: "Notifications are blocked for devchat. Allow them in this browser's site settings to turn them on.",
  off: 'Get a notification on this device when an agent is waiting on you.',
  on: 'Notifications are on for this device.',
}

const fromBase64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))

/** Whether a subscription was made with this VAPID key: a host that made new keys can't push to an older one. */
function madeWith(subscription: PushSubscription, publicKey: string) {
  const key = subscription.options.applicationServerKey
  const expected = fromBase64url(publicKey)
  return key !== null && key.byteLength === expected.byteLength && new Uint8Array(key).every((byte, index) => byte === expected[index])
}

/**
 * Registers the service worker and reads where notifications stand: `on` only while the app still
 * keeps this browser's subscription. It sends none on load; Turn on does (§14).
 */
async function detect(publicKey: string): Promise<PushState> {
  if (!('serviceWorker' in navigator)) return 'hidden'
  const registration = await navigator.serviceWorker.register('/sw.js')
  if (!('PushManager' in window) || !('Notification' in window)) {
    // Safari on iPhone and iPad says `standalone: false` in a browser tab.
    return 'standalone' in navigator && navigator.standalone === false ? 'install' : 'hidden'
  }
  if (Notification.permission === 'denied') return 'denied'
  const subscription = await registration.pushManager.getSubscription()
  if (!subscription || Notification.permission !== 'granted' || !madeWith(subscription, publicKey)) return 'off'
  // An app that can't say reads as off: Turn on then hands it the subscription again.
  return await isPushSubscribed(subscription.toJSON()) === true ? 'on' : 'off'
}

/**
 * Turn on notifications (§14): the button that asks the browser's permission, subscribes this
 * device, and hands the subscription to the app; Turn off removes it again. It shows nothing while
 * the host has push off.
 */
export function PushControl({ offline, refreshed }: {
  offline: boolean
  /** The page's latest read: each new one checks that the app still keeps this device. */
  refreshed: unknown
}) {
  const [info, setInfo] = useState<PushInfo>()
  const [state, setState] = useState<PushState>('hidden')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const action = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  /** Whether a check that the app keeps this device is out: at most one is. */
  const checking = useRef(false)
  /** Goes up when a toggle starts and on unmount: a check's answer applies only if it did not meanwhile. */
  const epoch = useRef(0)
  useEffect(() => () => { epoch.current++ }, [])

  // Read once; a read that failed while offline runs again when the host is back.
  useEffect(() => {
    if (info || offline) return
    let current = true
    readPush().then((read) => { if (current) setInfo(read) }, () => {})
    return () => { current = false }
  }, [info, offline])

  useEffect(() => {
    if (!info?.enabled) return
    let current = true
    detect(info.publicKey).then((found) => { if (current) setState(found) }, () => {})
    return () => { current = false }
  }, [info])

  // While on, each refresh asks the app again, unless a check is still out: a device it forgot reads
  // off. An answer that comes after a toggle started is dropped, and one the app can't give, or not
  // within 10 seconds, changes nothing.
  useEffect(() => {
    if (state !== 'on' || busy || offline || checking.current) return
    checking.current = true
    const started = epoch.current
    void (async () => {
      const subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription()
      const kept = subscription ? await isPushSubscribed(subscription.toJSON(), AbortSignal.timeout(10_000)) : false
      if (started === epoch.current && kept === false) setState('off')
    })().catch(() => {}).finally(() => { checking.current = false })
  }, [refreshed, state, busy, offline])

  // After a toggle, focus moves to the button that replaced the one pressed.
  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    action.current?.focus()
  }, [state])

  async function toggle(task: (registration: ServiceWorkerRegistration) => Promise<PushState>) {
    epoch.current++
    setBusy(true)
    setError(null)
    try {
      const next = await task(await navigator.serviceWorker.ready)
      refocus.current = true
      setState(next)
    } catch {
      setError("This browser couldn't change notifications. Try again.")
    } finally {
      setBusy(false)
    }
  }

  const turnOn = (publicKey: string) => toggle(async (registration) => {
    const permission = await Notification.requestPermission()
    if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off'
    // A subscription made with keys the host no longer has must go before a new one can be made.
    const old = await registration.pushManager.getSubscription()
    if (old && !madeWith(old, publicKey)) await old.unsubscribe()
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64url(publicKey) })
    const refused = await sendPushSubscription('POST', subscription.toJSON())
    if (!refused) return 'on'
    await subscription.unsubscribe()
    setError(`Not turned on: ${refused}`)
    return 'off'
  })

  const turnOff = () => toggle(async (registration) => {
    const subscription = await registration.pushManager.getSubscription()
    if (subscription) {
      const refused = await sendPushSubscription('DELETE', { endpoint: subscription.endpoint })
      if (refused) {
        setError(`Not turned off: ${refused}`)
        return 'on'
      }
      await subscription.unsubscribe()
    }
    return 'off'
  })

  if (!info?.enabled || state === 'hidden') return null
  const { publicKey } = info
  return (
    <div className={state === 'off' ? 'push-setting' : 'push-setting quiet'}>
      <p role="status">{texts[state]}</p>
      {state === 'off' && (
        <Button ref={action} data-variant="secondary" data-size="sm" disabled={offline || busy} aria-busy={busy ? 'true' : undefined} onClick={() => void turnOn(publicKey)}>
          Turn on notifications
        </Button>
      )}
      {state === 'on' && (
        <Button ref={action} data-variant="text" data-size="sm" disabled={offline || busy} aria-busy={busy ? 'true' : undefined} onClick={() => void turnOff()}>
          Turn off
        </Button>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
    </div>
  )
}
