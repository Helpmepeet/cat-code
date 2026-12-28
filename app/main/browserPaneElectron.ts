import { app, BaseWindow, nativeImage, protocol, session, WebContentsView } from 'electron'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BROWSER_LOCAL_SCHEME, type BrowserPanePolicy } from './browserPanePolicy.js'
import type { BrowserPaneAdapter, BrowserPaneView, BrowserPaneViewHooks, BrowserNavigationOptions } from './browserPaneHost.js'
import type { BrowserPanePresentationNative } from './browserPanePresentation.js'
import { BROWSER_SCREENSHOT_MAX_PIXELS, hasBrowserFrame } from './browserPaneCdp.js'

/** Call before app.ready, alongside the application's other privileged schemes. */
export function registerBrowserPaneScheme(otherSchemes: Electron.CustomScheme[] = []): void {
  protocol.registerSchemesAsPrivileged([...otherSchemes, { scheme: BROWSER_LOCAL_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }])
}

// Keep denying requests after close without retaining the retired view, even
// if cleanup of an old view finishes after the same partition has reopened.
function bindViewRequests(ses: Electron.Session, allow: (details: Electron.OnBeforeRequestListenerDetails) => boolean) {
  let active: typeof allow | undefined = allow
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !active?.(details) }))
  return () => { active = undefined }
}

