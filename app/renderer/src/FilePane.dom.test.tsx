import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, StrictMode, useEffect, useState } from 'react'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceFileAvailability } from '../../main/workspaceFileAvailability.js'
import { openWorkspaceFile } from '../../main/openWorkspaceFile.js'
import { createPreviewApplications } from '../../main/previewApplications.js'
import { createLocalhostPreviewService, type LocalhostFrozenPayload } from '../../main/localhostPreview.js'
import { normalizeLocalhostPreviewUrl } from '../../shared/filePreview.js'
import { createFilePreviewService } from '../../main/filePreview.js'
import { sessionDescriptorFixture } from '../../shared/sessionDescriptor.fixture.js'
import type { FilePreviewEvent, FilePreviewSource } from '../../shared/filePreview.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { SubagentWorkspace } from './SubagentWorkspace.js'
import { TranscriptRowsView } from './TranscriptView.js'
import { FilePaneContext } from './filePaneContext.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import { ToastContext } from './toastContext.js'
import { captureFilePaneScroll, closeFilePane, disposeFilePaneSession, getFilePaneSession, rememberFilePaneScroll, requestOpenFile } from './filePaneState.js'
import type { NestedTranscriptRow } from './transcriptProjector.js'

const NativeResponse = globalThis.Response
const nativeFetch = globalThis.fetch.bind(globalThis)
let harness: DomTestHarness
const originalConsoleError = console.error
const releases: Array<() => void> = []
const pendingIO = new Set<Promise<unknown>>()
beforeAll(async () => {
  harness = await createDomTestHarness()
  // Electron owns the custom protocol. Frame loads are driven explicitly here.
  const dom = window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } }
  dom.happyDOM.settings.disableIframePageLoading = true
  console.error = (...args: unknown[]) => {
    const error = args[0]
    if (error instanceof Error && error.message.startsWith('Failed to load iframe page "') && error.message.endsWith('Iframe page loading is disabled.')) return
    originalConsoleError(...args)
  }
})
afterEach(async () => {
  await harness.unmountAll()
  for (const release of releases.splice(0)) release()
  pendingIO.clear()
  window.localStorage.clear()
})
afterAll(async () => { console.error = originalConsoleError; await harness.teardown() })

