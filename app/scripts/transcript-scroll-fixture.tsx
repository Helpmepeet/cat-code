import { createElement } from 'react'
import { PROTOCOL_VERSION } from '../shared/protocol.js'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { focusedStepId } from '../renderer/src/focusedTranscriptLayout.js'
import { TranscriptRowsView } from '../renderer/src/TranscriptView.js'
import { SessionPane } from '../renderer/src/SessionPane.js'
import { idleSessionPaneProps } from '../renderer/src/sessionPaneTestProps.js'
import { TranscriptModeContext } from '../renderer/src/transcriptMode.js'
import { observePaneBottomLock } from '../renderer/src/markdownScrollCoordinator.js'
import { ToolsExpandedContext } from '../renderer/src/toolsExpanded.js'
import { captureTranscriptScrollAnchor, restoreTranscriptScroll } from '../renderer/src/transcriptScrollMemory.js'
import { createTranscriptState, projectServerFrame, type NestedTranscriptRow } from '../renderer/src/transcriptProjector.js'
import type { SyntheticWheelRequest } from './transcriptScrollWheelInput.js'
import './transcript-scroll-fixture.css'

const root = createRoot(document.getElementById('fixture')!)
const writes: Array<{ owner: string; value: unknown; stack: string | undefined }> = []
const samples: Array<{ scenario: string; scrollTop: number; scrollHeight: number; mounted: number; anchorTop: number | null; anchorError: number | null; observers: number; observedTargets: number }> = []
let useNativeAnchoring = false
let inputMode: 'script' | 'wheel' = 'script'
let inputSequence = 0
let pendingWheel: { request: SyntheticWheelRequest; taken: boolean; resolve: () => void } | null = null
const wheelEvents: Array<{ deltaY: number; isTrusted: boolean; time: number }> = []
let scenario = 'initialization'
const geometryDiagnostics: unknown[] = []
document.addEventListener('wheel', event => {
  wheelEvents.push({ deltaY: event.deltaY, isTrusted: event.isTrusted, time: performance.now() })
}, { passive: true })
const observed = new Map<ResizeObserver, Set<Element>>()
const NativeResizeObserver = window.ResizeObserver
window.ResizeObserver = class extends NativeResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    super(callback)
    observed.set(this, new Set())
  }
  override observe(target: Element, options?: ResizeObserverOptions) {
    super.observe(target, options)
    observed.get(this)!.add(target)
  }
  override unobserve(target: Element) {
    super.unobserve(target)
    observed.get(this)?.delete(target)
  }
  override disconnect() {
    super.disconnect()
    observed.delete(this)
  }
}
// Capture every JS write owner, not only the coordinator. Frame samples and
// visible-character checks also detect motion that has no JS setter call.
const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
Object.defineProperty(Element.prototype, 'scrollTop', {
  ...descriptor,
  set(value: number) { writes.push({ owner: 'scrollTop', value, stack: new Error().stack }); descriptor.set!.call(this, value) },
})
for (const method of ['scrollTo', 'scrollBy', 'scrollIntoView'] as const) {
  const original = Element.prototype[method] as (...args: unknown[]) => void
  Object.defineProperty(Element.prototype, method, {
    configurable: true,
    value: function (this: Element, ...args: unknown[]) {
      writes.push({ owner: method, value: args, stack: new Error().stack })
      original.apply(this, args)
    },
  })
}