/** Construct once per main process; startup must finish before any browser partition is opened. */
export function createBrowserPaneElectronAdapter(): BrowserPaneAdapter {
  let startup: Promise<void> | undefined
  const configured = new WeakSet<Electron.Session>()
  // Electron pins each partition. Its persistent callbacks must live outside
  // create() so they do not share a closure with the first pane's WebContents.
  async function configurePartition(ses: Electron.Session, id: string, policy: BrowserPanePolicy) {
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    ses.setDevicePermissionHandler(() => false)
    ses.setDisplayMediaRequestHandler((_request, callback) => callback({}))
    if (!configured.has(ses)) {
      await ses.protocol.handle('file', () => new Response(null, { status: 403 }))
      await ses.protocol.handle(BROWSER_LOCAL_SCHEME, request => policy.respond(id, request.url))
      ses.on('select-hid-device', (event, _details, callback) => { event.preventDefault(); callback() })
      ses.on('select-usb-device', (event, _details, callback) => { event.preventDefault(); callback() })
      ses.on('select-serial-port', (event, _ports, _contents, callback) => { event.preventDefault(); callback('') })
      ses.on('will-download', (event, item) => { event.preventDefault(); item.cancel() })
      configured.add(ses)
    }
  }
  const start = () => startup ??= (async () => {
    const partitions = join(app.getPath('sessionData'), 'Partitions')
    let entries
    try { entries = await readdir(partitions, { withFileTypes: true }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    for (const entry of entries) {
      if (entry.isDirectory() && /^cat-browser-[A-Za-z0-9_-]{1,128}$/.test(entry.name)) {
        await rm(join(partitions, entry.name), { recursive: true, force: true })
      }
    }
  })()
  return {
    startup: start,
    async create(id, policy) {
      await start()
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid browser session id')
      const partition = `persist:cat-browser-${id}`
      const ses = session.fromPartition(partition)
      await configurePartition(ses, id, policy)
      const view = new WebContentsView({ webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, webSecurity: true, navigateOnDragDrop: false } })
      view.setBounds({ x: 0, y: 0, width: 1024, height: 768 })
      view.setVisible(false)
      const wc = view.webContents
      let hooks: BrowserPaneViewHooks | undefined
      let ignoreBeforeUnload = false
      wc.on('input-event', (_event, input) => hooks?.input(input as typeof input & { _modifiers?: number }))
      wc.on('did-navigate', () => hooks?.navigated(true))
      wc.on('did-finish-load', () => hooks?.loaded())
      wc.on('page-title-updated', () => hooks?.titleUpdated?.())
      wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => { if (isMainFrame) hooks?.navigated(false) })
      wc.on('will-prevent-unload', event => {
        if (ignoreBeforeUnload) event.preventDefault()
        else hooks?.beforeUnload()
      })
      wc.debugger.on('message', (_event, method, params, sessionId) => hooks?.cdpEvent(method, params, sessionId))
      let requested: string | undefined
      let scopedOrigin: string | undefined
      const withinNavigationScope = (url: string, mainFrame: boolean) =>
        !mainFrame || !scopedOrigin || policy.loopbackOrigin(url) === scopedOrigin
      const allowNavigation = (url: string, mainFrame: boolean) =>
        withinNavigationScope(url, mainFrame) && policy.allowRequest(id, url, wc.getURL(), mainFrame ? requested : undefined)
      const releaseRequests = bindViewRequests(ses, details => {
        const source = details.frame?.url || wc.getURL()
        const mainFrame = details.resourceType === 'mainFrame'
        return withinNavigationScope(details.url, mainFrame) &&
          policy.allowRequest(id, details.url, source, mainFrame ? requested : undefined)
      })
      const release = () => {
        hooks = undefined
        releaseRequests()
      }
      const destroy = () => {
        release()
        if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false })
      }
      wc.once('destroyed', release)
      wc.setWindowOpenHandler(() => ({ action: 'deny' }))
      wc.on('select-bluetooth-device', (event, _devices, callback) => { event.preventDefault(); callback('') })
      wc.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
      wc.on('certificate-error', (event, _url, _error, _cert, callback) => { event.preventDefault(); callback(false) })
      wc.on('will-navigate', (event, url) => { if (!allowNavigation(url, true)) event.preventDefault() })
      wc.on('will-redirect', (event, url) => { if (!allowNavigation(url, event.isMainFrame)) event.preventDefault() })
      try {
        // An unattached view has no page renderer until its first document is loaded.
        await wc.loadURL('about:blank')
        wc.debugger.attach('1.3')
        await wc.debugger.sendCommand('Page.enable')
        await wc.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true })
      } catch (error) { destroy(); throw error }
      // An intercepted chooser is intentionally never fulfilled with file paths.
      // loadURL can resolve on an outgoing iframe's same-document navigation.
      // Its rejection is authoritative, but only the main frame signals success.
      const waitForNavigation = (action: () => void | Promise<void>, { reload = false, signal }: { reload?: boolean; signal?: AbortSignal } = {}) => new Promise<void>((resolve, reject) => {
        let waitForLoad = reload
        const cleanup = () => {
          clearTimeout(timer)
          wc.removeListener('did-finish-load', finished)
          wc.removeListener('did-start-navigation', started)
          wc.removeListener('did-navigate-in-page', finishedInPage)
          wc.removeListener('did-fail-load', failed)
          wc.removeListener('will-prevent-unload', prevented)
          signal?.removeEventListener('abort', cancelled)
        }
        const finished = () => { cleanup(); resolve() }
        const started = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
          if (mainFrame && !inPlace) waitForLoad = true
        }
        const finishedInPage = (_event: Electron.Event, _url: string, mainFrame: boolean) => {
          if (mainFrame && !waitForLoad) finished()
        }
        const failed = (_event: Electron.Event, code: number, description: string, _url: string, mainFrame: boolean) => {
          if (mainFrame) { cleanup(); reject(new Error(`Navigation failed (${code}): ${description}`)) }
        }
        const prevented = () => { if (!ignoreBeforeUnload) { cleanup(); reject(new Error('The page prevented navigation')) } }
        const timer = setTimeout(() => { cleanup(); reject(new Error('Browser navigation timed out')) }, 30_000)
        wc.once('did-finish-load', finished)
        if (!reload) {
          wc.on('did-start-navigation', started)
          wc.on('did-navigate-in-page', finishedInPage)
        }
        wc.on('did-fail-load', failed)
        wc.once('will-prevent-unload', prevented)
        const rejected = (error: unknown) => { cleanup(); reject(error) }
        const cancelled = () => rejected(new Error('Browser navigation was interrupted'))
        signal?.addEventListener('abort', cancelled, { once: true })
        if (signal?.aborted) return cancelled()
        try { action()?.catch(rejected) } catch (error) { rejected(error) }
      })
      const navigation = async (action: () => Promise<void>, options?: BrowserNavigationOptions) => {
        ignoreBeforeUnload = options?.ignoreBeforeUnload === true
        try { await action() } finally { ignoreBeforeUnload = false }
      }
      const historyScope = randomUUID()
      const nativeHistory = async () => await wc.debugger.sendCommand('Page.getNavigationHistory') as {
        currentIndex: number; entries: { id: number; url: string }[]
      }
      return {
        nativeView: view,
        debugger: wc.debugger,
        setHooks: value => { hooks = value },
        getURL: () => wc.getURL(),
        getTitle: () => wc.getTitle(),
        history: () => ({ canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() }),
        historyEntry: async () => {
          const history = await nativeHistory()
          return `${historyScope}:${history.entries[history.currentIndex]!.id}`
        },
        restoreHistoryEntry: (entry, options) => navigation(async () => {
          const history = await nativeHistory()
          const index = history.entries.findIndex(candidate => `${historyScope}:${candidate.id}` === entry)
          if (index < 0) throw new Error('This browser history entry is no longer available')
          if (index === history.currentIndex) return
          requested = history.entries[index]!.url
          try { await waitForNavigation(() => wc.navigationHistory.goToIndex(index)) } finally { requested = undefined }
        }, options),
        capturePage: async maxPixels => {
          const frame = await wc.capturePage(undefined, { stayHidden: true })
          if (frame.isEmpty()) return undefined
          const png = frame.toPNG()
          if (!png.length) return undefined
          // Normalize Retina representations to measure limits in encoded pixels.
          let image = nativeImage.createFromBuffer(png, { scaleFactor: 1 })
          let { width, height } = image.getSize()
          if (!width || !height) return undefined
          const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)), 4096 / width, 4096 / height)
          if (scale < 1) image = image.resize({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) })
          // PNG entropy varies; keep the base64 result below the transport's 4 MiB cap.
          let data = image.toPNG().toString('base64')
          while (data.length > 3_900_000) {
            const size = image.getSize()
            if (size.width <= 1 || size.height <= 1) throw new Error('Browser screenshot exceeds the result limit')
            image = image.resize({ width: Math.max(1, Math.floor(size.width * 0.75)), height: Math.max(1, Math.floor(size.height * 0.75)) })
            data = image.toPNG().toString('base64')
          }
          ;({ width, height } = image.getSize())
          const result = { data, width, height }
          return hasBrowserFrame(result) ? result : undefined
        },
        navigate: (url, options) => navigation(async () => {
          const scope = options?.sameOrigin
          if (scope && policy.loopbackOrigin(url) !== scope.origin) throw new Error('The browser navigation target changed')
          requested = url
          scopedOrigin = scope?.origin
          try {
            await waitForNavigation(() => wc.loadURL(url), { signal: scope?.signal })
            if (scope && !withinNavigationScope(wc.getURL(), true)) throw new Error('The browser navigated outside the approved origin')
          } catch (error) {
            if (scope && !wc.isDestroyed()) wc.stop()
            throw error
          } finally {
            requested = undefined
            scopedOrigin = undefined
          }
        }, options),
        back: options => navigation(async () => {
          if (!wc.navigationHistory.canGoBack()) return
          requested = wc.navigationHistory.getEntryAtIndex(wc.navigationHistory.getActiveIndex() - 1).url
          try { await waitForNavigation(() => wc.navigationHistory.goBack()) } finally { requested = undefined }
        }, options),
        forward: options => navigation(async () => {
          if (!wc.navigationHistory.canGoForward()) return
          requested = wc.navigationHistory.getEntryAtIndex(wc.navigationHistory.getActiveIndex() + 1).url
          try { await waitForNavigation(() => wc.navigationHistory.goForward()) } finally { requested = undefined }
        }, options),
        reload: options => navigation(() => waitForNavigation(() => wc.reload(), { reload: true }), options),
        destroy,
        clearData: () => ses.clearData(),
      }
    },
  }
}

