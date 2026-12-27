import { expect, test } from 'bun:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserPanePresentation } from './browserPanePresentation.js'
import { BrowserPaneHost, type BrowserPaneViewHooks } from './browserPaneHost.js'
import type { BrowserPaneEvent, BrowserPaneLayout } from '../shared/browserPanePresentation.js'

function fixture(folders: readonly string[] = [], prepareHidden?: () => () => void) {
  let now = 0
  const events: BrowserPaneEvent[] = []
  const native: string[] = []
  const opened: string[] = []
  const errors: unknown[] = []
  const sessions = new Set(['a', 'b'])
  const hooks = new Map<string, BrowserPaneViewHooks>()
  const lookups: string[] = []
  let timer!: () => void
  let capture: () => Promise<string> = async () => 'data:image/png;base64,cGlj'
  const host = new BrowserPaneHost({ folders: () => folders, devOrigin: null, adapter: {
    startup: async () => {}, create: async id => ({
      setHooks: value => { hooks.set(id, value) },
      navigate: async () => {}, back: async options => { native.push(`back:${id}:${options?.ignoreBeforeUnload}`) },
      forward: async () => {}, reload: async () => {}, destroy: () => {}, clearData: async () => {},
      history: () => ({ canGoBack: true, canGoForward: false }),
      getTitle: () => 'Retained page',
      historyEntry: async () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:1',
      restoreHistoryEntry: async (entry, options) => {
        if (entry !== 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:1') throw new Error('This browser history entry is no longer available')
        native.push(`history:${id}:${entry}:${options?.ignoreBeforeUnload}`)
      },
    }),
  } })
  const presentation = new BrowserPanePresentation({ host, hasSession: id => { lookups.push(id); return sessions.has(id) },
    window: () => 'window', publish: event => { events.push(event) }, openExternal: async url => { opened.push(url) },
    now: () => now, schedule: callback => { timer = callback; return () => {} }, onError: error => { errors.push(error) },
    native: { prepareHidden, attach: (_window, view) => { native.push(`attach:${view === host.get('a')?.view ? 'a' : 'b'}`) },
      detach: () => { native.push('detach') }, visible: (view, visible) => { native.push(`visible:${view === host.get('a')?.view ? 'a' : 'b'}:${visible}`) },
      bounds: (_view, rect) => { native.push(`bounds:${rect.x},${rect.y},${rect.width},${rect.height}`) },
      capture: () => capture(),
    },
  })
  const open = async (id: string, target = 'http://localhost:3000/') => { await host.navigate(id, { action: 'navigate', target }); await presentation.onHostChange(host.get(id), id) }
  const layout = (id = 'a', overlay = false): BrowserPaneLayout => ({ appSessionId: id, rect: { x: 10, y: 20, width: 200, height: 100 }, overlay, accent: { r: 100, g: 120, b: 140 } })
  return { host, presentation, open, layout, native, events, opened, errors, sessions, lookups, hooks, advance: (ms: number) => { now += ms; timer() }, expire: () => { now += 1500; timer() }, capture: (value: () => Promise<string>) => { capture = value } }
}

test('navigation review follows the session pane without opening it', async () => {
  const f = fixture()
  const describe = () => f.host.handleRequest('a', { verb: 'browser.describe',
    args: { operation: 'navigate', navigate: { action: 'navigate', target: 'http://localhost:3000/' } } })
  expect(await describe()).toMatchObject({ ok: true, value: { paneAtCheck: 'closed' } })
  expect(f.host.get('a')).toBeUndefined()
  await f.open('a')
  expect(await describe()).toMatchObject({ ok: true, value: { paneAtCheck: 'hidden' } })
  await f.presentation.layout(f.layout())
  expect(await describe()).toMatchObject({ ok: true, value: { paneAtCheck: 'selected' } })
  f.presentation.dispose()
  await f.host.dispose()
})

test('handback validates closed input and session ownership before returning control', async () => {
  const f = fixture()
  await f.open('a')
  f.host.takeOver('a')
  expect((await f.presentation.command({ appSessionId: 'unknown', command: 'handback' })).ok).toBe(false)
  expect((await f.presentation.command({ appSessionId: 'a', command: 'handback', extra: true } as never)).ok).toBe(false)
  expect((await f.presentation.command({ appSessionId: 'b', command: 'handback' })).ok).toBe(false)
  expect(f.host.get('a')!.controller).toBe('user')
  expect(await f.presentation.command({ appSessionId: 'a', command: 'handback' })).toEqual({ ok: true })
  expect(f.host.get('a')!.controller).toBe('agent')
  expect(f.presentation.snapshots()[0]!.controller).toBe('agent')
  f.presentation.dispose()
  await f.host.dispose()
})

test('history restoration accepts only closed commands and opaque native entries', async () => {
  const f = fixture(); await f.open('a')
  const historyEntry = f.presentation.snapshots()[0]!.historyEntry!
  expect(historyEntry).toBe('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:1')
  expect(f.presentation.snapshots()[0]!.title).toBe('Retained page')
  f.host.get('a')!.view.getTitle = () => 'x'.repeat(20_000)
  await f.presentation.onHostChange(f.host.get('a'), 'a')
  expect(f.presentation.snapshots()[0]!.title?.length).toBe(8192)
  for (const input of [
    { appSessionId: 'a', command: 'history' },
    { appSessionId: 'a', command: 'history', historyEntry: 'http://localhost:3000/' },
    { appSessionId: 'a', command: 'history', historyEntry, url: 'http://localhost:4000/' },
    { appSessionId: 'unknown', command: 'history', historyEntry },
  ]) expect((await f.presentation.command(input as never)).ok).toBe(false)
  expect(await f.presentation.command({ appSessionId: 'a', command: 'history', historyEntry })).toEqual({ ok: true })
  expect(f.native).toContain(`history:a:${historyEntry}:true`)
  expect((await f.presentation.command({ appSessionId: 'a', command: 'history', historyEntry: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb:1' })).ok).toBe(false)
  f.presentation.dispose(); await f.host.dispose()
})

test('identical layout heartbeats renew freshness but still fail closed after reports stop and can recover', async () => {
  const f = fixture(); await f.open('a'); await f.open('b')
  f.lookups.length = 0
  await f.presentation.layout(f.layout())
  f.advance(1000)
  await f.presentation.layout(f.layout())
  expect(f.lookups).toEqual(['a', 'a'])
  f.advance(1000)
  expect(f.host.get('a')!.visible).toBe(true)
  f.advance(500)
  expect(f.host.get('a')!.visible).toBe(false)
  await f.presentation.layout(f.layout())
  expect(f.host.get('a')!.visible).toBe(true)
  f.presentation.rendererLost()
  expect(f.host.get('a')!.visible).toBe(false)
  await f.presentation.layout(f.layout())
  expect(f.host.get('a')!.visible).toBe(true)
  f.presentation.dispose(); await f.host.dispose()
})

test('the first document renders in a hidden surface until a live layout claims it', async () => {
  let hidden = 0
  const f = fixture([], () => { hidden++; return () => { hidden-- } })
  await f.presentation.layout(f.layout())
  await f.open('a')
  expect(f.native).not.toContain('attach:a')
  const hooks = f.hooks.get('a')!
  hooks.navigated(true)
  hooks.loaded()
  await f.presentation.layout(f.layout('a', true))
  await f.presentation.onHostChange(f.host.get('a'), 'a')
  expect(f.presentation.snapshots()[0]!.still).toBe('data:image/png;base64,cGlj')
  expect(f.native).not.toContain('attach:a')
  expect(hidden).toBe(1)
  await f.presentation.layout(f.layout())
  expect(hidden).toBe(0)
  expect(f.native.slice(-3)).toEqual(['attach:a', 'bounds:12,22,196,96', 'visible:a:true'])
  await f.open('b')
  expect(hidden).toBe(1)
  expect(f.host.get('a')!.visible).toBe(true)
  expect(f.host.get('b')!.visible).toBe(false)
  f.presentation.dispose()
  expect(hidden).toBe(0)
  await f.host.dispose()
})

test('publishes opening state before layout; only selected view is attached and inset; stale/lost renderer hides all', async () => {
  const f = fixture(); await f.open('a'); await f.open('b')
  expect(f.presentation.snapshots()).toHaveLength(2)
  expect(f.events[0]!.state?.url).toBe('http://localhost:3000/')
  await f.presentation.layout(f.layout())
  expect(f.native).toContain('bounds:12,22,196,96')
  expect(f.host.get('a')!.visible).toBe(true)
  expect(f.host.get('b')!.visible).toBe(false)
  await f.presentation.layout(f.layout('b'))
  expect(f.native).toContain('visible:a:false')
  expect(f.host.get('b')!.visible).toBe(true)
  f.expire()
  expect([...f.host.records.values()].every(record => !record.visible)).toBe(true)
  await f.presentation.layout(f.layout())
  f.presentation.rendererLost()
  expect(f.host.get('a')!.visible).toBe(false)
  f.presentation.dispose(); await f.host.dispose()
})

test('latest presentation keeps agent-use intent when a status update supersedes its projection', async () => {
  const f = fixture(); await f.open('a')
  const record = f.host.get('a')!
  record.agentUseSequence = 42
  const first = f.presentation.onHostChange(record, 'a')
  record.controller = 'user'
  await f.presentation.onHostChange(record, 'a')
  await first
  expect(f.presentation.snapshots()[0]).toMatchObject({ agentUseSequence: 42, controller: 'user' })
  f.presentation.dispose(); await f.host.dispose()
})

test('overlay capture swaps to still; takeover happens before showing live view; stale capture cannot resurrect view', async () => {
  const f = fixture(); await f.open('a'); await f.presentation.layout(f.layout())
  await f.presentation.layout(f.layout('a', true))
  expect(f.presentation.snapshots()[0]!.still).toBe('data:image/png;base64,cGlj')
  expect(f.native.at(-1)).toBe('visible:a:false')
  expect(await f.presentation.command({ appSessionId: 'a', command: 'takeover' })).toEqual({ ok: true })
  expect(f.host.get('a')!.controller).toBe('user')
  await f.presentation.layout(f.layout())
  expect(f.presentation.snapshots()[0]!.still).toBeNull()
  expect(f.native.at(-1)).toBe('visible:a:true')
  let resolve!: (value: string) => void
  f.capture(() => new Promise<string>(done => { resolve = done }))
  const swap = f.presentation.layout(f.layout('a', true))
  f.presentation.rendererLost(); resolve('data:image/png;base64,bGF0ZQ=='); await swap
  expect(f.presentation.snapshots()[0]!.still).toBeNull()
  expect(f.host.get('a')!.visible).toBe(false)
  f.presentation.dispose(); await f.host.dispose()
})

test('same-URL document replacement clears its still until the main page has loaded', async () => {
  const f = fixture(); await f.open('a'); await f.open('b')
  const record = f.host.get('a')!
  const hooks = f.hooks.get('a')!
  const update = () => f.presentation.onHostChange(record, 'a')
  const layout = f.layout('a', true)
  const still = () => f.presentation.snapshots().find(state => state.appSessionId === 'a')!.still
  const original = 'data:image/png;base64,b2xk'
  const replacement = 'data:image/png;base64,bmV3'
  let captures = 0
  f.capture(async () => ++captures === 1 ? original : replacement)
  await f.presentation.layout(f.layout())
  await f.presentation.layout(layout)
  expect(still()).toBe(original)

  hooks.navigated(true)
  await update()
  expect(still()).toBeNull()
  await f.presentation.layout(layout)
  expect(captures).toBe(1)
  expect(f.native.at(-1)).toBe('visible:a:false')
  hooks.loaded()
  await update()
  expect(still()).toBe(replacement)

  hooks.navigated(false)
  f.host.takeOver('a')
  await update()
  await f.open('b', 'http://localhost:3000/other')
  await f.presentation.layout(layout)
  expect(still()).toBe(replacement)
  expect(captures).toBe(2)
  f.presentation.dispose(); await f.host.dispose()
})

test('a superseded capture and rejected status projection leave the current view alone', async () => {
  const f = fixture(); await f.open('a')
  const hooks = f.hooks.get('a')!
  const record = f.host.get('a')!
  const update = () => f.presentation.onHostChange(record, 'a')
  await f.presentation.layout(f.layout())
  let finish!: (still: string) => void
  f.capture(() => new Promise(resolve => { finish = resolve }))
  const oldCapture = f.presentation.layout(f.layout('a', true))
  let reject!: (error: Error) => void
  record.view.historyEntry = () => new Promise((_resolve, fail) => { reject = fail })
  const oldStatus = update()
  await Promise.resolve()
  expect(reject).toBeDefined()

  hooks.navigated(true)
  record.view.historyEntry = async () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa:2'
  await update()
  expect(f.presentation.snapshots()[0]!.still).toBeNull()
  const replacement = 'data:image/png;base64,bmV3'
  f.capture(async () => replacement)
  hooks.loaded()
  await update()
  expect(f.presentation.snapshots()[0]!.still).toBe(replacement)
  finish('data:image/png;base64,b2xk')
  await oldCapture
  expect(f.presentation.snapshots()[0]!.still).toBe(replacement)
  await f.presentation.layout(f.layout())
  reject(new Error('Old history request failed'))
  await oldStatus
  expect(f.presentation.snapshots()[0]!.still).toBeNull()
  expect(f.native.at(-1)).toBe('visible:a:true')
  expect(f.errors).toEqual([])
  f.presentation.dispose(); await f.host.dispose()
})

test('a capture that finishes after the selected session leaves the list cannot publish a still', async () => {
  const f = fixture(); await f.open('a')
  let finish!: (data: string) => void
  f.capture(() => new Promise(resolve => { finish = resolve }))
  f.lookups.length = 0
  const capture = f.presentation.layout(f.layout('a', true))
  const heartbeat = f.presentation.layout(f.layout('a', true))
  expect(f.lookups).toEqual(['a', 'a'])
  f.sessions.delete('a')
  finish('data:image/png;base64,cGlj')
  await Promise.all([capture, heartbeat])
  expect(f.lookups).toEqual(['a', 'a', 'a'])
  expect(f.events.every(event => !event.state?.still)).toBe(true)
  expect(f.host.get('a')!.visible).toBe(false)
  f.presentation.dispose(); await f.host.dispose()
})

test('commands validate known sessions and closed inputs; use main URL and header history', async () => {
  const f = fixture(); await f.open('a')
  expect(f.presentation.snapshots()[0]).toMatchObject({ canGoBack: true, canGoForward: false })
  expect(await f.presentation.command({ appSessionId: 'unknown', command: 'external' })).toMatchObject({ ok: false })
  expect(await f.presentation.command({ appSessionId: 'a', command: 'external', url: 'http://evil.test/' } as any)).toMatchObject({ ok: false })
  expect(await f.presentation.command({ appSessionId: 'a', command: 'external' })).toEqual({ ok: true })
  expect(f.opened).toEqual(['http://localhost:3000/'])
  f.host.takeOver('a')
  expect(await f.presentation.command({ appSessionId: 'a', command: 'back' })).toEqual({ ok: true })
  expect(f.native).toContain('back:a:true')
  expect(await f.presentation.command({ appSessionId: 'a', command: 'close' })).toEqual({ ok: true })
  expect(f.presentation.snapshots()).toHaveLength(1)
  expect(f.host.get('a')!.visible).toBe(false)
  expect(f.events.at(-1)?.state).not.toBeNull()
  f.presentation.dispose(); await f.host.dispose()
})

test('local snapshot shows canonical file and external command opens that file, never the internal origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browser-presentation-'))
  try {
    const file = join(dir, 'index.html'); await writeFile(file, 'local')
    const f = fixture([dir]); await f.open('a', file)
    const canonical = await f.host.policy.localPath('a', f.host.get('a')!.url)
    expect(f.presentation.snapshots()[0]!.displayUrl).toBe(canonical!)
    expect(await f.host.handleRequest('a', { verb: 'browser.describe', args: { operation: 'navigate', navigate: { action: 'navigate', target: file } } })).toMatchObject({ ok: true, value: { description: `navigate to ${canonical}` } })
    expect(await f.presentation.command({ appSessionId: 'a', command: 'external' })).toEqual({ ok: true })
    expect(f.opened).toEqual([pathToFileURL(canonical!).href])
    f.presentation.dispose(); await f.host.dispose()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('invalid layouts and failed captures fail closed; capture failures can retry on a fresh report', async () => {
  const f = fixture(); await f.open('a'); await f.presentation.layout(f.layout())
  await f.presentation.layout({ ...f.layout(), rect: { x: NaN, y: 0, width: 100, height: 100 } })
  expect(f.host.get('a')!.visible).toBe(false)
  f.capture(async () => { throw new Error('capture failed') })
  await f.presentation.layout(f.layout('a', true))
  expect(f.native.at(-1)).toBe('visible:a:false')
  expect(f.presentation.snapshots()[0]!.still).toBeNull()
  expect(f.errors.map(String)).toContain('Error: capture failed')
  f.capture(async () => 'data:image/png;base64,')
  await f.presentation.layout(f.layout('a', true))
  expect(f.presentation.snapshots()[0]!.still).toBeNull()
  f.capture(async () => 'data:image/png;base64,cGlj')
  await f.presentation.layout(f.layout('a', true))
  expect(f.presentation.snapshots()[0]!.still).toBe('data:image/png;base64,cGlj')
  f.presentation.dispose(); await f.host.dispose()
})
