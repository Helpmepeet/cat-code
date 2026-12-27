import { pathToFileURL } from 'node:url'
import type { BrowserPaneHost, BrowserPaneRecord, BrowserPaneView } from './browserPaneHost.js'
import type { BrowserPaneSnapshot, BrowserPaneEvent, BrowserPaneLayout, BrowserPaneCommand, BrowserPaneCommandResult } from '../shared/browserPanePresentation.js'

export interface BrowserPanePresentationNative {
  prepareHidden?(window: unknown, view: BrowserPaneView): () => void
  attach(window: unknown, view: BrowserPaneView): void
  detach(window: unknown, view: BrowserPaneView): void
  bounds(view: BrowserPaneView, rect: { x: number; y: number; width: number; height: number }): void
  visible(view: BrowserPaneView, visible: boolean): void
  capture(view: BrowserPaneView): Promise<string | undefined>
}
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,'
export type BrowserPanePresentationDependencies = {
  host: BrowserPaneHost
  hasSession: (id: string) => boolean
  window: () => unknown | null
  native: BrowserPanePresentationNative
  publish: (event: BrowserPaneEvent) => void
  openExternal: (url: string) => Promise<unknown>
  now?: () => number
  schedule?: (callback: () => void, milliseconds: number) => (() => void)
  onError?: (error: unknown) => void
}
function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}
function validLayout(value: unknown): value is BrowserPaneLayout {
  if (!closed(value, ['appSessionId', 'rect', 'overlay', 'accent']) || typeof value.appSessionId !== 'string' || typeof value.overlay !== 'boolean') return false
  const accent = value.accent
  if (!closed(accent, ['r', 'g', 'b']) || !['r', 'g', 'b'].every(k => Number.isInteger(accent[k]) && (accent[k] as number) >= 0 && (accent[k] as number) <= 255)) return false
  const rect = value.rect
  return rect === null || closed(rect, ['x', 'y', 'width', 'height']) && ['x', 'y', 'width', 'height'].every(k => typeof rect[k] === 'number' && Number.isFinite(rect[k]) && (rect[k] as number) >= 0 && (rect[k] as number) <= 32768)
}
/** Main-only state. The renderer receives cloned snapshots, never the native records. */
export class BrowserPanePresentation {
  private readonly records = new Map<string, BrowserPaneRecord>()
  private readonly states = new Map<string, BrowserPaneSnapshot>()
  private readonly projectedDocuments = new Map<string, number>()
  private readonly versions = new Map<string, number>()
  private readonly attached = new Map<BrowserPaneView, unknown>()
  private readonly hidden = new Map<BrowserPaneView, () => void>()
  private selected: BrowserPaneLayout | null = null
  private reportedAt = 0
  private epoch = 0
  private pendingCapture: { record: BrowserPaneRecord; epoch: number; documentVersion: number; promise: Promise<void> } | undefined
  private cancelTimer: (() => void) | undefined
  private disposed = false
  constructor(private readonly deps: BrowserPanePresentationDependencies) {}
  private report(error: unknown): void {
    if (this.deps.onError) this.deps.onError(error)
    else console.error('[browser-pane-presentation]', error)
  }
  private known(id: string): boolean { return /^[A-Za-z0-9_-]{1,128}$/.test(id) && this.deps.hasSession(id) }
  private now(): number { return this.deps.now?.() ?? Date.now() }
  private emit(id: string): void {
    const state = this.states.get(id)
    this.deps.publish({ appSessionId: id, state: state ? { ...state } : null })
  }
  snapshots(): BrowserPaneSnapshot[] { return [...this.states.values()].filter(state => this.known(state.appSessionId)).map(state => ({ ...state })) }
  async onHostChange(record: BrowserPaneRecord | undefined, id: string): Promise<void> {
    if (this.disposed) return
    const version = (this.versions.get(id) ?? 0) + 1
    this.versions.set(id, version)
    const previous = this.records.get(id)
    if (previous && previous !== record) {
      this.release(previous)
      this.projectedDocuments.delete(id)
    }
    if (!record || !this.known(id)) {
      if (previous === record && previous) this.release(previous)
      this.records.delete(id); this.states.delete(id); this.projectedDocuments.delete(id)
      this.emit(id)
      return
    }
    this.records.set(id, record)
    const documentVersion = record.documentVersion
    const current = () => !this.disposed && this.versions.get(id) === version && this.records.get(id) === record
    try {
      if (previous !== record && this.deps.native.prepareHidden) {
        const window = this.deps.window()
        if (window) this.hidden.set(record.view, this.deps.native.prepareHidden(window, record.view))
      }
      if (this.projectedDocuments.get(id) !== documentVersion) {
        this.clearStill(id)
        if (this.selected?.appSessionId === id && this.selected.overlay) this.deps.native.visible(record.view, false)
      }
      const url = record.view.getURL?.() || record.url
      const local = await this.deps.host.policy.localPath(id, url)
      if (!current()) return
      const history = record.view.history?.() ?? { canGoBack: false, canGoForward: false }
      const historyEntry = await record.view.historyEntry?.()
      if (!current()) return
      this.projectedDocuments.set(id, documentVersion)
      this.states.set(id, { appSessionId: id, url, displayUrl: local ?? url, title: record.view.getTitle?.().slice(0, 8192), controller: record.controller, ...history, historyEntry, still: this.states.get(id)?.still ?? null, agentUseSequence: record.agentUseSequence })
      this.emit(id)
      await this.reconcile()
    } catch (error) { if (current()) { this.hide(record); this.report(error) } }
  }
  private hide(record: BrowserPaneRecord): void {
    record.visible = false
    try { this.deps.native.visible(record.view, false) } catch (error) { this.report(error) }
  }
  private release(record: BrowserPaneRecord): void {
    this.hide(record)
    try { this.releaseHidden(record.view) } catch (error) { this.report(error) }
    const window = this.attached.get(record.view)
    if (window !== undefined) {
      try { this.deps.native.detach(window, record.view) } catch (error) { this.report(error) }
      this.attached.delete(record.view)
    }
  }
  private releaseHidden(view: BrowserPaneView): void {
    const release = this.hidden.get(view)
    if (!release) return
    this.hidden.delete(view)
    release()
  }
  private clearStill(id: string): void {
    const state = this.states.get(id)
    if (state?.still) { state.still = null; this.emit(id) }
  }
  rendererLost(): void {
    this.epoch++
    this.selected = null
    this.pendingCapture = undefined
    this.cancelTimer?.(); this.cancelTimer = undefined
    for (const [id, record] of this.records) { this.hide(record); this.clearStill(id) }
  }
  dispose(): void {
    this.rendererLost()
    this.disposed = true
    for (const record of this.records.values()) this.release(record)
    this.records.clear(); this.states.clear(); this.projectedDocuments.clear()
  }
  private armTimer(): void {
    this.cancelTimer?.()
    const callback = () => {
      if (!this.selected) return
      if (this.now() - this.reportedAt >= 1500) this.rendererLost()
      else this.armTimer()
    }
    const ms = Math.max(1, 1500 - (this.now() - this.reportedAt))
    if (this.deps.schedule) this.cancelTimer = this.deps.schedule(callback, ms)
    else { const timer = setTimeout(callback, ms); timer.unref?.(); this.cancelTimer = () => clearTimeout(timer) }
  }
  async layout(input: BrowserPaneLayout): Promise<void> {
    if (this.disposed) return
    if (!validLayout(input) || !this.known(input.appSessionId)) { this.rendererLost(); return }
    const changed = JSON.stringify(this.selected) !== JSON.stringify(input)
    if (changed) { this.epoch++; this.pendingCapture = undefined }
    this.selected = { ...input, rect: input.rect ? { ...input.rect } : null, accent: { ...input.accent } }
    this.reportedAt = this.now()
    this.armTimer()
    try { await this.reconcile(input.appSessionId) } catch (error) { this.rendererLost(); this.report(error) }
  }
  private async reconcile(checkedId?: string): Promise<void> {
    const input = this.selected
    const window = this.deps.window()
    const record = input?.rect && window && this.now() - this.reportedAt < 1500 &&
      (input.appSessionId === checkedId || this.known(input.appSessionId))
      ? this.records.get(input.appSessionId) : undefined
    for (const [id, candidate] of this.records) {
      if (candidate !== record) { this.hide(candidate); this.clearStill(id) }
    }
    if (!input?.rect || !record || !window) return
    const { rect } = input
    const x = Math.ceil(rect.x + 2), y = Math.ceil(rect.y + 2)
    const width = Math.floor(rect.x + rect.width - 2) - x, height = Math.floor(rect.y + rect.height - 2) - y
    if (width <= 0 || height <= 0) { this.hide(record); this.clearStill(record.id); return }
    const previousWindow = this.attached.get(record.view)
    // Moving about:blank between windows during its first navigation can leave
    // the document stuck at the old size even after the live bounds are set.
    if (this.hidden.has(record.view) && record.documentVersion === 0) {
      record.visible = true
      return
    }
    // An initial overlay can take its still without covering the renderer.
    if (!input.overlay || !this.hidden.has(record.view)) {
      if (previousWindow !== window) {
        this.hide(record)
        this.releaseHidden(record.view)
        if (previousWindow !== undefined) this.deps.native.detach(previousWindow, record.view)
        this.deps.native.attach(window, record.view)
        this.attached.set(record.view, window)
      }
      this.deps.native.bounds(record.view, { x, y, width, height })
    }
    record.cdp?.setAccent(input.accent)
    // A selected browser remains LRU-protected while an overlay shows its still.
    record.visible = true
    if (!input.overlay) {
      this.clearStill(record.id)
      this.deps.native.visible(record.view, true)
      return
    }
    const documentVersion = record.documentVersion
    if (!record.documentLoaded || this.projectedDocuments.get(record.id) !== documentVersion || this.states.get(record.id)?.still) {
      this.deps.native.visible(record.view, false)
      return
    }
    if (this.pendingCapture?.record === record && this.pendingCapture.epoch === this.epoch && this.pendingCapture.documentVersion === documentVersion) return this.pendingCapture.promise
    const epoch = this.epoch
    const current = () => this.epoch === epoch && this.records.get(record.id) === record && record.documentVersion === documentVersion &&
      this.selected?.appSessionId === record.id && this.selected.overlay
    const promise = (async () => {
      try {
        const still = await this.deps.native.capture(record.view)
        if (!current()) return
        if (this.now() - this.reportedAt >= 1500 || this.deps.window() !== window || !this.known(record.id)) { this.rendererLost(); return }
        if (still === undefined) return
        if (!still.startsWith(PNG_DATA_URL_PREFIX) || still.length <= PNG_DATA_URL_PREFIX.length || still.length > 4_000_000) throw new Error('Invalid browser still capture')
        const state = this.states.get(record.id)
        if (state) { state.still = still; this.emit(record.id) }
      } catch (error) { if (current()) this.report(error) }
      finally {
        // Never let an old capture hide a newer session or a newly shown live view.
        if (current()) this.deps.native.visible(record.view, false)
      }
    })()
    this.pendingCapture = { record, epoch, documentVersion, promise }
    await promise
    if (this.pendingCapture?.promise === promise) this.pendingCapture = undefined
  }
  async command(input: BrowserPaneCommand): Promise<BrowserPaneCommandResult> {
    const fail = (message: string): BrowserPaneCommandResult => ({ ok: false, message })
    const historyCommand = input?.command === 'history'
    if (this.disposed || !closed(input, historyCommand ? ['appSessionId', 'command', 'historyEntry'] : ['appSessionId', 'command']) || typeof input.appSessionId !== 'string' || !this.known(input.appSessionId) || !['back', 'forward', 'reload', 'external', 'close', 'takeover', 'handback', 'history'].includes(input.command) || historyCommand && (typeof input.historyEntry !== 'string' || !/^[a-f0-9-]{36}:\d{1,16}$/.test(input.historyEntry))) return fail('Invalid browser command')
    const id = input.appSessionId
    const record = this.deps.host.get(id)
    if (!record) return fail('No browser page is open')
    try {
      switch (input.command) {
        case 'history':
          await this.deps.host.restoreHistoryEntry(id, input.historyEntry)
          break
        case 'handback':
          this.deps.host.handBack(id)
          break
        case 'takeover':
          // Do not show the native view over an overlay. A fresh live layout may show it.
          this.deps.host.takeOver(id)
          break
        case 'close':
          this.release(record)
          if (this.selected?.appSessionId === id) {
            this.epoch++
            this.selected = null
            this.pendingCapture = undefined
            this.cancelTimer?.(); this.cancelTimer = undefined
          }
          this.clearStill(id)
          return { ok: true }
        case 'external': {
          const url = record.view.getURL?.() || record.url
          const local = await this.deps.host.policy.localPath(id, url)
          if (!this.known(id) || this.deps.host.get(id) !== record) return fail('The browser page is closed')
          if (!local && !this.deps.host.policy.loopback(url)) return fail('This browser URL cannot be opened externally')
          await this.deps.openExternal(local ? pathToFileURL(local).href : url)
          break
        }
        default: {
          const result = await this.deps.host.headerNavigate(id, { action: input.command })
          if (result.ok === false) return fail(result.error.message)
        }
      }
      await this.onHostChange(this.deps.host.get(id), id)
      return { ok: true }
    } catch (error) { this.report(error); return fail(error instanceof Error ? error.message : String(error)) }
  }
}
