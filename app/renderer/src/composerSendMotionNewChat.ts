import { prefersReducedMotion } from './composerSendMotion.js'

export const NEW_CHAT_SEND_MS = 660
const BUBBLE_START_MS = 42
const BUBBLE_LAND_MS = 482
// A late real row can still fly on the original clock. Leave at least 237ms
// for it to travel, rather than restarting the choreography when IPC is slow.
const NEW_CHAT_ECHO_CUTOFF_MS = 245
const OUT = 'cubic-bezier(.38,0,.84,.5)'
const EASE = 'cubic-bezier(.2,.06,.16,1)'
const BANK = 'cubic-bezier(.38,.05,.35,1)'
const DROP = 'cubic-bezier(.38,.1,.16,1)'
const SVG = 'http://www.w3.org/2000/svg'
let trailSequence = 0

type Bounds = { left: number; top: number; width: number; height: number }
export type NewChatSendCapture = {
  pane: HTMLElement
  origin: Bounds
  overlay: HTMLElement
  hero: HTMLElement
  plane: HTMLElement | null
  planeRect: Bounds | null
  illustrationScale: number
  writer: HTMLElement
  writerRect: Bounds
  draft: HTMLElement
  draftRect: Bounds
  draftFontSize: number
  draftPaddingTop: number
  tools: HTMLElement | null
  toolsTop: number
  workspaces: HTMLElement | null
}
export type NewChatSendMotion = {
  cancel(): void
  awaitingBubble(): boolean
  land(bubble: HTMLElement | null): void
  enterActivity(activity: HTMLElement | null): void
}

function relativeTo(rect: Bounds, origin: Bounds): Bounds {
  return { left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height }
}

function position(node: HTMLElement, rect: Bounds): void {
  for (const key of ['left', 'top', 'width', 'height'] as const) node.style[key] = rect[key] + 'px'
}

// These are inert paint snapshots, not a second interactive composer or view.
function cloneVisual(element: HTMLElement): HTMLElement {
  const node = element.cloneNode(true) as HTMLElement
  for (const el of [node, ...node.querySelectorAll('[id], [contenteditable]')]) {
    el.removeAttribute('id')
    el.removeAttribute('contenteditable')
  }
  return node
}

function layer(overlay: HTMLElement, rect: Bounds, content?: HTMLElement): HTMLElement {
  const node = overlay.ownerDocument.createElement('div')
  node.className = 'new-chat-motion-layer'
  position(node, rect)
  if (content) node.append(content)
  overlay.append(node)
  return node
}