// Track only real service work. Tests can deliberately hold a bridge reply
// until after inspecting the pending UI.
function trackIO<T>(request: Promise<T>) {
  pendingIO.add(request)
  return request.finally(() => pendingIO.delete(request))
}
async function settle() {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Preview service did not settle')), 3000)
  })
  try {
    do {
      await act(async () => { await Promise.race([Promise.allSettled(pendingIO), timeout]) })
      // Painting can start another refresh or a lookup for the new file.
      await act(async () => { await harness.nextFrame(); await harness.nextFrame() })
    } while (pendingIO.size)
  } finally { clearTimeout(timer) }
}
async function probeState(ready: () => boolean, label: string, deadline = performance.now() + 3000) {
  // The producer may need React effects to flush. Never await its promise
  // inside act: a missing producer would leave that act scope open on timeout.
  while (!ready() && performance.now() < deadline) await act(async () => { await harness.nextFrame() })
  if (!ready()) throw new Error(`Probe did not reach ${label}`)
}
async function paintedMarkdown(root: ParentNode, sessionId: string, path: string, deadline = performance.now() + 3000): Promise<Element> {
  while (performance.now() < deadline) {
    const state = getFilePaneSession(sessionId)
    const body = root.querySelector('.file-pane-markdown:not(.file-pane-staging)')
    if (state.file?.path === path && state.committedFile?.id === state.file.id &&
      state.committedFile.revision === state.file.revision && !state.checkpoint &&
      !root.querySelector('.file-pane-staging') &&
      root.querySelector('.file-pane-path')?.getAttribute('title') === path && body) return body
    await act(async () => { await harness.nextFrame() })
  }
  const state = getFilePaneSession(sessionId)
  throw new Error(`Markdown did not paint ${path}: ${JSON.stringify({
    file: state.file && [state.file.path, state.file.id, state.file.revision],
    committed: state.committedFile && [state.committedFile.path, state.committedFile.id, state.committedFile.revision],
    checkpoint: !!state.checkpoint, note: state.note,
    staging: [...root.querySelectorAll('.file-pane-staging')].map(node => node.className),
    body: root.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent?.slice(0, 200),
  })}`)
}
function previewEvent(id: string, kind: FilePreviewEvent['kind']) {
  let observed = false
  const events: string[] = []
  const unsubscribe = window.catcode.subscribeFilePreview(event => {
    if (event.id !== id) return
    events.push(event.kind)
    if (event.kind === kind) observed = true
  })
  releases.push(unsubscribe)
  return { wait: async () => {
    try {
      const deadline = performance.now() + 3000
      while (!observed && performance.now() < deadline) await act(async () => { await harness.nextFrame() })
      expect(observed, `Preview ${id} did not publish ${kind}; observed ${events.join(', ')}`).toBe(true)
    } finally { unsubscribe() }
  } }
}
// Staged candidates wait on the real preview service, which a busy machine can
// delay past one settle. Bounded, so a candidate that never mounts still fails.
async function staged<T extends Element = Element>(root: ParentNode, selector: string): Promise<T | null> {
  for (const deadline = performance.now() + 3000; !root.querySelector(selector) && performance.now() < deadline;) await settle()
  return root.querySelector<T>(selector)
}
async function dispatchStaged(root: ParentNode, selector: string, type: string) {
  const node = await staged(root, selector)
  expect(node, selector).not.toBeNull()
  await act(async () => { node!.dispatchEvent(new Event(type)) })
}
async function click(root: ParentNode, label: string) {
  const button = root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  expect(button, `Missing ${label}: ${[...root.querySelectorAll('a,button')].map(node => node.outerHTML).join('\n')}`).not.toBeNull()
  await act(async () => { button!.click() })
  await settle()
  for (let frame = 0; frame < 30 && root.querySelector('.file-pane-staging.file-pane-markdown, .file-pane-staging.file-pane-text'); frame++) {
    await act(async () => { await harness.nextFrame() })
  }
}
function mockPathLayout() {
  const previousObserver = globalThis.ResizeObserver
  const callbacks = new Map<Element, () => void>()
  globalThis.ResizeObserver = class {
    private targets = new Set<Element>()
    constructor(private callback: ResizeObserverCallback) {}
    observe(target: Element) { this.targets.add(target); callbacks.set(target, () => this.callback([], this as unknown as ResizeObserver)) }
    unobserve(target: Element) { this.targets.delete(target); callbacks.delete(target) }
    disconnect() { for (const target of this.targets) callbacks.delete(target); this.targets.clear() }
  } as unknown as typeof ResizeObserver
  releases.push(() => { globalThis.ResizeObserver = previousObserver })
  return async (path: HTMLElement, width: number, total: number) => {
    let left = path.scrollLeft
    Object.defineProperties(path, {
      clientWidth: { configurable: true, get: () => width },
      scrollWidth: { configurable: true, get: () => total },
      scrollLeft: { configurable: true, get: () => left, set: (value: number) => { left = Math.max(0, Math.min(value, total - width)) } },
    })
    const resize = async (nextWidth: number) => {
      width = nextWidth
      left = Math.min(left, Math.max(0, total - width))
      await act(async () => { callbacks.get(path)?.() })
    }
    await resize(width)
    return resize
  }
}
async function pathPointer(path: HTMLElement, type: string, x: number, options: PointerEventInit = {}) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, clientX: x, ...options })
  await act(async () => { path.dispatchEvent(event) })
  return event
}
function setup(withOutput = false, local?: { url: string; snapshots?: Map<string, LocalhostFrozenPayload> }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cat-file-pane-dom-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cat-file-pane-outside-')))
  const outsidePath = join(outside, 'outside.md')
  const missingPath = join(outside, 'missing.md')
  writeFileSync(outsidePath, '# Existing outside workspace')
  const sessionId = randomUUID()
  const otherSession = randomUUID()
  const firstPath = join(root, 'notes.md')
  const secondPath = join(root, 'second.markdown')
  const imagePath = join(root, 'image.png')
  const badImagePath = join(root, 'broken.png')
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=', 'base64')
  writeFileSync(imagePath, imageBytes)
  writeFileSync(badImagePath, Buffer.alloc(0))
  const brokenPath = join(root, 'broken.html')
  writeFileSync(brokenPath, '<!doctype html><link rel="stylesheet" href="oversized.css"><p>Unreadable stylesheet</p>')
  const missingAssetPath = join(root, 'missing-asset.html')
  writeFileSync(missingAssetPath, '<!doctype html><link rel="stylesheet" href="missing.css"><p>Missing stylesheet still paints</p>')
  writeFileSync(firstPath, '# Actual disk notes\n\n[Next document](second.markdown)')
  writeFileSync(secondPath, '# Actual second document\n\nAnother page.')
  const events = new Set<(event: FilePreviewEvent) => void>()
  const external: Array<{ path: string; target?: string; location?: unknown }> = []
  const sessions = [sessionDescriptorFixture({ appSessionId: sessionId, cwd: root }), sessionDescriptorFixture({ appSessionId: otherSession, cwd: root })]
  const publish = (event: FilePreviewEvent) => { events.forEach(callback => callback(event)) }
  const service = createFilePreviewService({ sessions: () => sessions, publish })
  const localhost = createLocalhostPreviewService({ sessions: () => sessions, publish,
    isLive: id => !!document.querySelector(`iframe[name*="${id}"]`), findSnapshot: () => [...local?.snapshots?.values() ?? []].at(-1) ?? null, getSnapshot: id => local?.snapshots?.get(id) ?? null })
  const captures: Array<{ id: string; connected: boolean }> = []
  let captureGate: Promise<void> | null = null
  const pauseNextCapture = () => {
    let resume!: () => void
    captureGate = new Promise<void>(resolve => { resume = resolve })
    return resume
  }
  const positions = new Map<string, { x: number; y: number }>()
  const currentDescriptor = (id: string, revision: number) => localhost.descriptor(id, revision) ?? service.descriptor(id, revision)
  const releasePreview = (id: string) => { if (localhost.has(id)) localhost.release(id); else service.release(id) }
  const refreshPreview = (id: string) => trackIO(localhost.has(id) ? localhost.refresh(id) : service.refresh(id))
  const applicationsFor = (appSessionId: string, path: string) => normalizeLocalhostPreviewUrl(path)
    ? Promise.resolve({ applications: [{ target: 'chrome' as const, label: 'Google Chrome' }, { target: 'safari' as const, label: 'Safari' }], selected: 'chrome' as const })
    : trackIO(applications.list({ appSessionId, path }))
  const applications = createPreviewApplications({
    session: id => sessions.find(row => row.appSessionId === id), userData: root, installed: async () => true,
    open: async (path, target) => { external.push({ path, target }); return true },
  })
  const previous = Object.getOwnPropertyDescriptor(window, 'catcode')
  const ids = new Set<string>()
  const commitGates: Array<{ before: boolean; reached: () => void; waiting: Promise<void> }> = []
  const pauseNextCommit = (before = false) => {
    let reached!: () => void
    let resume!: () => void
    let hasReached = false
    const reachedPromise = new Promise<void>(resolve => { reached = resolve })
    const waiting = new Promise<void>(resolve => { resume = resolve })
    const gate = { before, reached: () => { hasReached = true; reached() }, waiting }
    commitGates.push(gate)
    const cancel = () => {
      const index = commitGates.indexOf(gate)
      if (index !== -1) commitGates.splice(index, 1)
      resume()
      reached()
    }
    releases.push(cancel)
    return { reached: reachedPromise, resume, cancel, get hasReached() { return hasReached } }
  }
  let prepareGate: Promise<void> | null = null
  const pauseNextPrepare = () => {
    let resume!: () => void
    prepareGate = new Promise<void>(resolve => { resume = resolve })
    return resume
  }
  Object.defineProperty(window, 'catcode', { configurable: true, value: {
    prepareFilePreview: async (appSessionId: string, path: string, source?: FilePreviewSource, textWindow?: 'start'|'end') => {
      const gate = prepareGate
      prepareGate = null
      if (gate) await gate
      const result = await trackIO(service.prepare({ appSessionId, path, ...(source ? { source } : {}), ...(textWindow ? { textWindow } : {}) }))
      if (result.ok) ids.add(result.descriptor.id)
      return result
    },
    openWorkspaceFile: (appSessionId: string, path: string) => trackIO(openWorkspaceFile({ appSessionId, path }, sessions, async (resolved, target, location) => {
      external.push({ path: resolved, target, ...(location ? { location } : {}) })
      return true
    })),
    prepareLocalhostPreview: (appSessionId: string, url: string) => trackIO(localhost.prepare({ appSessionId, url })),
    captureLocalhostPreview: async (id: string) => {
      captures.push({ id, connected: !!document.querySelector(`iframe[name*="${id}"]`) })
      const waiting = captureGate
      captureGate = null
      if (waiting) await waiting
    },
    navigateLocalhostPreview: async (id: string, key: string, scroll: { x: number; y: number }) => {
      if (!localhost.routeFor(id, key)) return null
      const descriptor = localhost.restoreRoute(id, key)
      if (descriptor) positions.set(`${id}:${descriptor.revision}`, scroll)
      return descriptor
    },
    openBlockedPreviewNavigation: async (id: string, target: string) => {
      const url = localhost.blockedUrl(id)
      if (!url) return false
      external.push({ path: url, target }); localhost.clearBlocked(id); return true
    },
    readFilePreviewScroll: async (id: string, revision: number) => positions.get(`${id}:${revision}`) ?? { x: 0, y: 0 },
    restoreFilePreviewScroll: async (id: string, revision: number, scroll: { x: number; y: number }) => { positions.set(`${id}:${revision}`, scroll) },
    checkWorkspaceFileAvailability: async (appSessionId: string, path: string) => await trackIO(workspaceFileAvailability({ appSessionId, path }, sessions)) ? 'available' : 'unavailable',
    refreshFilePreview: refreshPreview,
    commitFilePreview: async (id: string, revision: number) => {
      const gate = commitGates.shift()
      if (gate?.before) { gate.reached(); await gate.waiting }
      const committed = localhost.has(id) ? localhost.commit(id, revision) : service.commit(id, revision)
      if (gate && !gate.before) { gate.reached(); await gate.waiting }
      return committed
    },
    releaseFilePreview: releasePreview,
    subscribeFilePreview: (listener: (event: FilePreviewEvent) => void) => { events.add(listener); return () => events.delete(listener) },
    getFilePreviewApplications: applicationsFor,
    chooseFilePreviewApplication: (appSessionId: string, path: string, target: string) => {
      const url = normalizeLocalhostPreviewUrl(path)
      if (url) { external.push({ path: url, target }); return Promise.resolve(true) }
      return trackIO(applications.choose({ appSessionId, path, target }))
    },
    getExternalAppIcon: async () => null,
  } })
  releases.push(() => {
    disposeFilePaneSession(sessionId); disposeFilePaneSession(otherSession)
    ids.forEach(id => service.release(id)); localhost.dispose()
    if (previous) Object.defineProperty(window, 'catcode', previous)
    else Reflect.deleteProperty(window, 'catcode')
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  const row: NestedTranscriptRow = {
    id: 'reply', sessionId, frameId: 'f', messageId: 'm', blockIndex: 0,
    parentToolUseId: null, kind: 'assistant-text', role: 'assistant', children: [],
    content: `[Notes](notes.md:12) [Second](second.markdown) [Outside](${outsidePath}) [Missing](${missingPath}) [Broken](broken.html) [Missing asset](missing-asset.html) [Image](image.png) [Bad image](broken.png)${local ? ` [Server](${local.url})` : ''}`,
  }
  const rows: NestedTranscriptRow[] = [row]
  if (withOutput) rows.push({
    id: 'long-output', sessionId, frameId: 'out-frame', messageId: 'out-message', blockIndex: 0,
    parentToolUseId: null, kind: 'tool-use', toolUseId: 'long-output', toolName: 'Bash', toolFamily: 'bash',
    input: { command: 'preview-scroll-output' }, status: 'success', agentCompletion: null, children: [],
    result: { content: Array.from({ length: 900 }, (_, index) => `output line ${index}`).join('\n'), isError: false, diff: null },
  })
  if (local) writeFileSync(firstPath, `# Actual disk notes\n\n[Next document](second.markdown) [Local app](${local.url})`)
  const toasts: string[] = []
  const pane = (id = sessionId) => <ToastContext.Provider value={message => { toasts.push(message) }}>
    <ToolsExpandedContext.Provider value={{ expanded: true, setExpanded: () => {} }}><SubagentWorkspace key={id} appSessionId={id}
      onFocusComposer={() => document.querySelector<HTMLInputElement>('[aria-label="Composer"]')?.focus({ preventScroll: true })}
      dock={{ active: [], finished: [], chipFaces: [], nextUpdateAt: null }} collapsed onCollapsedChange={() => {}}
      onClearFinished={() => {}} onDetailsVisibleChange={() => {}} onFallback={() => {}} onOpenWorkers={() => {}}
      rows={id === sessionId ? rows : []} cwd={root}>
      <main className="session-pane"><section className="session-transcript-region"><TranscriptRowsView rows={id === sessionId ? rows : []} cwd={root} /></section><input aria-label="Composer" /></main>
    </SubagentWorkspace></ToolsExpandedContext.Provider>
  </ToastContext.Provider>
  return { pane, sessionId, firstPath, secondPath, imagePath, imageBytes, badImagePath, brokenPath, missingAssetPath, outsidePath, missingPath, otherSession, toasts, service, publish, pauseNextPrepare, pauseNextCommit, pauseNextCapture, captures, localhost, currentDescriptor, ids, external }
}

test('Markdown previews share chat table, fence and callout presentation without losing local navigation', async () => {
  const { pane, firstPath, secondPath, sessionId } = setup()
  writeFileSync(firstPath, [
    '# Data model', '', 'Introductory paragraph.', '', '## Entities', '',
    '| Entity | Key |', '| --- | --- |', '| Customer | `id` |', '',
    '```text', 'Customer -> Sale', '```', '',
    '> [!NOTE]', '> Keep the receipt.', '',
    '[Next document](second.markdown)', '', '![Diagram](image.png)',
  ].join('\n'))
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  await paintedMarkdown(tree.container, sessionId, firstPath)
  const preview = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
  expect(preview.querySelector('.file-pane-markdown-column.md-prose')).toBeNull()
  expect(preview.querySelector('[data-markdown-leaf] > .md-prose > h2')?.textContent).toBe('Entities')
  const table = preview.querySelector('table')!
  expect(table.parentElement?.classList.contains('overflow-x-auto')).toBe(true)
  expect(table.parentElement?.classList.contains('border')).toBe(true)
  expect(table.querySelector('th')?.classList.contains('px-3')).toBe(true)
  expect(table.querySelector('td')?.classList.contains('py-[7px]')).toBe(true)
  const pre = preview.querySelector('pre')!
  expect(pre.parentElement?.hasAttribute('data-window-ground')).toBe(true)
  expect(pre.querySelector('code')?.textContent).toBe('Customer -> Sale\n')
  expect(preview.querySelectorAll('button[aria-label="Copy code"]')).toHaveLength(1)
  expect(preview.querySelector('button[aria-label="Run"]')).toBeNull()
  expect(preview.querySelector('.md-callout-label')?.textContent).toBe('Note')
  expect(preview.querySelector('.md-callout-body')?.textContent).toContain('Keep the receipt.')
  expect(preview.querySelector('img')?.getAttribute('src')).toEndWith('/image.png')
  const link = [...preview.querySelectorAll('button')].find(button => button.textContent === 'Next document')!
  await act(async () => { link.click() })
  await settle()
  await paintedMarkdown(tree.container, sessionId, secondPath)
  expect(getFilePaneSession(sessionId).file?.path).toBe(secondPath)
})

test.each(['link prepare', 'reply prepare', 'reply prepare with retained refresh', 'reply commit'] as const)('Markdown paint coordination waits for a delayed %s reply', async schedule => {
  const deadline = performance.now() + 3000
  const { pane, sessionId, firstPath, secondPath, service, pauseNextPrepare, pauseNextCommit } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const original = await paintedMarkdown(tree.container, sessionId, firstPath, deadline)
  const gate = schedule === 'reply commit' ? pauseNextCommit() : null
  const resume = gate?.resume ?? pauseNextPrepare()
  let waiting: Promise<Element> | undefined
  try {
    if (schedule === 'link prepare') {
      const link = [...original.querySelectorAll('button')].find(button => button.textContent === 'Next document')!
      await act(async () => { link.click() })
      await settle()
    } else {
      await click(tree.container, 'Open second.markdown')
    }
    if (schedule === 'reply prepare with retained refresh') {
      const retained = getFilePaneSession(sessionId).committedFile!
      await act(async () => { await service.refresh(retained.id) })
      await probeState(() => (getFilePaneSession(sessionId).committedFile?.revision ?? 0) > retained.revision,
        'successful retained refresh while prepare is held', deadline)
      const refreshed = await paintedMarkdown(tree.container, sessionId, firstPath, deadline)
      expect(refreshed === original).toBe(false)
    }
    // These are the original assertion points. The old coordination has
    // returned even though the real host operation is deliberately unfinished.
    if (gate) {
      await probeState(() => gate.hasReached, 'delayed reply commit', deadline)
      expect(getFilePaneSession(sessionId).file?.path).toBe(secondPath)
      expect(getFilePaneSession(sessionId).committedFile?.path).toBe(firstPath)
    } else {
      expect(getFilePaneSession(sessionId).file?.path).toBe(firstPath)
    }
    const earlyBody = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')
    expect(earlyBody !== null).toBe(true)
    expect(earlyBody!.isConnected).toBe(true)
    expect(earlyBody!.textContent).toContain('Actual disk notes')
    expect(getFilePaneSession(sessionId).committedFile?.path).toBe(firstPath)
    expect(getFilePaneSession(sessionId).note).toBeNull()
    expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
    let painted = false
    waiting = paintedMarkdown(tree.container, sessionId, secondPath, deadline).then(body => { painted = true; return body })
    await Promise.resolve()
    expect(painted).toBe(false)
    // Resume inside the wait's act scope, rather than nesting concurrent acts.
    resume()
    const next = await waiting
    expect(getFilePaneSession(sessionId).file?.path).toBe(secondPath)
    expect(getFilePaneSession(sessionId).committedFile?.path).toBe(secondPath)
    expect(getFilePaneSession(sessionId).note).toBeNull()
    expect(next.textContent).toContain('Actual second document')
    expect(next === earlyBody).toBe(false)
    expect(earlyBody!.isConnected).toBe(false)
  } finally {
    gate?.cancel()
    resume()
    await waiting?.catch(() => {})
    await settle()
  }
})

test('a windowed Markdown preview fence copies the whole fence, not just mounted lines', async () => {
  const { pane, firstPath } = setup()
  const code = Array.from({ length: 2500 }, (_, index) => `line ${index}`).join('\n')
  writeFileSync(firstPath, `# Long fence\n\n\`\`\`text\n${code}\n\`\`\``)
  const copied: string[] = []
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text) } } })
  releases.push(() => {
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const preview = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
  expect(preview.querySelectorAll('pre')).toHaveLength(1)
  expect(preview.querySelector('pre')?.textContent).toContain('line 0')
  expect(preview.querySelector('pre')?.textContent).not.toContain('line 2499')
  await click(preview, 'Copy code')
  expect(copied).toEqual([code])
})

