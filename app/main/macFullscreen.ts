import { execFile } from 'node:child_process'
import { screen, type BrowserWindow, type Display } from 'electron'
import { CH_MAC_FULLSCREEN_LAYOUT } from '../shared/ipcChannels.js'
import type { MacFullscreenLayout } from '../shared/fullscreenLayout.js'

// NSDeviceDescription's screen number is the same Core Graphics display ID
// Electron uses. These AppKit reads do not send Apple events to other apps.
const SCREEN_AREAS = `ObjC.import('AppKit');
const screens = $.NSScreen.screens;
const areas = [];
for (let i = 0; i < screens.count; i++) {
  const screen = screens.objectAtIndex(i);
  areas.push({ id: ObjC.unwrap(screen.deviceDescription.objectForKey('NSScreenNumber')),
    top: screen.safeAreaInsets.top, left: screen.auxiliaryTopLeftArea.size.width });
}
JSON.stringify(areas);`

function readScreenArea(id: number): Promise<{ top: number; left: number } | null> {
  return new Promise(resolve => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCREEN_AREAS], {
      timeout: 2500, maxBuffer: 8192,
    }, (error, stdout) => {
      if (error) return resolve(null)
      try {
        const area = JSON.parse(stdout).find((entry: { id: number }) => entry.id === id)
        resolve(Number.isFinite(area?.top) && Number.isFinite(area?.left) ? area : null)
      } catch {
        resolve(null)
      }
    })
  })
}

function initialLayout(display: Display): MacFullscreenLayout {
  const displayWidth = display.bounds.width
  return display.internal
    ? { displayWidth, notchTop: 40, leftSafeWidth: Math.floor(displayWidth / 3) }
    : { displayWidth, notchTop: 0, leftSafeWidth: null }
}

export function installMacFullscreen(window: BrowserWindow): void {
  let layout: MacFullscreenLayout | null = null
  let displayKey: string | null = null
  const send = () => {
    if (!window.webContents.isDestroyed()) window.webContents.send(CH_MAC_FULLSCREEN_LAYOUT, layout)
  }

  const refresh = () => {
    if (window.isDestroyed()) return
    if (!window.isSimpleFullScreen()) {
      if (displayKey === null) return
      displayKey = null
      layout = null
      send()
      return
    }

    const display = screen.getDisplayMatching(window.getBounds())
    const key = `${display.id}:${display.bounds.width}x${display.bounds.height}`
    if (key === displayKey) return
    displayKey = key
    const initial = initialLayout(display)
    layout = initial
    send()
    if (!display.internal) return

    void readScreenArea(display.id).then(area => {
      // A late measurement belongs to the layout it started with, even when
      // the same display is entered again before the helper returns.
      if (!area || layout !== initial || window.isDestroyed() || !window.isSimpleFullScreen()) return
      if (area.top < 0 || area.top >= display.bounds.height || area.left < 0 || area.left >= initial.displayWidth) return
      if (area.top > 0 && area.left === 0) return
      layout = { displayWidth: initial.displayWidth, notchTop: area.top, leftSafeWidth: area.top > 0 ? area.left : null }
      send()
    })
  }

  // Electron's simple fullscreen resizes the window and does not emit its
  // native Space fullscreen events.
  window.on('resize', refresh)
  window.on('move', refresh)
  window.webContents.on('did-finish-load', send)
  screen.on('display-metrics-changed', refresh)
  window.on('closed', () => screen.off('display-metrics-changed', refresh))

  window.webContents.on('before-input-event', (event, input) => {
    if (!window.isSimpleFullScreen() || input.type !== 'keyDown' || input.isAutoRepeat ||
        !input.control || !input.meta || input.alt || input.shift || input.key.toLowerCase() !== 'f') return
    event.preventDefault()
    window.setSimpleFullScreen(false)
  })
}
