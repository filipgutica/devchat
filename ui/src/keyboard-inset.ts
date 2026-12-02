import { useEffect } from 'react'

/**
 * Keeps `--keyboard-inset` on the root at the height of the layout viewport below the visible part
 * of the page: what an on-screen keyboard covers, on iOS Safari and Chrome on Android alike, since
 * neither resizes the page for it, and what a pinch zoom leaves out of view. A focused composer
 * pinned to the foot of a phone screen rises by it (app.css), so it stays in view at any zoom. On
 * a desktop, unzoomed, it is 0.
 */
export function useKeyboardInset() {
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    const update = () => {
      const covered = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop))
      root.style.setProperty('--keyboard-inset', `${covered}px`)
    }
    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)
    return () => {
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
      root.style.removeProperty('--keyboard-inset')
    }
  }, [])
}