test('a reply click opens workspace and outside files through the real host boundary, keeps composer focus, and refuses missing files', async () => {
  const { pane, sessionId, firstPath, outsidePath, missingPath, toasts } = setup()
  const tree = await harness.mount(pane())
  expect(tree.container.querySelector('.file-pane')).toBeNull()
  await click(tree.container, 'Open ./notes.md:12')
  const paneElement = tree.container.querySelector('.file-pane')!
  expect(paneElement).not.toBeNull()
  expect(paneElement.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Actual disk notes')
  expect(paneElement.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Composer')
  const body = paneElement.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
  await click(tree.container, 'Open ./notes.md:12')
  expect(paneElement.querySelector('.file-pane-markdown:not(.file-pane-staging)') === body).toBe(true)
  await click(tree.container, `Open ${outsidePath}`)
  expect(paneElement.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Existing outside workspace')
  expect(getFilePaneSession(sessionId).file?.path).toBe(outsidePath)
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Composer')
  expect(toasts).toEqual([])
  await click(tree.container, `Open ${missingPath}`)
  expect(toasts).toEqual(['Could not find missing.md'])
  expect(getFilePaneSession(sessionId).file?.path).toBe(outsidePath)
  expect(tree.container.querySelectorAll('.subagent-shared-slot')).toHaveLength(1)
})

test('a malformed reply link recovers through the real host and keeps its source line without a toast', async () => {
  const { sessionId, firstPath, toasts } = setup()
  const path = join(dirname(firstPath), 'memoryTypes.ts')
  writeFileSync(path, Array.from({ length: 20 }, (_, index) => `const line${index + 1} = ${index + 1}`).join('\n'))
  const content = `[Source](\u200c${path}:12)`
  const reply: NestedTranscriptRow = {
    id: 'malformed-reply', sessionId, frameId: 'malformed', messageId: 'malformed', blockIndex: 0,
    parentToolUseId: null, kind: 'assistant-text', role: 'assistant', children: [], content,
  }
  const tree = await harness.mount(<ToastContext.Provider value={message => { toasts.push(message) }}>
    <FilePaneContext.Provider value={requestOpenFile}>
      <TranscriptRowsView rows={[reply]} cwd={dirname(firstPath)} />
    </FilePaneContext.Provider>
  </ToastContext.Provider>)
  await click(tree.container, `Open \u200c${path}:12`)
  const state = getFilePaneSession(sessionId)
  expect(state.file?.path).toBe(path)
  expect(state.file?.text).toContain('const line12 = 12')
  expect(state.lineTarget?.line).toBe(12)
  expect(toasts).toEqual([])
  expect(reply.content).toBe(content)
})

test('automatic file navigation carries its source scope while explicit outside clicks remain available', async () => {
  const { pane, sessionId, firstPath, missingAssetPath, outsidePath, publish, toasts } = setup()
  const escape = join(dirname(firstPath), 'escape.md')
  symlinkSync(outsidePath, escape)
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open missing-asset.html')
  await paintLocalFrame(tree.container)
  const original = getFilePaneSession(sessionId).file!
  const source = { id: original.id, revision: original.revision }
  await act(async () => { publish({ id: source.id, kind: 'navigate', path: escape, source }) })
  await settle()
  expect(getFilePaneSession(sessionId).file?.path).toBe(missingAssetPath)
  expect(toasts).toEqual(['Could not open this file'])
  await act(async () => { publish({ id: source.id, kind: 'navigate', path: firstPath, source }) })
  await settle()
  expect(getFilePaneSession(sessionId).file?.path).toBe(firstPath)
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Actual disk notes')
  await click(tree.container, `Open ${outsidePath}`)
  expect(getFilePaneSession(sessionId).file?.path).toBe(outsidePath)
})

test('file history restores scroll and session switches preserve file and width without retaining live pages', async () => {
  const { pane, sessionId, firstPath, secondPath, otherSession } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const scroller = tree.container.querySelector<HTMLElement>('.file-pane-markdown:not(.file-pane-staging)')!
  await act(async () => { scroller.scrollTop = 180; scroller.dispatchEvent(new Event('scroll', { bubbles: true })) })
  const slot = tree.container.querySelector<HTMLElement>('.subagent-shared-slot')!
  await act(async () => { slot.querySelector('[role="separator"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
  const width = slot.style.getPropertyValue('--shared-slot-width')
  await click(tree.container, 'Open second.markdown')
  expect(getFilePaneSession(sessionId).file?.path).toBe(secondPath)
  expect(slot.style.getPropertyValue('--shared-slot-width')).toBe(width)
  await click(tree.container, 'Back')
  expect(getFilePaneSession(sessionId).file?.path).toBe(firstPath)
  expect(tree.container.querySelector<HTMLElement>('.file-pane-markdown:not(.file-pane-staging)')?.scrollTop).toBe(180)
  await tree.render(pane(otherSession))
  expect(tree.container.querySelector('.file-pane')).toBeNull()
  await tree.render(pane())
  await settle()
  expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
  expect(tree.container.querySelector<HTMLElement>('.file-pane-markdown:not(.file-pane-staging)')?.scrollTop).toBe(180)
  expect(tree.container.querySelector<HTMLElement>('.subagent-shared-slot')?.style.getPropertyValue('--shared-slot-width')).toBe(width)
  const retainedHistory = getFilePaneSession(sessionId).sideHistory
  await click(tree.container, 'Close file')
  expect(getFilePaneSession(sessionId).visible).toBeNull()
  expect(getFilePaneSession(sessionId).sideHistory).toEqual(retainedHistory)
  expect(getFilePaneSession(sessionId).file?.path).toBe(firstPath)
})

test.each([
  ['pending', false], ['complete', false],
  ['pending', true], ['complete', true],
] as const)('an HTML preview catches up after a session switch with its first load %s (StrictMode: %s)', async (firstLoad, strictMode) => {
  const { pane, sessionId, brokenPath, otherSession, service } = setup()
  const renderPane = (id = sessionId) => strictMode ? <StrictMode>{pane(id)}</StrictMode> : pane(id)
  writeFileSync(brokenPath, '<!doctype html><h1>Original HTML</h1>')
  const tree = await harness.mount(renderPane())
  const paintCandidate = async () => {
    const frame = await staged(tree.container, 'iframe.file-pane-staging')
    expect(frame).not.toBeNull()
    await act(async () => { frame!.dispatchEvent(new Event('load')) })
    await settle()
  }
  await act(async () => { await requestOpenFile(sessionId, brokenPath) })
  await settle()
  if (firstLoad === 'complete') await paintCandidate()
  else expect(getFilePaneSession(sessionId).committedFile).toBeNull()
  const original = getFilePaneSession(sessionId).file!
  await tree.render(renderPane(otherSession))
  const updates: Array<Extract<FilePreviewEvent, { kind: 'updated' }>> = []
  const unsubscribe = window.catcode.subscribeFilePreview(event => {
    if (event.kind === 'updated' && event.id === original.id) updates.push(event)
  })
  try {
    writeFileSync(brokenPath, '<!doctype html><h1>Edited while away</h1>')
    for (let attempt = 0; attempt < 35 && !updates.length; attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
    }
    const update = updates.at(-1)
    if (!update) throw new Error('The file watcher did not publish the HTML edit')
    expect(await (await service.respond(new Request(update.descriptor.url))).text()).toContain('Edited while away')
    await tree.render(renderPane())
    await settle()
    await paintCandidate()
    if (tree.container.querySelector('iframe.file-pane-staging')) await paintCandidate()
    const committed = getFilePaneSession(sessionId).committedFile!
    expect(tree.container.querySelector('iframe:not(.file-pane-staging)')?.getAttribute('src')).toBe(committed.url)
    expect(await (await service.respond(new Request(committed.url))).text()).toContain('Edited while away')
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
  } finally { unsubscribe() }
}, 10000)

test('a watched file stages new bytes while removal keeps the last rendered version and recovers', async () => {
  const { pane, sessionId, firstPath, service } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const id = getFilePaneSession(sessionId).file!.id
  writeFileSync(firstPath, '# Revised disk notes')
  await act(async () => { await service.refresh(id) })
  await settle()
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Revised disk notes')
  rmSync(firstPath)
  await act(async () => { await service.refresh(id) })
  expect(tree.container.querySelector('.file-pane-note')?.textContent).toBe('notes.md was removed. Showing the last version.')
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Revised disk notes')
  writeFileSync(firstPath, '# Returned file')
  await act(async () => { await service.refresh(id) })
  await settle()
  expect(tree.container.querySelector('.file-pane-note')).toBeNull()
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Returned file')
})


test('closing during an in-flight history request stays hidden and retains only the current host capability until disposal', async () => {
  const { pane, sessionId, pauseNextPrepare, service, ids } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  await click(tree.container, 'Open second.markdown')
  const resume = pauseNextPrepare()
  await act(async () => { tree.container.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click() })
  await click(tree.container, 'Close file')
  await act(async () => { resume() })
  await settle()
  expect(getFilePaneSession(sessionId).visible).toBeNull()
  expect(getFilePaneSession(sessionId).open).toBe(true)
  expect(service.has(getFilePaneSession(sessionId).file!.id)).toBe(true)
  await act(async () => { disposeFilePaneSession(sessionId) })
  expect([...ids].filter(id => service.has(id))).toEqual([])
})


test('unreadable real local assets reject an initial paint and roll a later navigation back to its last good file', async () => {
  const { pane, sessionId, firstPath, brokenPath, service, toasts } = setup()
  // The asset exists, but exceeds the host's 16 MiB per-file read limit.
  writeFileSync(join(brokenPath, '..', 'oversized.css'), Buffer.alloc(16 * 1024 * 1024 + 1))
  const tree = await harness.mount(pane())
  const failStagedPage = async () => {
    await staged(tree.container, 'iframe.file-pane-staging')
    const file = getFilePaneSession(sessionId).file!
    // Happy DOM has no protocol transport. Drive the actual host request that
    // Electron makes for this page's stylesheet, then the frame's load event.
    const response = await service.respond(new Request(new URL('oversized.css', file.url)))
    expect(response.status).toBe(404)
    expect(service.absentPaths(file.id, file.revision)).toEqual([])
    await dispatchStaged(tree.container, 'iframe.file-pane-staging', 'load')
    await settle()
  }
  await click(tree.container, 'Open broken.html')
  await failStagedPage()
  expect(tree.container.querySelector('.file-pane')).toBeNull()
  expect(getFilePaneSession(sessionId).open).toBe(false)
  await click(tree.container, 'Open ./notes.md:12')
  const goodBody = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
  await click(tree.container, 'Open broken.html')
  await failStagedPage()
  expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)') === goodBody).toBe(true)
  expect(getFilePaneSession(sessionId).history).toEqual([])
  expect(getFilePaneSession(sessionId).forward).toEqual([])
  expect(toasts).toEqual(['Could not open this file', 'Could not open this file'])
})


test('a missing real local asset permits both an initial paint and navigation from a good file', async () => {
  const { pane, sessionId, firstPath, missingAssetPath, service, toasts } = setup()
  const tree = await harness.mount(pane())
  const paintMissingAssetPage = async () => {
    const file = getFilePaneSession(sessionId).file!
    // Happy DOM has no protocol transport, so request the stylesheet before load.
    const response = await service.respond(new Request(new URL('missing.css', file.url)))
    expect(response.status).toBe(403)
    expect(service.absentPaths(file.id, file.revision)).toEqual([new URL('missing.css', file.url).pathname])
    await paintLocalFrame(tree.container)
    expect(getFilePaneSession(sessionId).committedFile?.path).toBe(missingAssetPath)
    expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(missingAssetPath)
  }
  await click(tree.container, 'Open missing-asset.html')
  await paintMissingAssetPage()
  expect(getFilePaneSession(sessionId).history).toEqual([])
  await click(tree.container, 'Open ./notes.md:12')
  await click(tree.container, 'Open missing-asset.html')
  await paintMissingAssetPage()
  expect(getFilePaneSession(sessionId).history.map(entry => entry.path)).toEqual([missingAssetPath, firstPath])
  expect(getFilePaneSession(sessionId).forward).toEqual([])
  expect(toasts).toEqual([])
})


test('a retained file removal survives a failed different-file candidate without changing its pending note', async () => {
  const { pane, sessionId, firstPath, service } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const retained = getFilePaneSession(sessionId).file!
  await click(tree.container, 'Open broken.png')
  expect(await staged(tree.container, '.file-pane-staging.file-pane-image img') !== null).toBe(true)
  // A successful refresh may paint during image preparation. The identity
  // under test is the retained page when removal starts, not that earlier page.
  const body = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
  expect(body !== null).toBe(true)
  const removal = previewEvent(retained.id, 'removed')
  rmSync(firstPath)
  await act(async () => { await service.refresh(retained.id) })
  expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
  expect(tree.container.querySelector('.file-pane-note') === null).toBe(true)
  await removal.wait()
  await dispatchStaged(tree.container, '.file-pane-staging.file-pane-image img', 'error')
  await settle()
  expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)') === body).toBe(true)
  expect(tree.container.querySelector('.file-pane-note')?.textContent).toBe('notes.md was removed. Showing the last version.')
})


test('a successful retained refresh reply cannot repaint after an image candidate mounts', async () => {
  const { pane, sessionId, firstPath, service, pauseNextCommit } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  await paintedMarkdown(tree.container, sessionId, firstPath)
  const retained = getFilePaneSession(sessionId).committedFile!
  const delayed = pauseNextCommit()
  try {
    await act(async () => { await service.refresh(retained.id) })
    await probeState(() => delayed.hasReached, 'retained refresh commit')
    await click(tree.container, 'Open broken.png')
    expect(await staged(tree.container, '.file-pane-staging.file-pane-image img') !== null).toBe(true)
    const body = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
    expect(getFilePaneSession(sessionId).file?.kind).toBe('image')
    await act(async () => { delayed.resume() })
    await settle()
    expect(getFilePaneSession(sessionId).file?.kind).toBe('image')
    expect(getFilePaneSession(sessionId).committedFile?.revision).toBe(retained.revision)
    expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)') === body).toBe(true)
  } finally { delayed.cancel(); await settle() }
})

test.each(['immediate', 'busy'] as const)('Markdown identity capture waits for a queued same-file refresh to finish painting (%s)', async schedule => {
  const deadline = performance.now() + 3000
  const { pane, sessionId, firstPath, service, pauseNextCommit } = setup()
  const originalCommit = window.catcode.commitFilePreview
  let queued: ReturnType<typeof pauseNextCommit> | null = null
  let busyRefresh: ReturnType<typeof service.refresh> | undefined
  let cancelled = false
  const releaseQueued = () => { cancelled = true; queued?.cancel() }
  let firstCommit = true
  window.catcode.commitFilePreview = async (id, revision) => {
    const committed = await originalCommit(id, revision)
    if (cancelled) return committed
    if (firstCommit) {
      firstCommit = false
      // A refresh can publish while the prior successful commit reply is in
      // flight. Use the real service, including its revision/cache semantics.
      queued = pauseNextCommit(true)
      if (schedule === 'busy') {
        busyRefresh = service.refresh(id)
        // The injected refresh returns before the in-flight read publishes.
        expect(await service.refresh(id)).toBeNull()
      } else await service.refresh(id)
    }
    return committed
  }
  try {
    const tree = await harness.mount(pane())
    await click(tree.container, 'Open ./notes.md:12')
    await probeState(() => queued?.hasReached === true, 'queued same-file commit', deadline)
    expect(queued !== null).toBe(true)
    const earlyState = getFilePaneSession(sessionId)
    const earlyBody = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
    expect(earlyBody !== null).toBe(true)
    expect(earlyState.file!.revision).toBeGreaterThan(earlyState.committedFile!.revision)
    queued!.resume()
    const body = await paintedMarkdown(tree.container, sessionId, firstPath, deadline)
    expect(body === earlyBody).toBe(false)
    expect(earlyBody.isConnected).toBe(false)
    expect(body.isConnected).toBe(true)
  } finally {
    releaseQueued()
    window.catcode.commitFilePreview = originalCommit
    await busyRefresh
    await settle()
  }
})

test('a bounded gate wait flushes its real commit effect producer and leaves the next root healthy', async () => {
  const { sessionId, firstPath, pauseNextCommit } = setup()
  const result = await window.catcode.prepareFilePreview(sessionId, firstPath)
  if (!result.ok) throw new Error('Could not prepare the real commit producer')
  const descriptor = result.descriptor
  const gate = pauseNextCommit(true)
  let trigger!: () => void
  let commit: Promise<boolean> | undefined
  function CommitProducer() {
    const [ready, setReady] = useState(false)
    trigger = () => setReady(true)
    useEffect(() => {
      if (ready) commit = window.catcode.commitFilePreview(descriptor.id, descriptor.revision)
    }, [ready])
    return <div data-commit-ready={ready}>Real commit producer</div>
  }
  try {
    const tree = await harness.mount(<CommitProducer />)
    // The pending render must flush before the effect can reach the gate.
    queueMicrotask(() => trigger())
    await probeState(() => gate.hasReached, 'effect-produced real commit')
    expect(tree.container.querySelector('[data-commit-ready="true"]') !== null).toBe(true)
    expect(commit !== undefined).toBe(true)
  } finally { gate.cancel() }
  expect(await commit).toBe(true)
  const next = await harness.mount(<div data-probe-root="healthy">Healthy next root</div>)
  expect(next.container.querySelector('[data-probe-root="healthy"]')?.textContent).toBe('Healthy next root')
})

test('an unreached probe gate fails boundedly without stranding the next DOM root', async () => {
  const { pane, sessionId, firstPath, pauseNextCommit } = setup()
  const gate = pauseNextCommit(true)
  let cancelledWaitSettled = false
  void gate.reached.then(() => { cancelledWaitSettled = true })
  try {
    await expect(probeState(() => gate.hasReached, 'absent commit', performance.now() + 40))
      .rejects.toThrow('Probe did not reach absent commit')
  } finally { gate.cancel() }
  await Promise.resolve()
  expect(cancelledWaitSettled).toBe(true)
  expect(gate.hasReached).toBe(false)
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  await paintedMarkdown(tree.container, sessionId, firstPath)
  const next = await harness.mount(<div data-probe-root="healthy">Healthy next root</div>)
  expect(next.container.querySelector('[data-probe-root="healthy"]')?.textContent).toBe('Healthy next root')
})

test('confirmed session disposal releases its page and late scroll cleanup cannot restore session state', async () => {
  const { pane, sessionId, service, ids } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  await act(async () => {
    const capturing = captureFilePaneScroll(sessionId)
    disposeFilePaneSession(sessionId)
    await capturing
  })
  await tree.unmount()
  expect(getFilePaneSession(sessionId).file).toBeNull()
  expect(getFilePaneSession(sessionId).lastPath).toBeNull()
  expect(getFilePaneSession(sessionId).visible).toBeNull()
  expect([...ids].filter(id => service.has(id))).toEqual([])
})


test('Cmd-click opens the resolved whole file in the chosen app without forwarding a source coordinate', async () => {
  const { pane, firstPath, secondPath, external } = setup()
  const tree = await harness.mount(pane())
  await act(async () => {
    tree.container.querySelector('[aria-label="Open ./notes.md:12"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
  })
  await settle()
  expect(external).toEqual([{ path: firstPath, target: 'default' }])
  expect(tree.container.querySelector('.file-pane')).toBeNull()
  await click(tree.container, 'Open ./notes.md:12')
  await act(async () => {
    tree.container.querySelector('.file-pane-markdown-link')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
  })
  await settle()
  expect(external.at(-1)).toEqual({ path: secondPath, target: 'default' })
  expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
})


test('long header paths drag in both directions without copying or opening the file', async () => {
  const layout = mockPathLayout()
  const { pane, firstPath, external } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const path = tree.container.querySelector<HTMLElement>('.file-pane-path')!
  const text = path.querySelector<HTMLElement>('.file-pane-path-text')!
  await layout(text, 180, 780)
  const captures = new Set<number>()
  path.setPointerCapture = id => { captures.add(id) }
  path.hasPointerCapture = id => captures.has(id)
  path.releasePointerCapture = id => { captures.delete(id) }
  const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const copies: string[] = []
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copies.push(value) } } })
  releases.push(() => {
    if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })
  expect(text.scrollLeft).toBe(600)
  expect(path.hasAttribute('data-scrollable')).toBe(true)
  expect((await pathPointer(path, 'pointerdown', 100)).defaultPrevented).toBe(true)
  expect(captures.has(1)).toBe(true)
  await pathPointer(path, 'pointermove', 160)
  expect(text.scrollLeft).toBe(540)
  expect(path.hasAttribute('data-dragging')).toBe(true)
  await pathPointer(path, 'pointermove', 40)
  expect(text.scrollLeft).toBe(600)
  await pathPointer(path, 'pointerup', 40)
  expect(captures.size).toBe(0)
  expect(path.hasAttribute('data-dragging')).toBe(false)
  await act(async () => {
    path.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
    await new Promise(resolve => setTimeout(resolve, 240))
  })
  expect(copies).toEqual([])
  expect(external).toEqual([])
  await pathPointer(path, 'pointerdown', 100)
  await pathPointer(path, 'pointerup', 100)
  await act(async () => { path.click(); await new Promise(resolve => setTimeout(resolve, 240)) })
  expect(copies).toEqual([firstPath])
  await pathPointer(path, 'pointerdown', 100, { metaKey: true })
  await pathPointer(path, 'pointerup', 100, { metaKey: true })
  await act(async () => { path.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true })); await Bun.sleep(20) })
  expect(external).toEqual([{ path: firstPath, target: 'default' }])
})