function userRow(index: number): Extract<NestedTranscriptRow, { kind: 'user-text' }> {
  return { id: `history:${index}`, sessionId: 'synthetic', messageId: `m:${index}`, frameId: `f:${index}`,
    blockIndex: 0, parentToolUseId: null, children: [], kind: 'user-text', content: `Synthetic message ${index}`,
    role: 'user', isReplay: false }
}
function proseRow(content: string): Extract<NestedTranscriptRow, { kind: 'assistant-text' }> {
  const { kind: _kind, role: _role, isReplay: _replay, ...source } = userRow(0)
  return { ...source, id: 'prose', kind: 'assistant-text', content, role: 'assistant' }
}
function render(rows: NestedTranscriptRow[], variant = ''): HTMLElement {
  flushSync(() => root.render(createElement('div', { className: `scroll-fixture-pane ${variant} ${useNativeAnchoring ? 'scroll-fixture-native' : ''}` },
    createElement(ToolsExpandedContext.Provider, { value: { expanded: true, setExpanded: () => {} } },
      createElement(TranscriptRowsView, { rows, initialScrollRowKey: rows.length > 1 ? 'history:110' : rows[0]?.id })))))
  return document.querySelector<HTMLElement>('.scroll-fixture-pane')!
}
function recordGeometry(pane: HTMLElement, reason: string, tracked?: TrackedCharacter): void {
  const bounds = (element: Element) => {
    const box = element.getBoundingClientRect()
    return { top: box.top, bottom: box.bottom, height: box.height, width: box.width }
  }
  let actualTop: number | null = null
  if (tracked) {
    try { actualTop = readTracked(pane, tracked) } catch { /* Retain the missing-content diagnostic. */ }
  }
  geometryDiagnostics.push({
    scenario, reason, scrollTop: pane.scrollTop, clientHeight: pane.clientHeight,
    scrollHeight: pane.scrollHeight, bounds: bounds(pane),
    overflowAnchor: getComputedStyle(pane).getPropertyValue('overflow-anchor'),
    paneScrollOwner: pane.hasAttribute('data-pane-scroll-owner'),
    tracked: tracked ? { textStart: tracked.text.slice(0, 80), offset: tracked.offset, expectedTop: tracked.top, actualTop } : null,
    buttons: [...pane.querySelectorAll('button[aria-expanded]')].slice(0, 12).map(button => ({
      expanded: button.getAttribute('aria-expanded'), text: button.textContent?.slice(0, 80), bounds: bounds(button),
    })),
    owners: [...pane.querySelectorAll('[data-pane-height-owner]')].slice(0, 8).map(owner => ({
      bounds: bounds(owner), gap: getComputedStyle(owner).rowGap, children: owner.childElementCount,
      entries: [...owner.children].slice(0, 8).map(child => ({
        key: child.getAttribute('data-transcript-entry') ?? child.getAttribute('data-transcript-child'),
        spacerHeight: (child as HTMLElement).style.height, text: child.textContent?.slice(0, 60), bounds: bounds(child),
      })),
    })),
    text: pane.textContent?.slice(0, 300),
  })
  if (geometryDiagnostics.length > 40) geometryDiagnostics.shift()
}
async function settle(pane: HTMLElement, count = 12, tracked?: TrackedCharacter, expectedTop = tracked?.top,
  motion?: { start: number; delta: 2 | -2 }) {
  let previousScrollTop = motion?.start
  for (let frame = 0; frame < count; frame++) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    // Read after all frame callbacks, not between the fixture's callback and
    // the coordinator's callback in the same pre-paint batch.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const expectedOwnership = useNativeAnchoring ? 'auto' : 'none'
    if (!pane.hasAttribute('data-pane-scroll-owner') ||
      getComputedStyle(pane).getPropertyValue('overflow-anchor') !== expectedOwnership) {
      recordGeometry(pane, 'scroll correction ownership changed')
      throw new Error(`Unexpected scroll correction ownership: ${scenario}`)
    }
    if (motion && tracked) {
      const progress = (pane.scrollTop - motion.start) * Math.sign(motion.delta)
      const reversal = (pane.scrollTop - previousScrollTop!) * Math.sign(motion.delta)
      if (progress < -1 || progress > Math.abs(motion.delta) + 1 || reversal < -1) {
        throw new Error(`Wheel step moved outside its intended range: start ${motion.start}, delta ${motion.delta}, actual ${pane.scrollTop}`)
      }
      previousScrollTop = pane.scrollTop
      expectedTop = tracked.top - (pane.scrollTop - motion.start)
    }
    let anchorTop: number | null = null
    if (tracked) {
      try {
        anchorTop = readTracked(pane, tracked)
      } catch (error) {
        recordGeometry(pane, 'tracked content missing from frame', tracked)
        throw error
      }
    }
    samples.push({ scenario, scrollTop: pane.scrollTop, scrollHeight: pane.scrollHeight,
      mounted: pane.querySelectorAll('[data-transcript-entry]').length, anchorTop,
      anchorError: anchorTop === null || expectedTop === undefined ? null : anchorTop - expectedTop,
      observers: observed.size, observedTargets: [...observed.values()].reduce((sum, targets) => sum + targets.size, 0) })
  }
}
async function movePane(pane: HTMLElement, delta: 2 | -2): Promise<void> {
  if (inputMode === 'script') {
    pane.scrollTop += delta
    return
  }
  if (pendingWheel) throw new Error('A wheel request is already pending')
  const rect = pane.getBoundingClientRect()
  // Dispatch acknowledgement can precede Chromium applying the wheel. Wait for
  // the pane's scroll event before sampling the completed input step.
  let onScroll!: () => void
  const scrolled = new Promise<void>(resolve => {
    onScroll = () => resolve()
    pane.addEventListener('scroll', onScroll, { once: true })
  })
  await new Promise<void>(resolve => {
    pendingWheel = {
      request: {
        id: ++inputSequence, deltaY: delta,
        x: Math.min(rect.left + 100, window.innerWidth - 16),
        y: Math.min(rect.top + pane.clientHeight / 2, window.innerHeight - 16),
      },
      taken: false, resolve,
    }
  })
  try { await scrolled }
  finally { pane.removeEventListener('scroll', onScroll) }
}
function takeWheelRequest(): SyntheticWheelRequest | null {
  if (!pendingWheel || pendingWheel.taken) return null
  pendingWheel.taken = true
  return pendingWheel.request
}
function acknowledgeWheelRequest(id: number): void {
  if (!pendingWheel || pendingWheel.request.id !== id) throw new Error(`Unexpected wheel acknowledgement: ${id}`)
  const { resolve } = pendingWheel
  pendingWheel = null
  resolve()
}
async function scrollStep(pane: HTMLElement, delta: 2 | -2, count: number) {
  const tracked = track(pane)
  const start = pane.scrollTop
  const writeCount = writes.length
  const wheelCount = wheelEvents.length
  await movePane(pane, delta)
  await settle(pane, count, tracked, tracked.top - delta, inputMode === 'wheel' ? { start, delta } : undefined)
  assertClose(pane.scrollTop - start, delta, 'intentional scroll distance')
  assertClose(readTracked(pane, tracked), tracked.top - delta, 'visible character during intentional scrolling')
  if (inputMode === 'wheel') {
    if (!wheelEvents.slice(wheelCount).some(event => event.isTrusted && event.deltaY === delta)) {
      throw new Error('Chromium did not deliver the requested trusted wheel input')
    }
    if (writes.length !== writeCount) throw new Error('An automatic JS scroll write interrupted the wheel step')
  }
  return { tracked, anchorError: readTracked(pane, tracked) - (tracked.top - delta), writes: writes.length - writeCount }
}
type TrackedCharacter = { text: string; offset: number; top: number }
function track(pane: HTMLElement): TrackedCharacter {
  const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  const paneTop = pane.getBoundingClientRect().top
  let node: Node | null
  while ((node = walker.nextNode())) {
    const text = node as Text
    if (!/Synthetic message|Paragraph/.test(text.data)) continue
    range.selectNodeContents(text)
    const box = range.getBoundingClientRect()
    if (box.bottom <= paneTop || box.top >= paneTop + pane.clientHeight) continue
    let offset = 0
    // Intentionally independent of the production anchor's binary search.
    while (offset < text.length - 1) {
      range.setStart(text, offset); range.setEnd(text, offset + 1)
      if (range.getBoundingClientRect().bottom > paneTop) break
      offset++
    }
    range.setStart(text, offset); range.setEnd(text, offset + 1)
    return { text: text.data, offset, top: range.getBoundingClientRect().top - paneTop }
  }
  recordGeometry(pane, 'no visible synthetic character')
  throw new Error(`No synthetic visible character is mounted: ${scenario}`)
}
function readTracked(pane: HTMLElement, tracked: TrackedCharacter): number {
  const walker = document.createTreeWalker(pane, NodeFilter.SHOW_TEXT)
  let node: Node | null
  while ((node = walker.nextNode())) {
    if ((node as Text).data !== tracked.text) continue
    const range = document.createRange()
    range.setStart(node, tracked.offset); range.setEnd(node, tracked.offset + 1)
    return range.getBoundingClientRect().top - pane.getBoundingClientRect().top
  }
  throw new Error('The tracked content disappeared from the mounted window')
}
function assertClose(actual: number, expected: number, label: string) {
  if (Math.abs(actual - expected) > 1) throw new Error(`${label}: expected ${expected}, got ${actual}`)
}

