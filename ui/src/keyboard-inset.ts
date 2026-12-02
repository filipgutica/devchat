import { useEffect } from 'react'

/**
 * Keeps `--keyboard-inset` on the root at the height of the layout viewport that the on-screen
 * keyboard covers, so a composer pinned to the foot of a phone screen stays above it. iOS Safari
 * draws the keyboard over the page without resizing it, so only the visual viewport shrinks. Chrome
 * on Android resizes the page itself (`interactive-widget=resizes-content` in index.html), so there,
 * and on desktop, the inset stays 0.
 */
export function useKeyboardInset() {
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const root = document.documentElement
    const update = () => {
      // A pinch zoom shrinks the visual viewport too; at scale 1 only a keyboard does.
      const covered = Math.abs(viewport.scale - 1) < 0.01 ? Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop)) : 0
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