test('Shift-drag preserves native path selection and selected-text copying', async () => {
  const layout = mockPathLayout()
  const { pane } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const path = tree.container.querySelector<HTMLElement>('.file-pane-path')!
  const text = path.querySelector<HTMLElement>('.file-pane-path-text')!
  await layout(text, 180, 780)
  expect((await pathPointer(path, 'pointerdown', 100, { shiftKey: true })).defaultPrevented).toBe(false)
  expect((await pathPointer(path, 'pointermove', 160, { shiftKey: true })).defaultPrevented).toBe(false)
  expect(text.scrollLeft).toBe(600)
  expect(path.hasAttribute('data-dragging')).toBe(false)
  const range = document.createRange()
  const folder = path.querySelector('.file-pane-folder')!.firstChild!
  range.setStart(folder, 0)
  range.setEnd(folder, 8)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  releases.push(() => selection.removeAllRanges())
  let copied = ''
  const event = new Event('copy', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { setData: (_type: string, value: string) => { copied = value } } })
  await act(async () => { path.dispatchEvent(event) })
  expect(event.defaultPrevented).toBe(true)
  expect(copied).toBe(folder.textContent!.slice(0, 8))
})

test('header path keyboard scrolling and resizing preserve the chosen reading position', async () => {
  const layout = mockPathLayout()
  const { pane } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const path = tree.container.querySelector<HTMLElement>('.file-pane-path')!
  const text = path.querySelector<HTMLElement>('.file-pane-path-text')!
  const resize = await layout(text, 180, 780)
  const key = async (value: string) => {
    const event = new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })
    await act(async () => { path.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
  }
  await key('ArrowLeft')
  expect(text.scrollLeft).toBe(552)
  await key('ArrowRight')
  expect(text.scrollLeft).toBe(600)
  await key('Home')
  expect(text.scrollLeft).toBe(0)
  await resize(300)
  expect(text.scrollLeft).toBe(0)
  await key('End')
  expect(text.scrollLeft).toBe(480)
  await resize(200)
  expect(text.scrollLeft).toBe(580)
  await resize(1000)
  expect(text.scrollLeft).toBe(0)
  expect(path.hasAttribute('data-scrollable')).toBe(false)
  expect((await pathPointer(path, 'pointerdown', 100)).defaultPrevented).toBe(false)
})