export function captureNewChatSend(
  pane: HTMLElement | null, writer: HTMLFormElement | null, field: HTMLElement | null,
): NewChatSendCapture | null {
  if (!pane || !writer || !field || typeof pane.animate !== 'function' || prefersReducedMotion()) return null
  const hero = pane.querySelector<HTMLElement>('.new-chat-hero')
  if (!hero) return null
  const origin = pane.getBoundingClientRect()
  const writerRect = relativeTo(writer.getBoundingClientRect(), origin)
  const draftRect = relativeTo(field.getBoundingClientRect(), origin)
  if (!origin.width || !origin.height || !writerRect.width || !draftRect.width) return null

  const doc = pane.ownerDocument
  const overlay = doc.createElement('div')
  overlay.className = 'new-chat-motion-overlay'
  overlay.inert = true
  overlay.setAttribute('aria-hidden', 'true')
  const snapshot = (node: HTMLElement | null): HTMLElement | null => node && layer(
    overlay, relativeTo(node.getBoundingClientRect(), origin), cloneVisual(node),
  )
  const plane = hero.querySelector<HTMLElement>('.new-chat-plane')
  const illustration = hero.querySelector<HTMLElement>('.new-chat-illustration')
  const illustrationRect = illustration && relativeTo(illustration.getBoundingClientRect(), origin)
  const illustrationScale = illustrationRect && illustration?.offsetWidth
    ? illustrationRect.width / illustration.offsetWidth : 1
  const [hoverX, hoverY] = (plane && getComputedStyle(plane).translate || '').split(' ').map(parseFloat)
  const planeRect = plane && illustrationRect ? {
    left: illustrationRect.left + (plane.offsetLeft + (hoverX || 0)) * illustrationScale,
    top: illustrationRect.top + (plane.offsetTop + (hoverY || 0)) * illustrationScale,
    width: plane.offsetWidth * illustrationScale,
    height: plane.offsetHeight * illustrationScale,
  } : null
  const tools = writer.querySelector<HTMLElement>('.new-chat-tools')
  const skin = doc.createElement('div')
  skin.className = 'new-chat-motion-skin'
  position(skin, writerRect)
  const surface = getComputedStyle(writer)
  skin.style.backgroundColor = surface.backgroundColor
  skin.style.border = surface.borderTop || '1px solid #ffffff26'
  skin.style.borderRadius = surface.borderRadius
  const heroCopy = cloneVisual(hero)
  layer(overlay, relativeTo(hero.getBoundingClientRect(), origin), heroCopy).classList.add('new-chat-motion-hero')
  overlay.append(skin)
  const workspaces = snapshot(pane.querySelector<HTMLElement>('.new-chat-workspaces'))
  const outgoingTools = snapshot(tools)
  if (tools && outgoingTools?.firstElementChild instanceof HTMLElement) {
    const style = getComputedStyle(tools)
    outgoingTools.firstElementChild.style.padding = style.padding
    outgoingTools.firstElementChild.style.gap = style.gap
    outgoingTools.firstElementChild.style.alignItems = style.alignItems
  }
  const draftCopy = cloneVisual(field)
  const textStyle = getComputedStyle(field)
  draftCopy.style.font = textStyle.font
  draftCopy.style.color = textStyle.color
  draftCopy.style.paddingBlock = textStyle.paddingBlock
  draftCopy.style.letterSpacing = textStyle.letterSpacing
  const draft = layer(overlay, draftRect, draftCopy)
  draft.classList.add('new-chat-motion-draft')
  return {
    pane, origin, overlay, hero: heroCopy,
    plane: plane && cloneVisual(plane),
    planeRect, illustrationScale,
    writer: skin, writerRect, draft, draftRect,
    draftFontSize: parseFloat(textStyle.fontSize) || 17,
    draftPaddingTop: parseFloat(textStyle.paddingTop) || 0,
    tools: outgoingTools,
    toolsTop: tools ? tools.getBoundingClientRect().top : origin.top + writerRect.top + writerRect.height,
    workspaces,
  }
}

type Animate = (node: Element | null, keys: Keyframe[], delay: number, duration: number, easing?: string) => Animation | undefined
const translate = (x: number, y: number) => `translate(${x}px, ${y}px)`

function launchPlane(capture: NewChatSendCapture, to: Bounds, animate: Animate): void {
  const { overlay, plane, planeRect, origin } = capture
  if (!plane || !planeRect?.width || !planeRect.height) return
  const x = planeRect.left + planeRect.width * .184
  const y = planeRect.top + planeRect.width * .244
  const endX = Math.max(0, to.left - 8)
  const endY = to.top + 9
  const bank = Math.max(28, Math.min(x - 108, endX - 140))
  const bankY = Math.min(66, y * .5)
  const path = `M${x} ${y} C${x - 62} ${y - 20} ${bank - 36} ${y - 34} ${bank} ${bankY} C${bank + 26} ${bankY - 51} ${endX - 87} ${endY - 20} ${endX} ${endY}`
  const doc = overlay.ownerDocument
  const svg = doc.createElementNS(SVG, 'svg')
  const mask = doc.createElementNS(SVG, 'mask')
  const reveal = doc.createElementNS(SVG, 'path')
  const line = doc.createElementNS(SVG, 'path')
  const id = 'new-chat-trail-' + ++trailSequence
  svg.classList.add('new-chat-motion-trail')
  svg.setAttribute('viewBox', `0 0 ${origin.width} ${origin.height}`)
  mask.id = id
  mask.setAttribute('maskUnits', 'userSpaceOnUse')
  mask.setAttribute('width', String(origin.width))
  mask.setAttribute('height', String(origin.height))
  reveal.setAttribute('d', path)
  reveal.setAttribute('pathLength', '1000')
  line.setAttribute('d', path)
  line.setAttribute('mask', `url(#${id})`)
  mask.append(reveal)
  svg.append(mask, line)
  overlay.append(svg)
  if (typeof line.getTotalLength !== 'function' || typeof line.getPointAtLength !== 'function') {
    svg.remove()
    return
  }
  const length = line.getTotalLength()
  if (!(length > 0)) { svg.remove(); return }
  const glide = layer(overlay, { left: 0, top: 0, width: 0, height: 0 })
  glide.classList.add('new-chat-motion-plane')
  plane.style.transformOrigin = `${planeRect.width * .184}px ${planeRect.width * .244}px`
  layer(glide, { ...planeRect, left: -planeRect.width * .184, top: -planeRect.width * .244 }, plane)
  capture.hero.querySelector<HTMLElement>('.new-chat-plane')?.style.setProperty('visibility', 'hidden')
  let previous = 0
  const frames = Array.from({ length: 65 }, (_, index) => {
    const u = index / 64
    const at = length * u
    const point = line.getPointAtLength(at)
    const before = line.getPointAtLength(Math.max(0, at - 1))
    const after = line.getPointAtLength(Math.min(length, at + 1))
    let angle = index === 0 ? 0 : Math.atan2(after.y - before.y, after.x - before.x) * 180 / Math.PI + 162
    while (angle - previous > 180) angle -= 360
    while (angle - previous < -180) angle += 360
    previous = angle
    const scale = (1 - .26 * u) * (1 - .89 * Math.max(0, (u - .79) / .21) ** 2)
    return {
      offset: u, opacity: Math.min(1, (1 - u) * 9),
      transform: translate(point.x, point.y) + ` rotate(${angle}deg) scale(${scale})`,
    }
  })
  animate(glide, frames, 0, 510, BANK)
  animate(reveal, [{ strokeDashoffset: '330' }, { strokeDashoffset: '-670' }], 0, 510, BANK)
  animate(svg, [{ opacity: .74 }, { opacity: .74, offset: .7 }, { opacity: 0 }], 0, 525, 'linear')
}

