import { useEffect, type RefObject } from 'react'

/** Each pinned footer's height; a footer that is not shown measures 0. */
const heights = new Map<Element, number>()

const publish = () => document.documentElement.style.setProperty('--foot-height', `${Math.max(0, ...heights.values())}px`)

/**
 * Keeps `--foot-height` on the root at the height of the tallest footer a composer pins to the foot
 * of a phone screen: its `.view-foot`, or the composer itself in the thread pane. The page's bottom
 * scroll padding adds it (app.css), so a row that takes keyboard focus scrolls clear of the
 * footer, as it grows with a draft, a note, or an error.
 */
export function usePinnedFoot(composer: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const foot = composer.current?.closest('.view-foot') ?? composer.current
    if (!foot) return
    const observer = new ResizeObserver(() => {
      heights.set(foot, foot.getBoundingClientRect().height)
      publish()
    })
    observer.observe(foot)
    return () => {
      observer.disconnect()
      heights.delete(foot)
      publish()
    }
  }, [composer])
}
