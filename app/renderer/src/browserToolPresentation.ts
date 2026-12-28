import type { FocusedCallPhase } from './focusedCallText.js'
import type { ToolResultImageProjection, ToolResultProjection } from './transcriptProjector.js'

export type SessionBrowserTool = 'BrowserNavigate' | 'BrowserRead' | 'BrowserAct' | 'BrowserScreenshot'

export function isSessionBrowserTool(name: string): name is SessionBrowserTool {
  return name === 'BrowserNavigate' || name === 'BrowserRead' || name === 'BrowserAct' || name === 'BrowserScreenshot'
}

type BrowserLocation = { host: string; path: string; title: string; origin: string | null }
export type BrowserToolView = {
  verb: string
  label?: string | null
  location?: BrowserLocation | null
  arrivedAt?: boolean
  text?: string
  meta?: string
  overflow?: boolean
  image?: ToolResultImageProjection
  error?: string | null
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function location(value: unknown, showHost: boolean): BrowserLocation | null {
  const raw = string(value)
  if (!raw) return null
  try {
    const url = new URL(raw)
    const suffix = url.search + url.hash
    if (url.protocol === 'cat-browser-local:' || url.protocol === 'file:') {
      let path = url.pathname
      try { path = decodeURIComponent(path) } catch { /* Keep the encoded path. */ }
      // The local origin's host is an internal directory key, not a display name.
      return { host: '', path: path + suffix, title: path + suffix, origin: url.protocol + url.host }
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return { host: showHost ? url.host : '', path: url.pathname + suffix, title: raw, origin: url.origin }
    }
  } catch { /* A navigation input can be a bare path or relative route. */ }
  return { host: '', path: raw, title: raw, origin: null }
}

function parseObject(text: string): Record<string, unknown> | null {
  try { return record(JSON.parse(text)) } catch { return null }
}

function browserError(content: string): string | null {
  const text = content.trim().replace(/^<tool_use_error>([\s\S]*)<\/tool_use_error>$/, '$1').trim()
  const error = parseObject(text)
  // Permission failures and engine errors also arrive as ordinary text.
  return error ? string(error.error) : /^[{\[]/.test(text) ? null : string(text)
}

const JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`
const rootName = new RegExp(`^(?:g\\d+r\\d+)? RootWebArea (${JSON_STRING})(?: |$)`, 'm')
const targetName = new RegExp(`^[^"\\n]*? (${JSON_STRING}) on (.+)$`)

function quotedName(value: string | undefined): string | null {
  // The host uses JSON string encoding for labels, not for presentation quotes.
  if (value === undefined) return null
  try {
    const label = string(JSON.parse(value))
    return label ? `“${label}”` : null
  } catch { return null }
}

function actionTarget(input: Record<string, unknown>, description: unknown, url: unknown) {
  const action = input.action
  const prefix = action === 'type' ? `type ${JSON.stringify(input.text)} into `
    : action === 'key' ? `press ${input.key} on `
    : action === 'select' ? `select ${JSON.stringify(input.value)} in `
    : action === 'click' || action === 'hover' || action === 'scroll' ? `${action} ` : null
  if (typeof description !== 'string' || !prefix || !description.startsWith(prefix)) return {}
  const target = targetName.exec(description.slice(prefix.length))
  if (!target) return {}
  const before = location(target[2]?.split(/; (?:alert|confirm|prompt): /, 1)[0], false)
  const after = location(url, false)
  // describe() can report a canonical path for a local page while act() returns
  // the internal URL. That difference alone is not a navigation.
  const arrivedAt = !!before?.origin && !!after?.origin && (before.origin !== after.origin || before.path !== after.path)
  return { label: quotedName(target[1]), arrivedAt,
    location: arrivedAt ? location(url, before.origin !== after.origin) : null }
}

function words(tool: SessionBrowserTool, action: unknown): { noun: string; present: string; past: string } {
  switch (tool) {
    case 'BrowserNavigate':
      switch (action) {
        case 'back': return { noun: 'Back navigation', present: 'Going back', past: 'Went back' }
        case 'forward': return { noun: 'Forward navigation', present: 'Going forward', past: 'Went forward' }
        case 'reload': return { noun: 'Reload', present: 'Reloading', past: 'Reloaded' }
        default: return { noun: 'Navigation', present: 'Opening', past: 'Opened' }
      }
    case 'BrowserRead': return { noun: 'Page read', present: 'Reading page', past: 'Read' }
    case 'BrowserScreenshot': return { noun: 'Screenshot', present: 'Capturing screenshot', past: 'Captured screenshot' }
    case 'BrowserAct':
      switch (action) {
        case 'click': return { noun: 'Click', present: 'Clicking', past: 'Clicked' }
        case 'hover': return { noun: 'Hover', present: 'Hovering', past: 'Hovered' }
        case 'type': return { noun: 'Typing', present: 'Typing', past: 'Typed' }
        case 'key': return { noun: 'Key press', present: 'Pressing', past: 'Pressed' }
        case 'scroll': return { noun: 'Scroll', present: 'Scrolling', past: 'Scrolled' }
        case 'select': return { noun: 'Selection', present: 'Selecting', past: 'Selected' }
        case 'acceptConfirm': return { noun: 'Confirmation', present: 'Arming confirmation', past: 'Armed next confirmation' }
        default: return { noun: 'Browser action', present: 'Running browser action', past: 'Ran browser action' }
      }
  }
}

function isDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function browserToolView(tool: SessionBrowserTool, input: Record<string, unknown>, phase: FocusedCallPhase,
  result: ToolResultProjection | null, reviewReason?: string): BrowserToolView {
  const { noun, present, past } = words(tool, input.action)
  const reviewed = reviewReason ? browserError(reviewReason) : null
  const requested = tool === 'BrowserNavigate' && input.action === 'navigate' ? location(input.target, true) : null
  const key = tool === 'BrowserAct' && input.action === 'key' ? string(input.key) : null
  switch (phase) {
    case 'preparing': return { verb: `Preparing ${noun.toLowerCase()}`, location: requested, label: key }
    case 'running': return { verb: requested || key || present !== 'Opening' ? present : 'Opening page', location: requested, label: key }
    case 'queued': case 'approval': case 'reviewing':
      return { verb: noun, meta: phase === 'queued' ? 'Queued' : phase === 'reviewing' ? 'Reviewing' : 'Waiting for approval',
        location: requested, label: key, error: reviewed }
    case 'stopped': return { verb: `${noun} stopped`, location: requested, label: key }
    case 'unknown': return { verb: noun, meta: 'Outcome unknown', location: requested, label: key }
    case 'failed': case 'blocked': {
      const reason = browserError(result?.content ?? '')
      const error = phase === 'blocked' ? reviewed ?? reason : reason ?? reviewed
      const outcome = phase === 'blocked' ? 'blocked' : error?.replace(/\.$/, '') === 'The page changed before the action completed' ? 'interrupted' : 'failed'
      return { verb: `${noun} ${outcome}`, error, location: requested, label: key }
    }
  }
  if (tool === 'BrowserScreenshot') {
    const image = result?.images?.[0]
    if (!image) return { verb: 'Screenshot unavailable' }
    const size = /^Screenshot: ([1-9]\d*) x ([1-9]\d*) pixels\./.exec(result?.content ?? '')
    return { verb: past, image, meta: size ? `${size[1]} × ${size[2]} px` : undefined }
  }
  const value = parseObject(result?.content ?? '')
  if (tool === 'BrowserNavigate') {
    const landed = location(value?.url, true)
    return { verb: input.action === 'navigate' && !landed ? 'Opened page' : past, location: landed }
  }
  if (tool === 'BrowserRead') {
    const title = typeof value?.snapshot === 'string' ? quotedName(rootName.exec(value.snapshot)?.[1]) : null
    const path = location(value?.url, !title)
    const viewport = record(value?.viewport)
    const meta = isDimension(viewport?.width) && isDimension(viewport?.height) ? `${viewport.width} × ${viewport.height} CSS px` : undefined
    return { verb: title || path ? past : 'Read page', label: title, location: path,
      text: typeof value?.text === 'string' && value.text.trim() ? value.text : undefined,
      meta, overflow: !!meta && viewport?.horizontalOverflow === true }
  }
  const target = actionTarget(input, value?.description, value?.url)
  return { verb: past, ...target, label: key && target.label ? `${key} on ${target.label}` : key ?? target.label }
}