async function focusedAnswerBoundary() {
  scenario = 'Focused answer above a virtualized structured query'
  flushSync(() => root.render(null))
  let state = projectServerFrame(createTranscriptState(), {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1', engineSessionId: 'synthetic-engine',
    payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] },
  } as never)
  const message = (message: unknown) => {
    state = projectServerFrame(state, {
      kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1', event: { type: 'message', message },
    } as never)
  }
  for (const turn of [1, 2]) {
    message({ type: 'user', uuid: `user-${turn}`, session_id: 'synthetic-engine', parent_tool_use_id: null,
      message: { role: 'user', content: turn === 1 ? 'Compare the applications.' : 'Review this research\n\n' +
        Array.from({ length: 40 }, (_, index) => `## Research application ${index}\n\n` +
          '- HTML rendering across applications and sandbox boundaries.\n- Security permissions for scripts.\n- Where the preview runs.\n\n' +
          '| Case | Result |\n|---|---|\n| Inline content | Supported |\n| Embedded content | Blocked |').join('\n\n') } })
    const assistant = (id: string, content: unknown[], stopReason: string | null) => message({
      type: 'assistant', uuid: id, session_id: 'synthetic-engine', parent_tool_use_id: null,
      message: { id, role: 'assistant', type: 'message', model: 'synthetic', stop_reason: stopReason,
        content, usage: { input_tokens: 10, output_tokens: 10 } },
    })
    assistant(`work-${turn}`, [
      { type: 'thinking', thinking: 'Let me examine the source.'.repeat(100), reasoningKind: 'summary' },
      { type: 'tool_use', id: `read-${turn}`, name: 'Read', input: { file_path: '/synthetic/file.ts' } },
    ], null)
    message({ type: 'user', uuid: `tool-${turn}`, session_id: 'synthetic-engine', parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `read-${turn}`, content: 'Synthetic source' }] } })
    assistant(`answer-${turn}`, [{ type: 'text', text: Array.from({ length: turn === 1 ? 30 : 28 }, (_, index) =>
      `Paragraph ${turn}-${index}: This is a research answer with several paragraphs explaining how applications render HTML securely. `.repeat(2)).join('\n\n') }], 'end_turn')
    message({ type: 'result', uuid: `result-${turn}`, session_id: 'synthetic-engine', subtype: 'success',
      is_error: false, errors: [], duration_ms: 1000, result: 'Complete' })
  }
  flushSync(() => root.render(createElement('div', { className: 'scroll-fixture-session' },
    createElement(TranscriptModeContext.Provider, { value: { mode: 'focused', setMode() {} } },
      createElement(SessionPane, { ...idleSessionPaneProps(), transcript: state })))))
  const pane = document.querySelector<HTMLElement>('.focused-transcript-space')!.parentElement!
  await settle(pane)
  // Visit the answer so the outer list retains the query's measured height,
  // then leave it just outside the leading overscan before scrolling back.
  for (let attempt = 0; attempt < 5; attempt++) {
    pane.scrollTop = pane.scrollHeight
    await settle(pane)
  }
  const query = () => pane.querySelector('[data-row-key="session-1:user-2:0:user-text"]')
  const answer = pane.querySelector('[data-row-key="session-1:answer-2:0:text"]')
  if (!answer) throw new Error('Focused answer did not mount')
  pane.scrollTop += answer.getBoundingClientRect().top - pane.getBoundingClientRect().top + 365
  await settle(pane)
  if (query()) throw new Error('Structured query must start outside the mounted window')
  const start = writes.length
  for (let step = 0; step < 50; step++) {
    const tracked = track(pane)
    const wheelCount = wheelEvents.length
    await movePane(pane, -2)
    await settle(pane, 12, tracked, tracked.top + 2)
    assertClose(readTracked(pane, tracked), tracked.top + 2, scenario)
    if (inputMode === 'wheel' && !wheelEvents.slice(wheelCount).some(event => event.isTrusted && event.deltaY === -2)) {
      throw new Error('Focused boundary did not receive trusted upward wheel input')
    }
  }
  if (!query()) throw new Error('Upward scrolling did not remount the structured query')
  return { scenario, anchorError: 0, writes: writes.length - start }
}