test('image decode errors reject a corrupt initial file and retain a good image during a corrupt live update', async () => {
  const { pane, sessionId, imagePath, imageBytes, service, toasts } = setup()
  const tree = await harness.mount(pane())
  const signalImage = async (event: 'load' | 'error') => {
    const image = await staged(tree.container, '.file-pane-staging.file-pane-image img')
    expect(image).not.toBeNull()
    // Happy DOM cannot decode pixels. These are Chromium's real element events;
    // file preparation, revisions and retained bytes use the actual host service.
    await act(async () => { image!.dispatchEvent(new Event(event)) })
    await settle()
  }
  await click(tree.container, 'Open broken.png')
  await signalImage('error')
  expect(tree.container.querySelector('.file-pane')).toBeNull()
  expect(toasts).toEqual(['Could not open this file'])

  await click(tree.container, 'Open image.png')
  await signalImage('load')
  const goodImage = tree.container.querySelector('.file-pane-image:not(.file-pane-staging) img')!
  expect(goodImage).not.toBeNull()
  const id = getFilePaneSession(sessionId).file!.id
  writeFileSync(imagePath, Buffer.alloc(0))
  await act(async () => { await service.refresh(id) })
  await signalImage('error')
  expect(tree.container.querySelector('.file-pane-image:not(.file-pane-staging) img') === goodImage).toBe(true)
  expect(tree.container.querySelector('.file-pane-note')?.textContent).toBe('Could not update this file. Showing the last version.')

  writeFileSync(imagePath, imageBytes)
  await act(async () => { await service.refresh(id) })
  await signalImage('load')
  expect(tree.container.querySelector('.file-pane-note')).toBeNull()
  expect(tree.container.querySelector('.file-pane-image:not(.file-pane-staging) img')).not.toBeNull()
})


test('capturing a Markdown file hidden behind real full output retains its semantic bookmark', async () => {
  const { pane, sessionId } = setup(true)
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const leafId = tree.container.querySelector<HTMLElement>('.file-pane-markdown:not(.file-pane-staging) [data-markdown-unit]')!.dataset.markdownUnit!
  const bookmark = { x: 0, y: 180, markdown: { leafId, offset: 12 } }
  rememberFilePaneScroll(sessionId, bookmark)
  const output = [...tree.container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.startsWith('Open full output'))!
  expect(output).toBeDefined()
  await act(async () => { output.click() })
  expect(tree.container.querySelector('.file-pane')?.closest<HTMLElement>('.subagent-slot-content')?.hidden).toBe(true)
  await act(async () => { await captureFilePaneScroll(sessionId) })
  // No layout is supplied here. A hidden node must preserve its known bookmark,
  // while the native gate separately checks capture and restoration on screen.
  expect(getFilePaneSession(sessionId).scroll).toEqual(bookmark)
})


test('Escape dismisses the header file menu without closing its pane, while Escape in the page still closes it', async () => {
  const { pane, sessionId, firstPath } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const body = tree.container.querySelector<HTMLElement>('.file-pane-markdown:not(.file-pane-staging)')!
  const path = tree.container.querySelector<HTMLElement>('.file-pane-path')!
  path.focus()
  await act(async () => { path.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 100 })) })
  await settle()
  const menu = tree.container.querySelector<HTMLElement>('[role="menu"][aria-label="File actions for notes.md"]')!
  expect(menu).not.toBeNull()
  expect(menu.textContent).toContain('Copy')
  expect(menu.textContent).toContain('Open in')
  expect(menu.contains(document.activeElement)).toBe(true)
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
  expect(tree.container.querySelector('[role="menu"][aria-label="File actions for notes.md"]')).toBeNull()
  expect(getFilePaneSession(sessionId).open).toBe(true)
  expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(firstPath)
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)') === body).toBe(true)
  body.focus()
  await act(async () => { body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
  expect(getFilePaneSession(sessionId).visible).toBeNull()
  expect(getFilePaneSession(sessionId).open).toBe(true)
})


test('a committed revision remains paintable when a newer update arrives before its commit reply', async () => {
  const { pane, sessionId, firstPath, service, pauseNextCommit } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const id = getFilePaneSession(sessionId).file!.id
  const intermediate = pauseNextCommit()
  const newer = pauseNextCommit(true)
  try {
    writeFileSync(firstPath, '# Intermediate committed version')
    await act(async () => { await service.refresh(id) })
    await act(async () => { await intermediate.reached })
    const committedRevision = getFilePaneSession(sessionId).file!.revision
    const intermediateBody = tree.container.querySelector('.file-pane-staging.file-pane-markdown')!
    writeFileSync(firstPath, '# Newest staged version')
    await act(async () => { await service.refresh(id) })
    const newestRevision = getFilePaneSession(sessionId).file!.revision
    expect(newestRevision).toBeGreaterThan(committedRevision)
    expect(tree.container.querySelector('.file-pane-staging.file-pane-markdown') === intermediateBody).toBe(true)
    await act(async () => { intermediate.resume() })
    await settle()
    await act(async () => { await newer.reached })
    const state = getFilePaneSession(sessionId)
    expect(state.file?.revision).toBe(newestRevision)
    expect(state.committedFile?.revision).toBe(committedRevision)
    expect(service.descriptor(id, state.committedFile!.revision)).not.toBeNull()
    expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)') === intermediateBody).toBe(true)
    expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Intermediate committed version')
  } finally {
    intermediate.resume(); newer.resume()
    await settle()
  }
})


test.each(['scroll restoration', 'commit reply'] as const)('Reload escapes a pending HTML %s and ignores its late completion', async pendingStep => {
  const { pane, sessionId, brokenPath, service, pauseNextCommit } = setup()
  writeFileSync(brokenPath, '<!doctype html><h1>Original page</h1>')
  const tree = await harness.mount(pane())
  const loadCandidate = async () => {
    const frame = await staged(tree.container, 'iframe.file-pane-staging')
    expect(frame).not.toBeNull()
    await act(async () => { frame!.dispatchEvent(new Event('load')) })
    await settle()
    return frame
  }
  await act(async () => { await requestOpenFile(sessionId, brokenPath) })
  await settle()
  await loadCandidate()
  const original = getFilePaneSession(sessionId).committedFile!
  let resume!: () => void
  let reached!: Promise<void>
  if (pendingStep === 'commit reply') {
    const gate = pauseNextCommit()
    resume = gate.resume
    reached = gate.reached
  } else {
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { resume = resolve })
    reached = new Promise<void>(resolve => { entered = resolve })
    const restore = window.catcode.restoreFilePreviewScroll
    let first = true
    window.catcode.restoreFilePreviewScroll = async (...args) => {
      if (first) { first = false; entered(); await waiting }
      await restore(...args)
    }
  }
  try {
    writeFileSync(brokenPath, '<!doctype html><h1>Updated page</h1>')
    await act(async () => { await service.refresh(original.id) })
    const blocked = await loadCandidate()
    await reached
    await click(tree.container, 'Reload')
    const replacement = await loadCandidate()
    const current = getFilePaneSession(sessionId).committedFile!
    expect(replacement !== blocked).toBe(true)
    expect(tree.container.querySelector('iframe:not(.file-pane-staging)') === replacement).toBe(true)
    expect(await (await service.respond(new Request(current.url))).text()).toContain('Updated page')
    await act(async () => { resume() })
    await settle()
    expect(getFilePaneSession(sessionId).committedFile?.revision).toBe(current.revision)
    expect(tree.container.querySelector('iframe:not(.file-pane-staging)') === replacement).toBe(true)
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
  } finally { await act(async () => { resume() }); await settle() }
})