/** Native operations kept outside the Electron-free presentation coordinator. */
export function createBrowserPanePresentationNative(): BrowserPanePresentationNative {
  const owners = new WeakMap<BrowserPaneView, Electron.BrowserWindow>()
  const bounds = new WeakMap<BrowserPaneView, Electron.Rectangle>()
  const visibility = new WeakMap<BrowserPaneView, boolean>()
  const native = (view: import('./browserPaneHost.js').BrowserPaneView): Electron.WebContentsView => {
    if (!view.nativeView) throw new Error('Browser native view is unavailable')
    return view.nativeView as Electron.WebContentsView
  }
  return {
    prepareHidden: (window, view) => {
      const owner = window as Electron.BrowserWindow
      const content = native(view)
      const wc = content.webContents
      // An unattached WebContentsView can report native bounds while the
      // document sees 0×0. Give it a surface without selecting the user's pane.
      const rect = content.getBounds()
      const surface = new BaseWindow({ show: false, frame: false, focusable: false, skipTaskbar: true, width: rect.width, height: rect.height })
      const refresh = () => {
        // The first swap from about:blank can leave Chromium without a
        // capturable surface until the native bounds change.
        if (surface.isDestroyed() || wc.isDestroyed()) return
        content.setBounds({ ...rect, width: rect.width - 1 })
        content.setBounds(rect)
      }
      const release = () => {
        owner.off('closed', release)
        wc.off('destroyed', release)
        wc.off('did-navigate', refresh)
        if (surface.isDestroyed()) return
        try {
          if (!wc.isDestroyed()) content.setVisible(false)
          surface.contentView.removeChildView(content)
        } finally { surface.destroy() }
      }
      try {
        surface.contentView.addChildView(content)
        content.setVisible(true)
        wc.once('did-navigate', refresh)
        wc.once('destroyed', release)
        owner.once('closed', release)
      } catch (error) { release(); throw error }
      return release
    },
    attach: (window, view) => {
      const target = window as Electron.BrowserWindow
      if (target.isDestroyed()) throw new Error('Browser window is closed')
      target.contentView.addChildView(native(view))
      bounds.delete(view)
      visibility.delete(view)
      owners.set(view, target)
    },
    detach: (window, view) => {
      const target = window as Electron.BrowserWindow
      if (!target.isDestroyed()) target.contentView.removeChildView(native(view))
      owners.delete(view)
      bounds.delete(view)
      visibility.delete(view)
    },
    bounds: (view, rect) => {
      const owner = owners.get(view)
      if (!owner || owner.isDestroyed()) throw new Error('Browser window is closed')
      // Renderer rectangles are CSS pixels; child-view bounds are device-independent pixels.
      const zoom = owner.webContents.getZoomFactor()
      const x = Math.round(rect.x * zoom), y = Math.round(rect.y * zoom)
      const next = { x, y,
        width: Math.round((rect.x + rect.width) * zoom) - x,
        height: Math.round((rect.y + rect.height) * zoom) - y }
      const previous = bounds.get(view)
      // Compare only after zoom conversion so unchanged CSS heartbeats still track zoom.
      if (previous && previous.x === next.x && previous.y === next.y && previous.width === next.width && previous.height === next.height) return
      bounds.delete(view)
      native(view).setBounds(next)
      bounds.set(view, next)
    },
    visible: (view, visible) => {
      if (!owners.has(view)) return
      const target = native(view)
      if (!target.webContents || target.webContents.isDestroyed()) { visibility.delete(view); return }
      if (visibility.get(view) === visible) return
      visibility.delete(view)
      target.setVisible(visible)
      visibility.set(view, visible)
    },
    capture: async view => {
      if (!view.capturePage) throw new Error('Browser capture is unavailable')
      const image = await view.capturePage(BROWSER_SCREENSHOT_MAX_PIXELS)
      return hasBrowserFrame(image) ? `data:image/png;base64,${image.data}` : undefined
    },
  }
}
