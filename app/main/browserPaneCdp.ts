import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserActInput, BrowserDescribeInput, BrowserRequestValues } from '../shared/browserPane.js'
import { BROWSER_ARM_CONFIRM_SCRIPT, BROWSER_DIALOG_BINDING, BROWSER_DIALOG_SCRIPT } from './browserPaneDialogs.js'
import { browserCursorScript } from './browserPaneCursor.js'
import type { BrowserLinkDestination } from './browserPanePolicy.js'

export type BrowserDispatchGate = () => void
export type BrowserCdpCommand = (method: string, params?: any, sessionId?: string) => Promise<any>
export type BrowserCapturedPage = { data: string; width: number; height: number }
export const BROWSER_SCREENSHOT_MAX_PIXELS = 2_000_000
const SCREENSHOT_RETRY_DELAYS_MS = [0, 25, 50, 100, 150, 175]
export class BrowserScreenshotUnavailable extends Error {}

export function hasBrowserFrame(image: BrowserCapturedPage | undefined): image is BrowserCapturedPage {
  return !!image && Number.isInteger(image.width) && image.width > 0 &&
    Number.isInteger(image.height) && image.height > 0 && image.data.length > 0
}

const MAX_TEXT = 32_000
const MAX_NODES = 300
const READ_PAGE = `(() => {
  const width = window.innerWidth, height = window.innerHeight;
  const root = document.documentElement;
  const clientWidth = (document.compatMode === 'BackCompat' ? document.body : root)?.clientWidth ?? width;
  const scrollWidth = (document.scrollingElement ?? root)?.scrollWidth ?? clientWidth;
  return { text: document.body?.innerText?.slice(0, ${MAX_TEXT + 1}) || '',
    viewport: { width, height, horizontalOverflow: scrollWidth > clientWidth } };
})()`
const READ_STATES = ['checked', 'selected', 'disabled', 'expanded'] as const
type AxProperty = { name: string; value?: { type?: string; value?: unknown } }
function readState(name: typeof READ_STATES[number], property: AxProperty['value']): boolean | 'mixed' | undefined {
  if ((property?.type === 'boolean' || property?.type === 'booleanOrUndefined') && typeof property.value === 'boolean') return property.value
  // Chromium encodes checked as a tri-state token, including native checkboxes.
  if (name === 'checked' && property?.type === 'tristate') {
    if (property.value === 'true') return true
    if (property.value === 'false') return false
    if (property.value === 'mixed') return 'mixed'
  }
}
export function isUserBrowserInput(input: { type: string; _modifiers?: number }): boolean {
  return ['mouseDown', 'rawKeyDown', 'keyDown', 'touchStart'].includes(input.type) && !((input._modifiers ?? 0) & (1 << 23))
}
const TARGET_DETAILS = `function() {
  let e = this;
  if (!e || !e.ownerDocument) throw new Error('No target element');
  let w = e.ownerDocument.defaultView, crossOrigin = false;
  try { crossOrigin = w.location.origin !== w.top.location.origin; } catch { crossOrigin = true; }
  if (e.tagName === 'IFRAME' || e.tagName === 'FRAME') {
    try { if (!e.contentDocument || e.contentWindow.location.origin !== w.top.location.origin) crossOrigin = true; } catch { crossOrigin = true; }
  }
  const r = e.getBoundingClientRect(); let x = r.left + r.width / 2, y = r.top + r.height / 2;
  try { while (w !== w.top) {
    const f = w.frameElement, b = f.getBoundingClientRect(), ow = f.ownerDocument.defaultView;
    const s = ow?.getComputedStyle?.(f);
    const bl = parseFloat(s?.borderLeftWidth) || f.clientLeft || 0, bt = parseFloat(s?.borderTopWidth) || f.clientTop || 0;
    const pl = parseFloat(s?.paddingLeft) || 0, pt = parseFloat(s?.paddingTop) || 0;
    const sx = f.offsetWidth > 0 ? b.width / f.offsetWidth : 1, sy = f.offsetHeight > 0 ? b.height / f.offsetHeight : 1;
    x = b.left + (bl + pl + x) * sx; y = b.top + (bt + pt + y) * sy; w = w.parent;
  } } catch { crossOrigin = true; }
  return { crossOrigin, password: e.tagName === 'INPUT' && e.type === 'password', x, y,
    tag: e.tagName, role: e.getAttribute('role') || (e.tagName === 'INPUT' ? 'textbox' : e.tagName.toLowerCase()),
    name: (e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.innerText || e.getAttribute('placeholder') || '').slice(0, 200) };
}`
// A ref names an element, but pointer events hit whatever is on top at that point.
const REF_POINT = `function() {
  let element = this, w = element.ownerDocument.defaultView;
  const box = element.getBoundingClientRect();
  if (!element.isConnected || box.width <= 0 || box.height <= 0) return null;
  let x = box.left + box.width / 2, y = box.top + box.height / 2;
  for (let depth = 0; depth < 20; depth++) {
    if (x < 0 || y < 0 || x >= w.innerWidth || y >= w.innerHeight) return null;
    const root = element.getRootNode(), hit = root.elementFromPoint(x, y);
    if (!hit || !element.contains(hit)) return null;
    if (root.host) { element = root.host; continue; }
    if (w === w.top) return { x, y };
    const frame = w.frameElement;
    if (!frame) return null;
    const bounds = frame.getBoundingClientRect(), ow = frame.ownerDocument.defaultView;
    const style = ow?.getComputedStyle?.(frame);
    const bl = parseFloat(style?.borderLeftWidth) || frame.clientLeft || 0, bt = parseFloat(style?.borderTopWidth) || frame.clientTop || 0;
    const pl = parseFloat(style?.paddingLeft) || 0, pt = parseFloat(style?.paddingTop) || 0;
    const sx = frame.offsetWidth > 0 ? bounds.width / frame.offsetWidth : 1, sy = frame.offsetHeight > 0 ? bounds.height / frame.offsetHeight : 1;
    if (!(sx > 0) || !(sy > 0)) return null;
    x = bounds.left + (bl + pl + x) * sx; y = bounds.top + (bt + pt + y) * sy;
    element = frame; w = w.parent;
  }
  return null;
}`
function targetExpression(input: BrowserActInput): string {
  const point = input.x !== undefined
  return `(() => {
    let d = document, e, x = ${JSON.stringify(input.x ?? 0)}, y = ${JSON.stringify(input.y ?? 0)};
    for (let i = 0; i < 20; i++) {
      e = ${point ? 'd.elementFromPoint(x, y)' : 'd.activeElement'};
      if (!e) throw new Error('No target element');
      while (e.shadowRoot && ${point ? 'e.shadowRoot.elementFromPoint(x, y)' : 'e.shadowRoot.activeElement'}) e = ${point ? 'e.shadowRoot.elementFromPoint(x, y)' : 'e.shadowRoot.activeElement'};
      if (e.tagName !== 'IFRAME' && e.tagName !== 'FRAME') return e;
      try {
        if (!e.contentDocument || e.contentWindow.location.origin !== window.location.origin) throw new Error('Cross-origin iframe actions are refused');
        const r = e.getBoundingClientRect(), ow = e.ownerDocument.defaultView, s = ow?.getComputedStyle?.(e);
        const bl = parseFloat(s?.borderLeftWidth) || e.clientLeft || 0, bt = parseFloat(s?.borderTopWidth) || e.clientTop || 0;
        const pl = parseFloat(s?.paddingLeft) || 0, pt = parseFloat(s?.paddingTop) || 0;
        const sx = e.offsetWidth > 0 ? r.width / e.offsetWidth : 1, sy = e.offsetHeight > 0 ? r.height / e.offsetHeight : 1;
        if (!(sx > 0) || !(sy > 0)) throw new Error('No target element');
        x = (x - r.left) / sx - (bl + pl); y = (y - r.top) / sy - (bt + pt); d = e.contentDocument;
      } catch (err) {
        if (err instanceof Error && err.message === 'No target element') throw err;
        throw new Error('Cross-origin iframe actions are refused');
      }
    }
    throw new Error('Target frame nesting is too deep');
  })()`
}
const KEYS: Record<string, { key: string; code: string; windowsVirtualKeyCode: number }> = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 }, Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 }, ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 }, End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 }, PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
}
export class BrowserPaneCdp {
  generation: number
  private nextRef = 0
  private refs = new Map<string, number>()
  private dialogs: string[] = []
  private accent = { r: 244, g: 114, b: 182 }
  private marked = false
  private screenshotScale: { x: number; y: number } | undefined
  constructor(private readonly deps: {
    command: BrowserCdpCommand
    url: () => string
    displayUrl?: () => Promise<string>
    readLinkDestination?: (url: string, source: string) => Promise<BrowserLinkDestination | undefined>
    capture: (maxPixels: number) => Promise<BrowserCapturedPage | undefined>
    onDialog?: (report: { type: string; message: string; accepted: boolean }) => void
    onNativeDialog?: (open: boolean) => void
    nextGeneration?: () => number
  }) { this.generation = deps.nextGeneration?.() ?? 1 }
  navigated(): void { this.generation = this.deps.nextGeneration?.() ?? this.generation + 1; this.nextRef = 0; this.refs.clear(); this.screenshotScale = undefined }
  setAccent(accent: { r: number; g: number; b: number }): void {
    if (Object.values(accent).every(value => Number.isInteger(value) && value >= 0 && value <= 255)) this.accent = { ...accent }
  }
  async clearMark(gate: BrowserDispatchGate): Promise<void> {
    if (!this.marked) return
    await this.send('Runtime.evaluate', { expression: browserCursorScript(null) }, gate)
    this.marked = false
  }
  private async markPoint(x: number, y: number, gate: BrowserDispatchGate): Promise<void> {
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return
    gate()
    // Takeover must be able to clear a pointer even while its command is in flight.
    this.marked = true
    await this.send('Runtime.evaluate', { expression: browserCursorScript({ x, y, color: this.accent }) }, gate)
  }
  private async send(method: string, params: any, gate: BrowserDispatchGate, sessionId?: string): Promise<any> {
    gate()
    const result = await this.deps.command(method, params, sessionId)
    gate()
    if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Browser script failed')
    return result
  }
  async initialize(gate: BrowserDispatchGate, sessionId?: string): Promise<void> {
    await this.send('Page.enable', {}, gate, sessionId)
    await this.send('Page.setInterceptFileChooserDialog', { enabled: true }, gate, sessionId)
    await this.send('Runtime.enable', {}, gate, sessionId)
    await this.send('Runtime.addBinding', { name: BROWSER_DIALOG_BINDING }, gate, sessionId)
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: BROWSER_DIALOG_SCRIPT }, gate, sessionId)
    await this.send('Runtime.evaluate', { expression: BROWSER_DIALOG_SCRIPT }, gate, sessionId)
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, gate, sessionId)
  }
  async event(method: string, params: any, gate: BrowserDispatchGate, sessionId?: string): Promise<void> {
    if (method === 'Target.attachedToTarget') {
      const child = params.sessionId as string
      try { if (params.targetInfo?.type === 'iframe') await this.initialize(gate, child) }
      finally { await this.send('Runtime.runIfWaitingForDebugger', {}, gate, child) }
    }
    if (method === 'Page.javascriptDialogOpening') this.deps.onNativeDialog?.(true)
    if (method === 'Page.javascriptDialogClosed') this.deps.onNativeDialog?.(false)
    if (method === 'Runtime.bindingCalled' && params.name === BROWSER_DIALOG_BINDING) {
      try {
        const report = JSON.parse(params.payload)
        if (!['alert', 'confirm'].includes(report.type) || typeof report.message !== 'string') return
        const safe = { type: report.type as string, message: report.message.slice(0, 2000), accepted: report.accepted === true }
        this.dialogs.push(`${safe.type}: ${safe.message}${safe.accepted ? ' (accepted)' : ''}`)
        this.dialogs = this.dialogs.slice(-10)
        this.deps.onDialog?.(safe)
      } catch { /* A malformed page report does not alter dialog state. */ }
    }
  }
  async read(gate: BrowserDispatchGate): Promise<BrowserRequestValues['browser.read']> {
    const generation = this.generation
    const url = this.deps.url()
    const readGate = () => {
      gate()
      if (generation !== this.generation) throw new Error('The page changed while reading; read it again')
    }
    const tree = await this.send('Accessibility.getFullAXTree', {}, readGate)
    const { result } = await this.send('Runtime.evaluate', { expression: READ_PAGE, returnByValue: true }, readGate)
    const page = result?.value
    if (!Array.isArray(tree.nodes) || typeof page?.text !== 'string') throw new Error('Browser read returned an invalid response')
    const { width, height, horizontalOverflow } = page.viewport ?? {}
    const viewport = Number.isSafeInteger(width) && width >= 0 && Number.isSafeInteger(height) && height >= 0 && typeof horizontalOverflow === 'boolean'
      ? { width, height, horizontalOverflow } : undefined
    const nodes: any[] = tree.nodes
    let snapshot = '', truncated = nodes.length > MAX_NODES
    const refs = new Map<string, number>()
    const destinations = new Map<string, BrowserLinkDestination | undefined>()
    for (const node of nodes.slice(0, MAX_NODES)) {
      if (node.ignored) continue
      const role = String(node.role?.value ?? 'element').slice(0, 100)
      const properties: AxProperty[] = Array.isArray(node.properties) ? node.properties : []
      // AX represents native input and textarea values as editable text children, too.
      if ((role === 'StaticText' || role === 'InlineTextBox') && properties.some(p => p.name === 'editable')) continue
      const name = String(node.name?.value ?? '').slice(0, 200)
      const states = READ_STATES.flatMap(key => {
        const state = readState(key, properties.find(property => property.name === key)?.value)
        return state === undefined ? [] : [` ${key}=${state}`]
      }).join('')
      const ref = typeof node.backendDOMNodeId === 'number' ? `g${generation}r${++this.nextRef}` : ''
      let destination: BrowserLinkDestination | undefined
      if (role === 'link' && this.deps.readLinkDestination) {
        const target = properties.find(property => property.name === 'url')?.value
        if (target?.type === 'string' && typeof target.value === 'string') {
          if (!destinations.has(target.value)) {
            const safe = await this.deps.readLinkDestination(target.value, url)
            readGate()
            destinations.set(target.value, safe)
          }
          destination = destinations.get(target.value)
        }
      }
      const href = destination ? ` ${destination.partsOmitted ? 'hrefHint' : 'href'}=${JSON.stringify(destination.url)}` : ''
      const line = `${ref} ${role} ${JSON.stringify(name)}${states}${href}\n`
      if (snapshot.length + line.length > MAX_TEXT) { truncated = true; break }
      if (ref) refs.set(ref, node.backendDOMNodeId)
      snapshot += line
    }
    readGate()
    this.refs = refs
    const raw: string = page.text
    truncated ||= raw.length > MAX_TEXT
    if (this.dialogs.length) snapshot += this.dialogs.splice(0).map(report => `[dialog] ${report}\n`).join('')
    if (truncated) snapshot += '[truncated]\n'
    return { url, text: raw.slice(0, MAX_TEXT), snapshot, truncated, generation, ...(viewport && { viewport }) }
  }
  async screenshot(gate: BrowserDispatchGate): Promise<BrowserRequestValues['browser.screenshot']> {
    const generation = this.generation
    const captureGate = () => {
      gate()
      if (generation !== this.generation) throw new Error('The page changed while capturing; take another screenshot')
    }
    const readViewport = async () => (await this.send('Runtime.evaluate', {
      expression: '({ width: window.innerWidth, height: window.innerHeight })', returnByValue: true,
    }, captureGate)).result?.value
    for (const wait of SCREENSHOT_RETRY_DELAYS_MS) {
      if (wait) await delay(wait)
      const viewport = await readViewport()
      captureGate()
      const image = await this.deps.capture(BROWSER_SCREENSHOT_MAX_PIXELS)
      captureGate()
      if (!hasBrowserFrame(image)) continue
      if (image.width > 4096 || image.height > 4096 || image.width * image.height > BROWSER_SCREENSHOT_MAX_PIXELS) throw new Error('Browser screenshot exceeds the pixel limit')
      if (image.data.length > 3_900_000) throw new Error('Browser screenshot exceeds the result limit')
      // A layout change during capture can leave the pixels and CSS coordinates out of sync.
      const currentViewport = await readViewport()
      captureGate()
      if (!Number.isFinite(viewport?.width) || !Number.isFinite(viewport?.height) || viewport.width <= 0 || viewport.height <= 0 ||
          viewport.width !== currentViewport?.width || viewport.height !== currentViewport?.height) continue
      this.screenshotScale = { x: viewport.width / image.width, y: viewport.height / image.height }
      return { ...image, mimeType: 'image/png' }
    }
    throw new BrowserScreenshotUnavailable('Browser screenshot is unavailable. Open the browser pane or dismiss any overlay, then try again.')
  }
  private cssPoint(input: BrowserActInput): BrowserActInput {
    if (input.x === undefined || input.y === undefined || !this.screenshotScale) return input
    return { ...input, x: input.x * this.screenshotScale.x, y: input.y * this.screenshotScale.y }
  }
  private async target(input: BrowserActInput, gate: BrowserDispatchGate, scrollIntoView = false): Promise<{ objectId: string; details: any }> {
    let objectId: string | undefined
    if (input.ref !== undefined) {
      const backendNodeId = this.refs.get(input.ref)
      if (!backendNodeId || !input.ref.startsWith(`g${this.generation}r`)) throw new Error('The browser ref is stale; read the page again')
      objectId = (await this.send('DOM.resolveNode', { backendNodeId }, gate)).object?.objectId
      if (objectId) {
        // AX text nodes refer to a DOM Text; actions belong to its containing element.
        objectId = (await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function() { return this.nodeType === 1 ? this : this.parentElement; }' }, gate)).result?.objectId
      }
    } else {
      objectId = (await this.send('Runtime.evaluate', { expression: targetExpression(input) }, gate)).result?.objectId
    }
    if (!objectId) throw new Error('The browser target is unavailable')
    const result = await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: TARGET_DETAILS, returnByValue: true }, gate)
    let details = result.result?.value
    if (!details) throw new Error('The browser target is unavailable')
    if (details.crossOrigin) throw new Error('Cross-origin iframe actions are refused')
    if (scrollIntoView && input.ref) {
      // Page CSS can animate the scroll, leaving the next measurement at the old position.
      await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function() { this.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }); }' }, gate)
      details = (await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: TARGET_DETAILS, returnByValue: true }, gate)).result?.value
      if (!details || details.crossOrigin) throw new Error('Cross-origin iframe actions are refused')
    }
    return { objectId, details }
  }
  private validate(input: BrowserActInput): void {
    if ((input.action === 'click' || input.action === 'hover' || input.action === 'scroll') &&
        input.ref === undefined && (input.x === undefined || input.y === undefined)) {
      throw new Error(`${input.action[0]!.toUpperCase()}${input.action.slice(1)} needs a ref or point`)
    }
    if (input.action === 'key' && !Object.hasOwn(KEYS, input.key ?? '')) throw new Error('This browser key is not allowed')
    if ((input.text?.length ?? 0) > 16_000 || (input.value?.length ?? 0) > 4_000) throw new Error('Browser input is too long')
    if (input.action === 'scroll' && input.deltaX === undefined && input.deltaY === undefined) throw new Error('Scroll needs a delta')
  }
  private async description(input: BrowserActInput, details?: any): Promise<string> {
    const target = details ? `${details.role || 'element'} ${JSON.stringify(details.name || '')}` : 'the next confirm'
    const action = input.action === 'type' ? `type ${JSON.stringify(input.text)} into` : input.action === 'key' ? `press ${input.key} on` : input.action === 'select' ? `select ${JSON.stringify(input.value)} in` : input.action === 'acceptConfirm' ? 'accept' : input.action
    const description = `${action} ${target} on ${await this.deps.displayUrl?.() ?? this.deps.url()}`
    return description.length > 7800 ? `${description.slice(0, 7780)} [truncated]` : description
  }
  async describe(input: BrowserDescribeInput, gate: BrowserDispatchGate): Promise<BrowserRequestValues['browser.describe']> {
    let description: string
    if (input.operation === 'act') {
      const act = this.cssPoint(input.act!)
      this.validate(act)
      const target = act.action === 'acceptConfirm' ? undefined : await this.target(act, gate)
      if (target?.details.password && (act.action === 'type' || act.action === 'key')) throw new Error('Typing into password fields is refused; take over to type it')
      description = await this.description(act, target?.details)
    } else if (input.operation === 'navigate') description = input.navigate!.action === 'navigate' ? `navigate to ${input.navigate!.target}` : `${input.navigate!.action} on ${await this.deps.displayUrl?.() ?? this.deps.url()}`
    else description = `${input.operation} on ${await this.deps.displayUrl?.() ?? this.deps.url()}`
    gate()
    return { description: description.slice(0, 8192), url: this.deps.url() }
  }
  async act(input: BrowserActInput, gate: BrowserDispatchGate): Promise<BrowserRequestValues['browser.act']> {
    input = this.cssPoint(input)
    this.validate(input)
    let description: string
    if (input.action === 'acceptConfirm') {
      await this.send('Runtime.evaluate', { expression: BROWSER_ARM_CONFIRM_SCRIPT }, gate)
      description = await this.description(input)
    } else {
      const generation = this.generation
      const pointAction = input.action === 'click' || input.action === 'hover' || input.action === 'scroll'
      const target = await this.target(input, gate, pointAction)
      if (target.details.password && (input.action === 'type' || input.action === 'key')) throw new Error('Typing into password fields is refused; take over to type it')
      description = await this.description(input, target.details)
      let x = input.x ?? target.details.x, y = input.y ?? target.details.y
      const actionGate = () => { gate(); if (generation !== this.generation) throw new Error('The page changed before the action completed') }
      const dispatch = (method: string, params: any) => { actionGate(); return this.send(method, params, gate) }
      if (pointAction) {
        if (input.ref !== undefined) {
          const { result } = await dispatch('Runtime.callFunctionOn', {
            objectId: target.objectId, functionDeclaration: REF_POINT, returnByValue: true,
          })
          const point = result?.value
          if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y) || point.x < 0 || point.y < 0) {
            throw new Error('The browser target is covered or outside the page. Read the page again or choose a visible point.')
          }
          x = point.x; y = point.y
        } else if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
          throw new Error('The browser target has no usable point')
        }
        // Even a hit inside the referenced element can land in a descendant iframe.
        await this.target({ action: input.action, x, y }, actionGate)
      }
      if (input.action === 'click') {
        await dispatch('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
        await dispatch('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
      } else if (input.action === 'hover') {
        await dispatch('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
      } else if (input.action === 'scroll') {
        await dispatch('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: input.deltaX ?? 0, deltaY: input.deltaY ?? 0 })
      } else {
        await dispatch('Runtime.callFunctionOn', { objectId: target.objectId, functionDeclaration: 'function() { this.focus(); }' })
        // Focusing can run page code. Inspect the actual focused field before any typing.
        const focused = await this.target({ action: input.action }, actionGate)
        x = focused.details.x; y = focused.details.y
        if (focused.details.password && (input.action === 'type' || input.action === 'key')) throw new Error('Typing into password fields is refused; take over to type it')
        if (input.action === 'type') await dispatch('Input.insertText', { text: input.text })
        if (input.action === 'key') {
          const key = KEYS[input.key!]!
          await dispatch('Input.dispatchKeyEvent', { type: 'keyDown', ...key, ...(input.key === 'Enter' ? { text: '\r' } : input.key === 'Space' ? { text: ' ' } : {}) })
          await dispatch('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
        }
        if (input.action === 'select') await dispatch('Runtime.callFunctionOn', { objectId: target.objectId, functionDeclaration: `function(value) { if (this.tagName !== 'SELECT') throw new Error('Target is not a select'); if (![...this.options].some(o => o.value === value)) throw new Error('Select value is unavailable'); this.value = value; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }`, arguments: [{ value: input.value }] })
      }
      if (generation === this.generation) await this.markPoint(x, y, gate)
    }
    if (this.dialogs.length) description += `; ${this.dialogs.splice(0).join('; ')}`
    return { url: this.deps.url(), description: description.length > 8192 ? `${description.slice(0, 8170)} [truncated]` : description }
  }
}