test('an HTML scroll-restoration rejection does not prevent the new page from painting', async () => {
  const { pane, sessionId, brokenPath, service } = setup()
  writeFileSync(brokenPath, '<!doctype html><h1>Original page</h1>')
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, brokenPath) })
  await settle()
  await paintLocalFrame(tree.container)
  const original = getFilePaneSession(sessionId).committedFile!
  window.catcode.restoreFilePreviewScroll = async () => { throw new Error('Scroll restoration unavailable') }
  writeFileSync(brokenPath, '<!doctype html><h1>Updated page</h1>')
  await act(async () => { await service.refresh(original.id) })
  await paintLocalFrame(tree.container)
  const current = getFilePaneSession(sessionId).committedFile!
  expect(await (await service.respond(new Request(current.url))).text()).toContain('Updated page')
})

test('Reload reports an unavailable preview instead of silently leaving the old page', async () => {
  const { pane, sessionId, service } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  service.release(getFilePaneSession(sessionId).file!.id)
  await click(tree.container, 'Reload')
  expect(tree.container.querySelector('.file-pane-note')?.textContent).toBe('Could not update this file. Showing the last version.')
})

test('a delayed successful update cannot replace a newer different-file navigation', async () => {
  const deadline = performance.now() + 3000
  const { pane, sessionId, firstPath, secondPath, service, pauseNextCommit } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  await paintedMarkdown(tree.container, sessionId, firstPath, deadline)
  const id = getFilePaneSession(sessionId).file!.id
  const delayed = pauseNextCommit()
  try {
    writeFileSync(firstPath, '# Delayed earlier file')
    await act(async () => { await service.refresh(id) })
    await probeState(() => delayed.hasReached, 'delayed earlier-file commit', deadline)
    await click(tree.container, 'Open second.markdown')
    await paintedMarkdown(tree.container, sessionId, secondPath, deadline)
    const newerBody = tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')!
    await act(async () => { delayed.resume() })
    await settle()
    expect(getFilePaneSession(sessionId).file?.path).toBe(secondPath)
    expect(getFilePaneSession(sessionId).committedFile?.path).toBe(secondPath)
    expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)') === newerBody).toBe(true)
  } finally { delayed.cancel(); await settle() }
})

test('a delayed successful update cannot reopen a closed pane', async () => {
  const { pane, sessionId, firstPath, service, pauseNextCommit } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const id = getFilePaneSession(sessionId).file!.id
  const delayed = pauseNextCommit()
  try {
    writeFileSync(firstPath, '# Delayed closed file')
    await act(async () => { await service.refresh(id) })
    await act(async () => { await delayed.reached })
    await click(tree.container, 'Close file')
    await act(async () => { delayed.resume() })
    await settle()
    expect(getFilePaneSession(sessionId).visible).toBeNull()
    expect(getFilePaneSession(sessionId).open).toBe(true)
    expect(getFilePaneSession(sessionId).file?.id).toBe(id)
    expect(service.has(id)).toBe(true)
  } finally { delayed.resume(); await settle() }
})


function localServer(port = 0) {
  const requests: Array<{ method: string; path: string }> = []
  const server = Bun.serve({ hostname: '127.0.0.1', port,
    fetch(request) {
      const path = new URL(request.url).pathname
      requests.push({ method: request.method, path })
      return new NativeResponse(path === '/' ? '<!doctype html><title>Local root</title><h1>Local app</h1>' : 'Client-only route',
        { status: path === '/' ? 200 : 404, headers: { 'Content-Type': 'text/html' } })
    },
  })
  return { server, requests, url: server.url.href }
}
async function paintLocalFrame(root: ParentNode) {
  const iframe = (await staged<HTMLIFrameElement>(root, 'iframe.file-pane-staging'))!
  expect(iframe).not.toBeNull()
  await act(async () => { iframe.dispatchEvent(new Event('load')) })
  await settle()
  expect(root.querySelector('iframe.file-pane-content:not(.file-pane-staging)') === iframe).toBe(true)
  return iframe
}

test('a reply click preflights real HTTP and unifies SPA route receipts with file history without reloading the live frame', async () => {
  const web = localServer()
  try {
    const { pane, sessionId, localhost, captures, pauseNextCapture, external } = setup(false, { url: web.url })
    const tree = await harness.mount(pane())
    await click(tree.container, `Open ${web.url}`)
    const frame = await paintLocalFrame(tree.container)
    const initial = getFilePaneSession(sessionId).file!
    expect(web.requests.some(request => request.method === 'HEAD' && request.path === '/')).toBe(true)
    expect(frame.name).toBe(initial.frameName!)
    expect(frame.src).toBe(initial.url)
    expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(web.url)
    const client = `${web.url}client-only`
    await act(async () => { localhost.route(initial.id, client, { x: 0, y: 140 }, { view: 'client' }) })
    expect(tree.container.querySelector('.file-pane-path')?.getAttribute('title')).toBe(client)
    expect(tree.container.querySelector('iframe.file-pane-content:not(.file-pane-staging)') === frame).toBe(true)
    expect(frame.src).toBe(initial.url)
    expect(getFilePaneSession(sessionId).history[0]?.scroll).toEqual({ x: 0, y: 140 })
    const replacement = `${web.url}replacement`
    await act(async () => { localhost.route(initial.id, replacement, { x: 0, y: 280 }, { view: 'replacement' }, true) })
    expect(getFilePaneSession(sessionId).history).toHaveLength(1)
    await click(tree.container, 'Back')
    expect(getFilePaneSession(sessionId).file?.path).toBe(web.url)
    expect(tree.container.querySelector('iframe.file-pane-content:not(.file-pane-staging)') === frame).toBe(true)
    await click(tree.container, 'Forward')
    expect(getFilePaneSession(sessionId).file?.path).toBe(replacement)
    await click(tree.container, 'Choose an app')
    const menu = document.querySelector('[role="menu"][aria-label="Open file in"]')!
    expect(menu.textContent).toContain('Google Chrome')
    expect(menu.textContent).toContain('Safari')
    expect(menu.textContent).not.toContain('Finder')
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    const resumeCapture = pauseNextCapture()
    releases.push(resumeCapture)
    const previousCaptures = captures.length
    await click(tree.container, 'Open ./notes.md:12')
    await probeState(() => captures.length > previousCaptures, 'outgoing localhost capture')
    expect(getFilePaneSession(sessionId).file?.kind).toBe('localhost')
    expect(frame.isConnected).toBe(true)
    await act(async () => { resumeCapture() })
    await settle()
    expect(getFilePaneSession(sessionId).file?.kind).toBe('markdown')
    const localLink = [...tree.container.querySelectorAll<HTMLButtonElement>('.file-pane-markdown-link')].find(link => link.textContent === 'Local app')!
    await act(async () => { localLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })) })
    await settle()
    expect(external.at(-1)).toEqual({ path: web.url, target: 'chrome' })
    expect(getFilePaneSession(sessionId).file?.kind).toBe('markdown')
    expect(captures.some(capture => capture.id === initial.id && capture.connected)).toBe(true)
    await click(tree.container, 'Back')
    const restored = getFilePaneSession(sessionId).file!
    expect(restored.path).toBe(replacement)
    expect(restored.url).toBe(web.url)
    expect(web.requests.at(-1)?.path).toBe('/')
    await paintLocalFrame(tree.container)
  } finally { await web.server.stop(true) }
})

test('an unavailable real HTTP address reports its host and never opens an empty pane', async () => {
  const web = localServer()
  await web.server.stop(true)
  const { pane, toasts } = setup(false, { url: web.url })
  const tree = await harness.mount(pane())
  await click(tree.container, `Open ${web.url}`)
  expect(tree.container.querySelector('.file-pane')).toBeNull()
  expect(toasts).toEqual([`Nothing is running at 127.0.0.1:${new URL(web.url).port}`])
})

test('server stop preserves the current frame, recovery stages a new revision, and departure uses the host-private URL', async () => {
  let web = localServer()
  try {
    const { pane, sessionId, localhost, external } = setup(false, { url: web.url })
    const tree = await harness.mount(pane())
    await click(tree.container, `Open ${web.url}`)
    const old = await paintLocalFrame(tree.container)
    const id = getFilePaneSession(sessionId).file!.id
    const port = web.server.port!
    await click(tree.container, 'Open broken.png')
    await web.server.stop(true)
    await act(async () => { await localhost.refresh(id) })
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
    await dispatchStaged(tree.container, '.file-pane-staging.file-pane-image img', 'error')
    await settle()
    expect(tree.container.querySelector('.file-pane-note')?.textContent).toBe('The server stopped. Showing the last version.')
    expect(tree.container.querySelector('iframe.file-pane-content:not(.file-pane-staging)') === old).toBe(true)
    web = localServer(port)
    await act(async () => { await localhost.refresh(id) })
    expect(tree.container.querySelectorAll('iframe')).toHaveLength(2)
    const recovered = await paintLocalFrame(tree.container)
    expect(recovered === old).toBe(false)
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
    const blocked = 'https://example.com/sign-in?return=private-route'
    await act(async () => { localhost.leave(id, blocked) })
    expect(tree.container.querySelector('.file-pane-note')?.textContent).toContain('This page wants to open example.com')
    expect(tree.container.querySelector('.file-pane-note')?.textContent).not.toContain('private-route')
    const open = [...tree.container.querySelectorAll<HTMLButtonElement>('.file-pane-note-action')][0]!
    await act(async () => { open.click() })
    expect(external.at(-1)).toEqual({ path: blocked, target: 'chrome' })
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
    expect(tree.container.querySelector('iframe.file-pane-content:not(.file-pane-staging)') === recovered).toBe(true)
  } finally { await web.server.stop(true) }
})

for (const [note, text] of [
  ['browser-required', 'This page needs a browser to continue.'],
  ['frame-blocked', 'Part of this page can only show in a browser.'],
] as const) test(`${note} reuses the note action to open the displayed page in the selected browser without replay`, async () => {
  const web = localServer()
  try {
    const { pane, sessionId, localhost, external } = setup(false, { url: web.url })
    const tree = await harness.mount(pane())
    await click(tree.container, `Open ${web.url}`)
    const frame = await paintLocalFrame(tree.container)
    const initial = getFilePaneSession(sessionId).file!
    const displayed = `${web.url}displayed-route`
    await act(async () => { localhost.route(initial.id, displayed, { x: 0, y: 0 }, null) })
    await act(async () => { localhost.browserNote(initial.id, initial.revision, note) })
    expect(tree.container.querySelectorAll('.file-pane-note')).toHaveLength(1)
    expect(tree.container.querySelector('.file-pane-note span')?.textContent).toBe(text)
    const action = tree.container.querySelector<HTMLButtonElement>('.file-pane-note-action')!
    expect(action.textContent).toBe('Open in Google Chrome')
    const requests = web.requests.length
    await act(async () => { action.click() })
    expect(external).toEqual([{ path: displayed, target: 'chrome' }])
    expect(web.requests).toHaveLength(requests)
    expect(localhost.blockedUrl(initial.id)).toBeNull()
    expect(tree.container.querySelector('iframe.file-pane-content:not(.file-pane-staging)')).toBe(frame)
    await click(tree.container, 'Choose an app')
    const safari = [...document.querySelectorAll<HTMLButtonElement>('.file-pane-app-row')].find(button => button.textContent === 'Safari')!
    await act(async () => { safari.click() })
    expect(action.textContent).toBe('Open in Safari')
    await act(async () => { action.click() })
    expect(external.at(-1)).toEqual({ path: displayed, target: 'safari' })
    expect(web.requests).toHaveLength(requests)
    await click(tree.container, 'Reload')
    await paintLocalFrame(tree.container)
    expect(tree.container.querySelectorAll('.file-pane-note')).toHaveLength(1)
    expect(tree.container.querySelector('.file-pane-note span')?.textContent).toBe(text)
    const current = getFilePaneSession(sessionId).file!
    expect(localhost.browserNote(current.id, current.revision, note)).toBe(false)
    await act(async () => { localhost.route(initial.id, `${web.url}another-page`, { x: 0, y: 0 }, null) })
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
  } finally { await web.server.stop(true) }
})

