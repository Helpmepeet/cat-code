/**
 * Whether the tab bar should leave room for the traffic lights when Chromium
 * reports fullscreen. macOS simple fullscreen is reported separately by main
 * because it resizes the window without setting Chromium's display mode.
 */

import { useEffect, useState } from 'react'

export const FULLSCREEN_QUERY = '(display-mode: fullscreen)'

/** The narrow half of `MediaQueryList` this needs, so a test can supply a fake
 * without a DOM. `addEventListener` is the modern half; nothing in this renderer
 * runs anywhere the deprecated `addListener` would be needed. */
export type FullscreenMediaQuery = {
  matches: boolean
  addEventListener: (type: 'change', listener: () => void) => void
  removeEventListener: (type: 'change', listener: () => void) => void
}

function defaultFullscreenMedia(): FullscreenMediaQuery | null {
  if (typeof window === 'undefined' || !window.matchMedia) return null
  try {
    return window.matchMedia(FULLSCREEN_QUERY)
  } catch {
    return null
  }
}

export function useTrafficLightWell(
  media?: FullscreenMediaQuery | null,
): boolean {
  // Held in state because `defaultFullscreenMedia()` mints a NEW
  // `MediaQueryList` per call: in the render body it would give the effect below
  // a fresh dependency every render and re-subscribe on each one.
  const [defaultQuery] = useState<FullscreenMediaQuery | null>(() =>
    defaultFullscreenMedia(),
  )
  const query = media === undefined ? defaultQuery : media
  // Seeded from the query rather than defaulted, so a window that is ALREADY
  // fullscreen when the renderer mounts (a reload, an OOM restart) paints
  // correctly instead of showing the well for one frame and then dropping it.
  const [fullscreen, setFullscreen] = useState<boolean>(
    () => query?.matches ?? false,
  )

  useEffect(() => {
    if (!query) return
    const onChange = () => setFullscreen(query.matches)
    // Re-read on subscribe: the window can have entered fullscreen between the
    // state seed above and this effect running.
    onChange()
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [query])

  return !fullscreen
}