export function playNewChatSend(capture: NewChatSendCapture, target: {
  bubble: HTMLElement | null
  scroller: HTMLElement | null
  separator: HTMLElement | null
  input: HTMLElement | null
  tools: HTMLElement | null
  activity: HTMLElement | null
}): NewChatSendMotion | null {
  const { pane, overlay, origin, hero, writerRect, draftRect } = capture
  if (prefersReducedMotion() || !pane.isConnected || !target.separator) return null
  const view = pane.ownerDocument.defaultView
  if (!view) return null
  const separator = relativeTo(target.separator.getBoundingClientRect(), origin)
  if (!separator.width) return null
  const initialSize = pane.getBoundingClientRect()
  const startedAt = view.performance.now()
  const elapsed = () => view.performance.now() - startedAt
  const clips: Animation[] = []
  const inputs = new AbortController()
  let active = true
  let landed = false
  let oldActivity: HTMLElement | null = null
  let observer: ResizeObserver | undefined
  const cancel = () => {
    if (!active) return
    active = false
    observer?.disconnect()
    inputs.abort()
    for (const clip of clips) clip.cancel()
    overlay.remove()
  }
  const animate: Animate = (node, keys, delay, duration, easing = EASE) => {
    if (!node) return
    const clip = node.animate(keys, { duration, delay, easing, fill: 'both' })
    clips.push(clip)
    return clip
  }
  let draftFade: Animation | undefined
  const fadeDraft = (delay: number) => {
    draftFade?.cancel()
    draftFade = animate(capture.draft, [{ opacity: 1 }, { opacity: 0 }], delay, draftRect.height > 126 ? 95 : 32, 'linear')
  }
  const awaitBubble = () => active && !landed && elapsed() <= NEW_CHAT_ECHO_CUTOFF_MS
  function land(bubble: HTMLElement | null): void {
    if (!bubble || !awaitBubble()) return
    const to = relativeTo(bubble.getBoundingClientRect(), origin)
    if (!to.width || !to.height) return
    try {
      const style = getComputedStyle(bubble)
      const scale = capture.draftFontSize / (parseFloat(style.fontSize) || 15)
      const x = draftRect.left - to.left - scale * ((parseFloat(style.paddingLeft) || 16) + (parseFloat(style.borderLeftWidth) || 1))
      const y = draftRect.top + capture.draftPaddingTop - to.top - scale * ((parseFloat(style.paddingTop) || 10) + (parseFloat(style.borderTopWidth) || 1))
      const copy = layer(overlay, to, cloneVisual(bubble))
      copy.classList.add('new-chat-motion-bubble')
      const start = Math.max(0, BUBBLE_START_MS - elapsed())
      const end = Math.max(1, BUBBLE_LAND_MS - elapsed())
      fadeDraft(start)
      const flight = animate(copy.firstElementChild, [
        { transform: translate(x, y) + ` scale(${scale})`, backgroundColor: 'transparent', borderColor: 'transparent' },
        { transform: 'none', backgroundColor: style.backgroundColor, borderColor: style.borderTopColor },
      ], start, end - start)
      animate(copy, [{ opacity: 0 }, { opacity: 1 }], start, to.height > 126 ? 100 : 36, 'linear')
      const hidden = animate(bubble, [{ opacity: 0 }, { opacity: 0 }], 0, end)
      landed = true
      const settle = () => {
        hidden?.cancel()
        copy.remove()
      }
      void flight?.finished.then(settle, settle)
    } catch {
      cancel()
    }
  }
  function enterActivity(activity: HTMLElement | null): void {
    if (!active || !activity || activity === oldActivity || elapsed() >= 485) return
    oldActivity = activity
    try {
      animate(activity, [{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }], 485 - elapsed(), 175)
    } catch { cancel() }
  }
  try {
    pane.append(overlay)
    const bubbleBounds = target.bubble?.getBoundingClientRect()
    const transcriptBounds = target.scroller?.getBoundingClientRect()
    const to = bubbleBounds && bubbleBounds.width ? relativeTo(bubbleBounds, origin) : {
      left: Math.min(origin.width * .7, separator.left + separator.width * .75),
      top: Math.max(0, (transcriptBounds?.top ?? origin.top) - origin.top + 24), width: 0, height: 0,
    }
    launchPlane(capture, to, animate)
    animate(hero.querySelector('.new-chat-trail'), [{ opacity: .82 }, { opacity: 0 }], 0, 145)
    animate(hero.querySelector('.new-chat-cat'), [
      { transform: 'translateY(0)' }, { transform: 'translateY(-5px) rotate(-2deg)', offset: .22, opacity: 1 },
      { transform: 'translateY(157px) rotate(4deg)', opacity: 0 },
    ], 0, 250, 'cubic-bezier(.36,0,.58,1)')
    for (const label of ['.new-chat-brand', '.new-chat-place']) {
      animate(hero.querySelector(label), [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-10px)' }], 0, 96, OUT)
    }
    animate(capture.workspaces, [{ opacity: 1 }, { opacity: 0 }], 0, 90, OUT)
    const drop = separator.top - writerRect.top - writerRect.height / 2
    const drift = separator.left + separator.width / 2 - writerRect.left - writerRect.width / 2
    animate(capture.writer, [
      { transform: 'none', opacity: 1 },
      { transform: translate(drift * .6, drop * .6) + ' scale(1.17,.68)', opacity: .96, offset: .50 },
      { transform: translate(drift, drop) + ` scale(${separator.width / writerRect.width},.025)`, opacity: 0 },
    ], 28, 407, DROP)
    // Keep the illustration's lower edge behind the descending shell instead
    // of ducking into a fixed, visibly floating horizontal clip.
    const illustration = hero.querySelector('.new-chat-illustration')
    const clip = (distance: number) => `inset(0 0 ${-distance / capture.illustrationScale}px 0)`
    animate(illustration, [
      { clipPath: clip(0) },
      { clipPath: clip(drop * .6 + writerRect.height * .16), offset: .50 },
      { clipPath: clip(drop + writerRect.height * .4875) },
    ], 28, 407, DROP)
    const toolDrop = target.tools ? (target.tools.getBoundingClientRect().top - capture.toolsTop) * .41 : drop * .41
    animate(capture.tools, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: translate(0, toolDrop) }], 36, 152, OUT)
    // Keep the text on screen until its real bubble can take over, even if
    // the virtualized row mounts a few frames after the outgoing surface.
    fadeDraft(NEW_CHAT_ECHO_CUTOFF_MS)
    animate(target.tools, [{ opacity: 0, transform: 'translateY(-30px)' }, { opacity: 1, transform: 'none' }], 199, 240)
    animate(target.input, [{ opacity: 0, transform: 'translateY(-12px)' }, { opacity: 1, transform: 'none' }], 303, 184)
    animate(target.separator, [{ opacity: 0, transform: 'scaleX(.74)' }, { opacity: 1, transform: 'none' }], 245, 198)
    land(target.bubble)
    enterActivity(target.activity)
    if (!active) return null
    view.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', cancel, { signal: inputs.signal })
    pane.addEventListener('wheel', cancel, { passive: true, signal: inputs.signal })
    pane.addEventListener('pointerdown', cancel, { capture: true, signal: inputs.signal })
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => {
        const size = pane.getBoundingClientRect()
        if (size.width !== initialSize.width || size.height !== initialSize.height) cancel()
      })
      observer.observe(pane)
    }
    return { cancel, awaitingBubble: awaitBubble, land, enterActivity }
  } catch {
    cancel()
    return null
  }
}