test('browser notes from the still-painted page survive a rejected candidate without appearing on that candidate', async () => {
  const web = localServer()
  try {
    const { pane, sessionId, localhost } = setup(false, { url: web.url })
    const tree = await harness.mount(pane())
    await click(tree.container, `Open ${web.url}`)
    await paintLocalFrame(tree.container)
    const initial = getFilePaneSession(sessionId).file!
    await click(tree.container, 'Open broken.png')
    await act(async () => { localhost.browserNote(initial.id, initial.revision, 'browser-required') })
    expect(tree.container.querySelector('.file-pane-note')).toBeNull()
    await dispatchStaged(tree.container, '.file-pane-staging.file-pane-image img', 'error')
    await settle()
    expect(tree.container.querySelector('.file-pane-note span')?.textContent).toBe('This page needs a browser to continue.')
    expect(getFilePaneSession(sessionId).file?.path).toBe(web.url)
  } finally { await web.server.stop(true) }
})

test('returning to an offline session waits for its frozen host descriptor before creating an iframe', async () => {
  const web = localServer()
  const snapshots = new Map<string, LocalhostFrozenPayload>()
  try {
    const snapshot = { id: randomUUID(), html: await (await nativeFetch(web.url)).text(), resources: new Map() }
    snapshots.set(snapshot.id, snapshot)
    const { pane, sessionId, otherSession } = setup(false, { url: web.url, snapshots })
    const tree = await harness.mount(pane())
    await click(tree.container, `Open ${web.url}`)
    await paintLocalFrame(tree.container)
    await act(async () => { await captureFilePaneScroll(sessionId) })
    await tree.render(pane(otherSession))
    await web.server.stop(true)
    await tree.render(pane())
    await settle()
    const file = getFilePaneSession(sessionId).file!
    expect(file.serverStopped).toBe(true)
    expect(file.path).toBe(web.url)
    expect(file.url.startsWith('cat-preview:')).toBe(true)
    expect([...tree.container.querySelectorAll<HTMLIFrameElement>('iframe')].every(frame => frame.src.startsWith('cat-preview:'))).toBe(true)
    await paintLocalFrame(tree.container)
    expect(tree.container.querySelector('.file-pane-note')?.textContent).toBe('The server stopped. Showing the last version.')
  } finally { await web.server.stop(true) }
})


test.each([false, true])('overlapping canonical file opens keep the winning capability after a stale reply (close between requests: %s)', async closeBetween => {
  const { pane, sessionId, service } = setup()
  const tree = await harness.mount(pane())
  const prepare = window.catcode.prepareFilePreview.bind(window.catcode)
  const replies: Array<{ id: string; resume: () => void }> = []
  window.catcode.prepareFilePreview = async (...args) => {
    const descriptor = await prepare(...args)
    await new Promise<void>(resolve => { replies.push({ id: descriptor.ok ? descriptor.descriptor.id : 'refused', resume: resolve }) })
    return descriptor
  }
  await click(tree.container, 'Open ./notes.md:12')
  if (closeBetween) await act(async () => { closeFilePane(sessionId) })
  await click(tree.container, 'Open ./notes.md:12')
  expect(replies).toHaveLength(2)
  expect(replies[0]!.id).toBe(replies[1]!.id)
  await act(async () => { replies[0]!.resume() })
  await act(async () => { replies[1]!.resume() })
  await settle()
  expect(getFilePaneSession(sessionId).open).toBe(true)
  expect(service.has(replies[1]!.id)).toBe(true)
  expect(tree.container.querySelector('.file-pane-markdown:not(.file-pane-staging)')?.textContent).toContain('Actual disk notes')
})

test('old painted page polling keeps the new target at its intended scroll and preserves outgoing history', async () => {
  const { pane, sessionId, firstPath, brokenPath } = setup()
  const nextPath = join(firstPath, '..', 'other.html')
  writeFileSync(brokenPath, '<!doctype html><p>First page</p>')
  writeFileSync(nextPath, '<!doctype html><p>Second page</p>')
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open broken.html')
  await paintLocalFrame(tree.container)
  const first = getFilePaneSession(sessionId).file!
  await window.catcode.restoreFilePreviewScroll(first.id, first.revision, { x: 0, y: 500 })
  await act(async () => { await requestOpenFile(sessionId, nextPath) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
  await paintLocalFrame(tree.container)
  expect(getFilePaneSession(sessionId).file?.path).toBe(nextPath)
  expect(getFilePaneSession(sessionId).scroll.y).toBe(0)
  await click(tree.container, 'Back')
  await paintLocalFrame(tree.container)
  expect(getFilePaneSession(sessionId).scroll.y).toBe(500)
})

test('a delayed application choice for one type cannot overwrite the newly displayed type', async () => {
  const { pane } = setup()
  const tree = await harness.mount(pane())
  await click(tree.container, 'Open ./notes.md:12')
  const choose = window.catcode.chooseFilePreviewApplication.bind(window.catcode)
  let resume!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve })
  window.catcode.chooseFilePreviewApplication = async (...args) => { await waiting; return choose(...args) }
  await click(tree.container, 'Choose an app')
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(node => node.textContent?.includes('Visual Studio Code'))!
  expect(option).not.toBeUndefined()
  await act(async () => { option.click() })
  await click(tree.container, 'Open image.png')
  await dispatchStaged(tree.container, '.file-pane-staging.file-pane-image img', 'load')
  await settle()
  expect(tree.container.querySelector('.file-pane-open-app')?.getAttribute('title')).toBe('Open in Default application')
  await act(async () => { resume() })
  await settle()
  expect(tree.container.querySelector('.file-pane-open-app .external-app-icon')?.getAttribute('data-app-target')).toBe('default')
  expect(tree.container.querySelector('.file-pane-open-app')?.getAttribute('title')).toBe('Open in Default application')
})


test('late actual localhost refresh events and replies cannot downgrade the newer admitted revision', async () => {
  const web = localServer()
  let resume!: () => void
  const waiting = new Promise<void>(resolve => { resume = resolve })
  try {
    const { pane, sessionId, otherSession, localhost } = setup(false, { url: web.url })
    const tree = await harness.mount(pane())
    await click(tree.container, `Open ${web.url}`)
    await paintLocalFrame(tree.container)
    const id = getFilePaneSession(sessionId).file!.id
    await tree.render(pane(otherSession))
    const refresh = window.catcode.refreshFilePreview.bind(window.catcode)
    const subscribe = window.catcode.subscribeFilePreview.bind(window.catcode)
    let reached!: () => void
    const reachedRefresh = new Promise<void>(resolve => { reached = resolve })
    let deliverOlderEvent: (() => void) | null = null
    window.catcode.subscribeFilePreview = listener => subscribe(event => {
      if (event.kind === 'updated' && !deliverOlderEvent) { deliverOlderEvent = () => listener(event); return }
      listener(event)
    })
    window.catcode.refreshFilePreview = async previewId => {
      const descriptor = await refresh(previewId)
      reached()
      await waiting
      return descriptor
    }
    await tree.render(pane())
    await act(async () => { await reachedRefresh })
    await act(async () => { await localhost.refresh(id) })
    const newest = getFilePaneSession(sessionId).file!
    expect(localhost.descriptor(id, newest.revision)).not.toBeNull()
    await act(async () => { deliverOlderEvent!() })
    expect(getFilePaneSession(sessionId).file?.revision).toBe(newest.revision)
    await act(async () => { resume() })
    await settle()
    expect(getFilePaneSession(sessionId).file?.revision).toBe(newest.revision)
    const frame = await paintLocalFrame(tree.container)
    expect(tree.container.querySelector('iframe.file-pane-content:not(.file-pane-staging)')).toBe(frame)
    expect(tree.container.querySelector('.file-pane-staging')).toBeNull()
  } finally { await act(async () => { resume() }); await web.server.stop(true) }
})

test('a text file retains its mounted search through updates, re-jumps a repeated citation, and remembers its position after close', async () => {
  const { pane, firstPath, sessionId, service } = setup()
  const path = join(dirname(firstPath), 'source.ts')
  writeFileSync(path, Array.from({ length: 600 }, (_, index) => `const value${index + 1} = ${index + 1}`).join('\n'))
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, `${path}:300`) })
  await settle()
  const source = tree.container.querySelector<HTMLElement>('[aria-label="File contents"]')!
  expect(source).not.toBeNull()
  Object.defineProperties(source, { clientHeight: { configurable: true, value: 200 }, scrollHeight: { configurable: true, value: 12000 } })
  expect(source.scrollTop).toBe(5980)
  await act(async () => { source.scrollTop = 100; source.dispatchEvent(new Event('scroll')) })
  await act(async () => { await requestOpenFile(sessionId, `${path}:300`) })
  expect(source.scrollTop).toBe(5980)
  const input = tree.container.querySelector<HTMLInputElement>('[aria-label="Search file"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'value')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const replacement = Array.from({ length: 601 }, (_, index) => `const value${index + 1} = ${index + 1}`).join('\n')
  writeFileSync(path, replacement)
  await act(async () => { await service.refresh(getFilePaneSession(sessionId).file!.id) })
  // A watcher can already be reading. The service queues a busy refresh and
  // returns before that update paints. Keep the search assertion independent.
  await probeState(() => getFilePaneSession(sessionId).committedFile?.text === replacement, 'updated source text')
  expect(tree.container.querySelector('[aria-label="Search file"]')).toBe(input)
  expect(input.value).toBe('value')
  expect(tree.container.textContent).toContain('1/601')
  await act(async () => { source.scrollTop = 400; source.dispatchEvent(new Event('scroll')) })
  await act(async () => { closeFilePane(sessionId) })
  expect([...getFilePaneSession(sessionId).opened.values()].find(file => file.path === path)?.scroll.topLine).toBe(21)
  await act(async () => { await requestOpenFile(sessionId, path) })
  await settle()
  expect(tree.container.querySelector<HTMLElement>('[aria-label="File contents"]')!.scrollTop).toBe(400)
})