// A Markdown block is estimated from the larger of its source lines and its
// characters at 120 per line, so an answer of headings and wrapped list items
// is estimated far shorter than it renders. A
// body remounted above the viewport must not window on those estimates: doing
// so unmounts its visible units, shrinks the document above the reader, and
// makes the pane write scrollTop by the estimate's error and back again.
async function focusedListAnswerRemount() {
  scenario = 'Focused list-heavy answer remounted above the viewport'
  flushSync(() => root.render(null))
  let state = projectServerFrame(createTranscriptState(), {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1', engineSessionId: 'synthetic-engine',
    payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] },
  } as never)
  const message = (message: unknown) => {
    state = projectServerFrame(state, {
      kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1', event: { type: 'message', message },
    } as never)
  }
  const answer = (turn: number) => Array.from({ length: 8 }, (_, section) =>
    `## Option ${turn}-${section}\n\n` +
    Array.from({ length: 6 }, (_, item) => `- **Paragraph point ${turn}-${section}-${item}.** ` +
      'This option keeps the current service, moves the account checks next to the data they protect, and leaves billing where it is today.').join('\n') +
    `\n\nParagraph ${turn}-${section}: one closing sentence for this option.`).join('\n\n')
  for (const turn of [1, 2, 3]) {
    message({ type: 'user', uuid: `user-${turn}`, session_id: 'synthetic-engine', parent_tool_use_id: null,
      message: { role: 'user', content: `Synthetic message ${turn}: which option should we choose?` } })
    message({ type: 'assistant', uuid: `answer-${turn}`, session_id: 'synthetic-engine', parent_tool_use_id: null,
      message: { id: `answer-${turn}`, role: 'assistant', type: 'message', model: 'synthetic', stop_reason: 'end_turn',
        content: [{ type: 'text', text: answer(turn) }], usage: { input_tokens: 10, output_tokens: 10 } } })
    message({ type: 'result', uuid: `result-${turn}`, session_id: 'synthetic-engine', subtype: 'success',
      is_error: false, errors: [], duration_ms: 1000, result: 'Complete' })
  }
  flushSync(() => root.render(createElement('div', { className: 'scroll-fixture-session' },
    createElement(TranscriptModeContext.Provider, { value: { mode: 'focused', setMode() {} } },
      createElement(SessionPane, { ...idleSessionPaneProps(), transcript: state })))))
  const pane = document.querySelector<HTMLElement>('.focused-transcript-space')!.parentElement!
  await settle(pane)
  for (let attempt = 0; attempt < 5; attempt++) {
    pane.scrollTop = pane.scrollHeight
    await settle(pane)
  }
  const answerRow = () => pane.querySelector('[data-row-key="session-1:answer-2:0:text"]')
  // Visit the answer so the outer list retains its measured height, then leave
  // its bottom just beyond the outer list's leading overscan.
  for (let attempt = 0; attempt < 20 && !answerRow(); attempt++) {
    pane.scrollTop -= 600
    await settle(pane)
  }
  const visited = answerRow()
  if (!visited) throw new Error('The list-heavy answer did not mount')
  const bottom = visited.getBoundingClientRect().bottom - pane.getBoundingClientRect().top + pane.scrollTop
  pane.scrollTop = bottom + 440
  await settle(pane)
  if (answerRow()) throw new Error('The list-heavy answer must start outside the mounted window')
  let automaticWrites = 0
  let step = 0
  for (; step < 120 && !(answerRow() && step >= 40); step++) {
    const tracked = track(pane)
    const start = pane.scrollTop
    await movePane(pane, -2)
    const settled = writes.length
    await settle(pane, 12, tracked, tracked.top + 2, inputMode === 'wheel' ? { start, delta: -2 } : undefined)
    automaticWrites += writes.length - settled
    assertClose(readTracked(pane, tracked), tracked.top + 2, scenario)
  }
  if (!answerRow()) throw new Error('Upward scrolling did not remount the list-heavy answer')
  if (automaticWrites !== 0) throw new Error(`${scenario}: ${automaticWrites} automatic scroll writes`)
  return { scenario, anchorError: 0, writes: automaticWrites }
}

async function focusedSegmentTransitions() {
  scenario = 'Focused segment threshold, reopen, completion and nested reveal'
  const writeStart = writes.length
  flushSync(() => root.render(null))
  const operator = userRow(9_000)
  const updates: NestedTranscriptRow[] = Array.from({ length: 1_200 }, (_, index) => ({
    ...proseRow(`Paragraph window-${index}: ` +
      'The synthetic transcript retains the reading position while later work arrives. '.repeat(4)),
    id: `window-update:${index}`, frameId: `window-frame:${index}`, messageId: `window-message:${index}`,
    phase: 'commentary',
  }))
  const agent: NestedTranscriptRow = {
    ...userRow(9_001), id: 'window-agent', kind: 'tool-use', toolUseId: 'window-agent-call',
    toolName: 'Agent', toolFamily: 'agent', input: { description: 'Inspect synthetic history' },
    status: 'success', result: null, agentCompletion: null,
  }
  const draw = (count: number, live: boolean, reveal = false) => {
    const rows = [operator, ...updates.slice(0, count)]
    if (reveal) rows.splice(11, 0, agent)
    flushSync(() => root.render(createElement('div', { className: 'scroll-fixture-pane' },
      createElement(TranscriptModeContext.Provider, { value: { mode: 'focused', setMode() {} } },
        createElement(TranscriptRowsView, { rows, turnLive: live,
          revealAgent: reveal ? { toolUseId: 'window-agent-call', sequence: 1 } : null })))))
    return document.querySelector<HTMLElement>('.scroll-fixture-pane')!
  }
  const assertBounded = (pane: HTMLElement) => {
    const mounted = pane.querySelectorAll('.focused-segment').length
    if (mounted === 0 || mounted > 80) throw new Error(`${scenario}: mounted ${mounted} segments`)
  }
  const pane = draw(80, true)
  await settle(pane)
  pane.scrollTop = 600
  await settle(pane)
  const reading = track(pane)
  draw(81, true)
  await settle(pane, 12, reading)
  assertClose(readTracked(pane, reading), reading.top, 'crossing the segment threshold')
  draw(1_200, true)
  await settle(pane, 12, reading)
  assertBounded(pane)
  const releaseBottom = observePaneBottomLock(pane, () => true)
  pane.scrollTop = pane.scrollHeight
  // Newly mounted live segments can still be in their height entrance while
  // the motion latch expires. Verify the settled end, not its intermediate box.
  await settle(pane, 36)
  releaseBottom()
  if (!pane.querySelector('[data-focused-update][data-latest]')) {
    recordGeometry(pane, 'live tail missing after bottom follow')
    throw new Error(`Live tail is not mounted: ${JSON.stringify({
      scrollTop: pane.scrollTop, scrollHeight: pane.scrollHeight, clientHeight: pane.clientHeight,
      entries: [...pane.querySelectorAll('[data-transcript-entry]')].map(element => element.getAttribute('data-transcript-entry')),
      segments: [...pane.querySelectorAll('.focused-segment')].map(element => element.getAttribute('data-transcript-child')),
    })}`)
  }
  const tail = track(pane)
  draw(1_200, false)
  await settle(pane, 24, tail)
  assertClose(readTracked(pane, tail), tail.top, 'completion retains the reading position')
  const head = pane.querySelector<HTMLButtonElement>('.focused-fold-head')!
  head.click()
  await settle(pane, 36)
  head.click()
  await settle(pane, 24)
  assertBounded(pane)
  draw(1_200, false, true)
  await settle(pane, 24)
  const revealed = pane.querySelector<HTMLElement>(`[data-transcript-child="${focusedStepId('window-agent-call')}"]`)
  if (!revealed || revealed.querySelector('.focused-step-head')?.getAttribute('aria-expanded') !== 'true') {
    throw new Error('Nested reveal did not mount and open the distant agent segment')
  }
  const box = revealed.getBoundingClientRect()
  const viewport = pane.getBoundingClientRect()
  if (box.bottom <= viewport.top || box.top >= viewport.top + pane.clientHeight) {
    throw new Error('Nested reveal left the agent segment outside the viewport')
  }
  assertBounded(pane)
  return { scenario, anchorError: 0, writes: writes.length - writeStart,
    mountedSegments: pane.querySelectorAll('.focused-segment').length }
}