test.each([false, true])('viewer readiness and late failure respect focus ownership (focus moved: %s)', async moved => {
  const { pane, sessionId, firstPath, imagePath, badImagePath } = setup()
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, firstPath) })
  await settle()
  const composer = tree.container.querySelector<HTMLInputElement>('[aria-label="Composer"]')!
  composer.focus()
  await act(async () => { await requestOpenFile(sessionId, imagePath, { focus: 'viewer' }) })
  expect(document.activeElement).toBe(composer)
  await dispatchStaged(tree.container, '.file-pane-staging img', 'load')
  await settle()
  expect(document.activeElement).toBe(tree.container.querySelector('.file-pane-image:not(.file-pane-staging)'))
  composer.focus()
  await act(async () => { await requestOpenFile(sessionId, badImagePath, { focus: 'viewer' }) })
  const outside = document.createElement('button')
  outside.textContent = 'Other control'
  tree.container.append(outside)
  if (moved) outside.focus()
  await dispatchStaged(tree.container, '.file-pane-staging img', 'error')
  await settle()
  expect(getFilePaneSession(sessionId).committedFile?.path).toBe(imagePath)
  expect(document.activeElement === (moved ? outside : tree.container.querySelector('.file-pane-header [aria-label="Files"]'))).toBe(true)
})

test('switching a large log window and citing its start retains the new live capability until it paints', async () => {
  const { pane, firstPath, sessionId, service } = setup()
  const path = join(dirname(firstPath), 'server.log')
  writeFileSync(path, 'record\n'.repeat(400000))
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, path) })
  await settle()
  const tail = getFilePaneSession(sessionId).committedFile!
  expect(tail.textWindow?.side).toBe('end')
  const windowAction = () => tree.container.querySelector<HTMLButtonElement>('.file-pane-text:not(.file-pane-staging) .tool-output-toolbar button[aria-label^="Show "]')
  expect(windowAction()).not.toBeNull()
  expect(windowAction()!.textContent).toBe('Start')
  expect(windowAction()!.title).toContain('Showing the last')
  expect(windowAction()!.title).toContain(`${tail.textWindow!.shownBytes.toLocaleString('en-US')} of 2,800,000 bytes`)
  expect(windowAction()!.getAttribute('aria-description')).toContain('Search and Copy use only this window.')
  expect(tree.container.querySelector('.file-pane-text:not(.file-pane-staging) .file-pane-note')).toBeNull()
  await act(async () => { await requestOpenFile(sessionId, path, { textWindow: 'start' }) })
  const start = getFilePaneSession(sessionId).file!
  expect(start.id).not.toBe(tail.id)
  expect(start.textWindow?.side).toBe('start')
  expect(service.has(start.id)).toBe(true)
  expect(service.has(tail.id)).toBe(true)
  await settle()
  expect(getFilePaneSession(sessionId).committedFile?.id).toBe(start.id)
  expect(windowAction()!.textContent).toBe('End')
  expect(windowAction()!.title).toContain('Showing the first')
  await act(async () => { windowAction()!.click() })
  await settle()
  const secondTail = getFilePaneSession(sessionId).committedFile!
  expect(secondTail.textWindow?.side).toBe('end')
  await act(async () => { await requestOpenFile(sessionId, `${path}:2`) })
  const cited = getFilePaneSession(sessionId).file!
  expect(cited.textWindow?.side).toBe('start')
  expect(service.has(cited.id)).toBe(true)
  await settle()
  expect(getFilePaneSession(sessionId).committedFile?.id).toBe(cited.id)
  expect(getFilePaneSession(sessionId).lineTarget?.line).toBe(2)
})

test('a slow document candidate keeps the painted file header and app choice until its first useful paint', async () => {
  const { pane, sessionId, firstPath, imagePath, external } = setup()
  const lookups: string[] = []
  let releaseLookup!: () => void
  const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve })
  releases.push(releaseLookup)
  const list = window.catcode.getFilePreviewApplications
  window.catcode.getFilePreviewApplications = async (id, path) => {
    lookups.push(path)
    if (path === imagePath) await lookupGate
    const result = await list(id, path)
    return { ...result, selected: path === firstPath ? 'vscode' : 'default' }
  }
  const tree = await harness.mount(pane())
  const headerPath = () => tree.container.querySelector('.file-pane-path')?.getAttribute('title')
  const defaultApp = () => tree.container.querySelector<HTMLButtonElement>('[aria-label="Open in Default application"]')
  await act(async () => { await requestOpenFile(sessionId, firstPath) })
  await paintedMarkdown(tree.container, sessionId, firstPath)
  await probeState(() => !!tree.container.querySelector('[aria-label="Open in Visual Studio Code"]'), 'Markdown app choice')
  lookups.length = 0
  await act(async () => { await requestOpenFile(sessionId, imagePath) })
  await probeState(() => tree.container.querySelector('.file-pane-note')?.textContent === 'Opening image.png', 'slow image notice')
  expect(headerPath()).toBe(firstPath)
  expect(lookups).toEqual([])
  await click(tree.container, 'Open in Visual Studio Code')
  expect(external.at(-1)).toMatchObject({ path: firstPath, target: 'vscode' })
  await dispatchStaged(tree.container, '.file-pane-staging img', 'load')
  await probeState(() => lookups.length > 0, 'image app lookup')
  expect(headerPath()).toBe(imagePath)
  expect(lookups).toEqual([imagePath])
  expect(tree.container.querySelector('[aria-label="Open in Visual Studio Code"]')).toBeNull()
  expect(defaultApp()?.disabled).toBe(true)
  expect(tree.container.querySelector<HTMLButtonElement>('[aria-label="Choose an app"]')?.disabled).toBe(true)
  releaseLookup()
  await probeState(() => defaultApp()?.disabled === false, 'enabled image app choice')
})

test.each(['commit', 'failure', 'close'] as const)('Opened retains the painted file position while a replacement stages (%s)', async outcome => {
  const { pane, sessionId, brokenPath, imagePath, badImagePath } = setup()
  writeFileSync(brokenPath, '<!doctype html><p>Outgoing page</p>')
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, brokenPath) })
  await settle()
  await paintLocalFrame(tree.container)
  const outgoing = getFilePaneSession(sessionId).committedFile!
  await window.catcode.restoreFilePreviewScroll(outgoing.id, outgoing.revision, { x: 10, y: 500 })
  await act(async () => { await requestOpenFile(sessionId, outcome === 'failure' ? badImagePath : imagePath) })
  const openedPosition = () => [...getFilePaneSession(sessionId).opened.values()].find(file => file.path === brokenPath)?.scroll
  expect(openedPosition()).toMatchObject({ x: 10, y: 500 })
  await window.catcode.restoreFilePreviewScroll(outgoing.id, outgoing.revision, { x: 12, y: 650 })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 280)) })
  expect(openedPosition()).toMatchObject({ x: 12, y: 650 })
  if (outcome === 'close') await act(async () => { closeFilePane(sessionId) })
  else {
    await dispatchStaged(tree.container, '.file-pane-staging img', outcome === 'failure' ? 'error' : 'load')
    await settle()
    if (outcome === 'commit') {
      await click(tree.container, 'Back')
      await paintLocalFrame(tree.container)
      expect(getFilePaneSession(sessionId).scroll).toMatchObject({ x: 12, y: 650 })
    }
    await act(async () => { closeFilePane(sessionId) })
  }
  expect(openedPosition()).toMatchObject({ x: 12, y: 650 })
  await act(async () => { await requestOpenFile(sessionId, brokenPath) })
  await settle()
  if (tree.container.querySelector('iframe.file-pane-staging')) await paintLocalFrame(tree.container)
  const reopened = getFilePaneSession(sessionId).committedFile!
  expect(await window.catcode.readFilePreviewScroll(reopened.id, reopened.revision)).toEqual({ x: 12, y: 650 })
})

test.each(['ts', 'csv'])('text restores its horizontal reading position through file switches and close while a line citation resets it (%s)', async extension => {
  const { pane, firstPath, secondPath, sessionId } = setup()
  const path = join(dirname(firstPath), `wide.${extension}`)
  writeFileSync(path, Array.from({ length: 100 }, (_, index) => `const row${index} = "${'x'.repeat(300)}"`).join('\n'))
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, extension === 'csv' ? `${path}:1` : path) })
  await settle()
  const source = tree.container.querySelector<HTMLElement>('[aria-label="File contents"]')!
  Object.defineProperties(source, { clientHeight: { configurable: true, value: 200 }, scrollHeight: { configurable: true, value: 2000 } })
  await act(async () => { source.scrollLeft = 240; source.scrollTop = 200; source.dispatchEvent(new Event('scroll')) })
  Object.defineProperty(source, 'clientHeight', { configurable: true, value: 0 })
  await act(async () => { source.scrollLeft = 0; source.scrollTop = 0; source.dispatchEvent(new Event('scroll')) })
  expect(getFilePaneSession(sessionId).scroll).toMatchObject({ x: 240, y: 200, topLine: 11 })
  await act(async () => { await requestOpenFile(sessionId, secondPath) })
  await settle()
  await act(async () => { await requestOpenFile(sessionId, path) })
  await settle()
  let restored = tree.container.querySelector<HTMLElement>('[aria-label="File contents"]')!
  expect(restored.scrollLeft).toBe(240)
  expect(restored.scrollTop).toBe(200)
  await act(async () => { closeFilePane(sessionId) })
  await act(async () => { await requestOpenFile(sessionId, path) })
  await settle()
  restored = tree.container.querySelector<HTMLElement>('[aria-label="File contents"]')!
  expect(restored.scrollLeft).toBe(240)
  await act(async () => { await requestOpenFile(sessionId, `${path}:30`) })
  expect(restored.scrollLeft).toBe(0)
  expect(restored.scrollTop).toBe(580)
})

test('text window controls keep decoding warnings, unreachable-line warnings, and empty-file messages visible', async () => {
  const { pane, firstPath, sessionId } = setup()
  const path = join(dirname(firstPath), 'invalid.log')
  const empty = join(dirname(firstPath), 'empty.txt')
  writeFileSync(path, Buffer.concat([Buffer.from([0xff]), Buffer.from('record\n'.repeat(400000))]))
  writeFileSync(empty, '')
  const tree = await harness.mount(pane())
  await act(async () => { await requestOpenFile(sessionId, `${path}:900000`) })
  await settle()
  const source = tree.container.querySelector('.file-pane-text:not(.file-pane-staging)')!
  expect([...source.querySelectorAll('.file-pane-note')].map(note => note.textContent)).toEqual([
    'Some bytes are not valid UTF-8.', 'Line 900000 is outside what is shown.',
  ])
  expect(source.querySelector('[aria-label="Show end"]')?.closest('.tool-output-toolbar')).not.toBeNull()
  await act(async () => { await requestOpenFile(sessionId, empty) })
  await settle()
  expect(tree.container.querySelector('.file-pane-text:not(.file-pane-staging)')?.textContent).toBe('This file is empty.')
})