async function run(options: { nativeAnchoring?: boolean; inputMode?: 'script' | 'wheel' } = {}) {
  const { nativeAnchoring = false } = options
  if (pendingWheel) throw new Error('The previous wheel run is still active')
  useNativeAnchoring = nativeAnchoring
  inputMode = options.inputMode ?? 'script'
  inputSequence = 0
  wheelEvents.length = 0
  writes.length = 0
  samples.length = 0
  geometryDiagnostics.length = 0
  await document.fonts.ready
  const results: Array<{ scenario: string; anchorError: number; writes: number }> = []
  const rowCases = ['', 'scroll-fixture-short', 'scroll-fixture-tall']
  for (const variant of rowCases) {
    scenario = `outer rows: ${variant || 'equal'}`
    flushSync(() => root.render(null))
    const rows = Array.from({ length: 800 }, (_, index) => userRow(index))
    const pane = render(rows, `scroll-fixture-fixed ${variant}`)
    pane.scrollTop = 9_050
    await settle(pane)
    const { tracked, anchorError: error, writes: stepWrites } = await scrollStep(pane, 2, 12)
    assertClose(error, 0, `lower edge ${variant || 'equal'}`)
    results.push({ scenario: `lower edge ${variant || 'equal'}`, anchorError: error, writes: stepWrites })
    for (let step = 0; step < 8; step++) {
      const movement = step % 2 === 0 ? -2 : 2
      await scrollStep(pane, movement, 12)
    }
    // Exercise measurement-cache turnover and a genuine node remount.
    for (let offset = 12_000; offset <= 64_000; offset += 4_000) {
      pane.scrollTop = offset
      await settle(pane)
    }
    pane.scrollTop = 9_052; await settle(pane)
    assertClose(readTracked(pane, tracked), tracked.top - 2, 'remount/cache turnover')
    if (pane.querySelectorAll('[data-transcript-entry]').length > 80) throw new Error('Mounted-row ceiling exceeded')
    const saved = captureTranscriptScrollAnchor(pane, { atBottom: false })
    flushSync(() => root.render(null))
    const rebound = render(rows, `scroll-fixture-fixed ${variant}`)
    restoreTranscriptScroll(rebound, { anchor: saved })
    await settle(rebound, 12, tracked, tracked.top - 2)
    assertClose(readTracked(rebound, tracked), tracked.top - 2, 'saved-position restoration')
  }
  flushSync(() => root.render(null))
  const agent: NestedTranscriptRow = {
    id: 'synthetic-agent', sessionId: 'synthetic', messageId: 'agent-message', frameId: 'agent-frame',
    blockIndex: 0, parentToolUseId: null, kind: 'tool-use', toolUseId: 'agent-tool',
    toolName: 'Agent', toolFamily: 'agent', agentCompletion: null,
    input: { subagent_type: 'Explore', description: 'Synthetic nested history' },
    status: 'success', result: { content: 'Complete', isError: false, diff: null },
    children: Array.from({ length: 200 }, (_, index) => userRow(index)),
  }
  const nestedPane = render([agent])
  scenario = 'nested agent'
  recordGeometry(nestedPane, 'rendered nested agent')
  const disclosure = nestedPane.querySelector<HTMLButtonElement>(
    '[data-transcript-entry="synthetic-agent"] button[aria-expanded]',
  )
  if (!disclosure || disclosure.getAttribute('aria-expanded') !== 'false') {
    throw new Error('Synthetic foreground agent did not start with its production collapsed default')
  }
  // AgentToolCard deliberately ignores ToolsExpandedContext (C4). Open its real
  // disclosure for setup rather than changing that product default.
  flushSync(() => disclosure.click())
  await settle(nestedPane)
  if (disclosure.getAttribute('aria-expanded') !== 'true' || !nestedPane.querySelector('[data-transcript-child]')) {
    recordGeometry(nestedPane, 'agent disclosure failed to open')
    throw new Error('Opening the production agent disclosure did not mount its nested history')
  }
  recordGeometry(nestedPane, 'opened production agent disclosure')
  nestedPane.scrollTop = 1_000
  await settle(nestedPane)
  recordGeometry(nestedPane, 'nested agent after scroll and settling')
  const nestedTracked = track(nestedPane)
  const nestedWriteCount = writes.length
  for (let step = 0; step < 20; step++) {
    await scrollStep(nestedPane, 2, 12)
  }
  const nestedBody = nestedPane.querySelector('[data-transcript-child]')?.parentElement
  if (!nestedBody || nestedBody.querySelectorAll(':scope > [data-transcript-child]').length > 80) {
    throw new Error('Nested mounted-row ceiling exceeded or nested body missing')
  }
  const childBoxes = [...nestedBody.children].map(child => child.getBoundingClientRect())
  const gap = Number.parseFloat(getComputedStyle(nestedBody).rowGap)
  assertClose(gap, 8, 'nested flex gap')
  assertClose(nestedBody.getBoundingClientRect().height,
    childBoxes.reduce((total, box) => total + box.height, 0) + (childBoxes.length - 1) * gap,
    'nested measured spacer and gap total')
  const nestedError = readTracked(nestedPane, nestedTracked) - (nestedTracked.top - 40)
  assertClose(nestedError, 0, 'nested cumulative intentional motion')
  results.push({ scenario: 'nested gaps and measurements', anchorError: nestedError, writes: writes.length - nestedWriteCount })
  flushSync(() => root.render(null))
  const generatedImage: NestedTranscriptRow = {
    ...agent, id: 'synthetic-image', toolUseId: 'image-tool', toolName: 'GenerateImage',
    toolFamily: 'imagegen', input: { prompt: 'Synthetic fixture image' },
    result: {
      content: 'Synthetic image', isError: false, diff: null,
      generatedImage: {
        filePath: '/synthetic/image.png', model: 'synthetic', size: '1x1',
        outputFormat: 'png', bytes: 68,
        preview: { mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' },
      },
    },
  }
  const imagePane = render([generatedImage])
  scenario = 'generated-image children without gaps'
  await imagePane.querySelector('img')!.decode()
  imagePane.scrollTop = 1_000
  await settle(imagePane)
  const imageTracked = track(imagePane)
  const imageWriteCount = writes.length
  for (let step = 0; step < 20; step++) await scrollStep(imagePane, 2, 12)
  const imageChildren = imagePane.querySelector('[data-transcript-child]')?.parentElement
  if (!imageChildren || getComputedStyle(imageChildren).display !== 'block') {
    throw new Error('Generated-image child layout no longer exercises the no-gap caller')
  }
  assertClose(imageChildren.getBoundingClientRect().height,
    [...imageChildren.children].reduce((total, child) => total + child.getBoundingClientRect().height, 0),
    'generated-image measured spacer total')
  const imageError = readTracked(imagePane, imageTracked) - (imageTracked.top - 40)
  assertClose(imageError, 0, scenario)
  results.push({ scenario, anchorError: imageError, writes: writes.length - imageWriteCount })
  flushSync(() => root.render(null))
  const paragraph = (index: number) => `Paragraph ${index.toString().padStart(3, '0')}: ` + 'Synthetic reading content with wrapped lines. '.repeat(12)
  let paragraphs = Array.from({ length: 100 }, (_, index) => paragraph(index))
  let rows: NestedTranscriptRow[] = [proseRow(paragraphs.join('\n\n'))]
  const pane = render(rows, 'scroll-fixture-prose')
  scenario = 'Markdown initialization'
  pane.scrollTop = 1_000; await settle(pane)
  scenario = 'cumulative fractional movement'
  const fractionalTracked = track(pane)
  const fractionalWrites = writes.length
  const initialPadding = Number.parseFloat(getComputedStyle(pane).paddingTop)
  for (let step = 1; step <= 20; step++) {
    pane.style.setProperty('--scroll-fixture-top-padding', `${initialPadding + step * 0.75}px`)
    await settle(pane, 3, fractionalTracked)
    assertClose(readTracked(pane, fractionalTracked), fractionalTracked.top, scenario)
  }
  results.push({
    scenario, anchorError: readTracked(pane, fractionalTracked) - fractionalTracked.top,
    writes: writes.length - fractionalWrites,
  })
  for (const step of ['append below', 'equal-height prepend and tail removal', 'resize', 'prepend rows'] as const) {
    scenario = `Markdown: ${step}`
    const tracked = track(pane)
    const start = writes.length
    recordGeometry(pane, 'before change', tracked)
    if (step === 'append below') paragraphs.push(paragraph(100))
    if (step === 'equal-height prepend and tail removal') { paragraphs = [paragraph(999), ...paragraphs.slice(0, -1)] }
    rows = [proseRow(paragraphs.join('\n\n'))]
    if (step === 'resize') pane.classList.add('scroll-fixture-narrow')
    if (step === 'prepend rows') rows = [userRow(999), ...rows]
    render(rows, `scroll-fixture-prose ${step === 'resize' ? 'scroll-fixture-narrow' : ''}`)
    await settle(pane, 12, tracked)
    recordGeometry(pane, 'after change', tracked)
    const error = readTracked(pane, tracked) - tracked.top
    assertClose(error, 0, step)
    results.push({ scenario: step, anchorError: error, writes: writes.length - start })
  }
  scenario = 'bottom following'
  let following = true
  const release = observePaneBottomLock(pane, () => following)
  pane.scrollTop = pane.scrollHeight; await settle(pane)
  paragraphs.push(paragraph(101)); render([proseRow(paragraphs.join('\n\n'))], 'scroll-fixture-prose')
  await settle(pane)
  assertClose(pane.scrollHeight - pane.clientHeight - pane.scrollTop, 0, 'bottom follow')
  following = false
  scenario = 'released follow'
  pane.scrollTop = 1_000; await settle(pane)
  const tracked = track(pane)
  paragraphs.push(paragraph(102)); render([proseRow(paragraphs.join('\n\n'))], 'scroll-fixture-prose')
  await settle(pane, 12, tracked)
  assertClose(readTracked(pane, tracked), tracked.top, 'released follow')
  release()
  results.push(await focusedAnswerBoundary())
  results.push(await focusedListAnswerRemount())
  results.push(await focusedSegmentTransitions())
  flushSync(() => root.render(null))
  if (observed.size !== 0) throw new Error(`Observers retained after unmount: ${observed.size}`)
  const peakAnchorError = samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample.anchorError ?? 0)), 0)
  if (peakAnchorError > 1) throw new Error(`Transient visible-character error: ${peakAnchorError}px: ${JSON.stringify(samples.find(sample => Math.abs(sample.anchorError ?? 0) > 1))}`)
  return { results, writes, samples, wheelEvents, geometryDiagnostics, inputMode, peakAnchorError, userAgent: navigator.userAgent,
    evidence: 'Input delivery and DOM layout geometry, not captured paint.' }
}

Object.assign(window, { transcriptScrollRegression: {
  run, takeWheelRequest, acknowledgeWheelRequest, diagnostics: { writes, samples, wheelEvents, geometryDiagnostics },
} })
