import { test, expect, spyOn } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BrowserNavigateInput } from '../shared/browserPane.js'
import { BrowserPaneHost, type BrowserPaneAdapter, type BrowserPaneView, type BrowserNavigationOptions } from './browserPaneHost.js'

function fixture(folders: readonly string[] | null = null) {
  const events: string[] = []
  const navigationOptions: Array<BrowserNavigationOptions | undefined> = []
  let release: (() => void) | undefined
  let clearing!: () => void
  const clearStarted = new Promise<void>(resolve => { clearing = resolve })
  const adapter: BrowserPaneAdapter = {
    startup: async () => { events.push('startup') },
    create: async id => {
      events.push(`create:${id}`)
      return { navigate: async (url, options) => { events.push(url); navigationOptions.push(options) }, back: async () => {}, forward: async () => {}, reload: async () => {},
        destroy: () => { events.push(`destroy:${id}`) }, clearData: async () => { events.push(`clear:${id}`); if (release) await new Promise<void>(r => { release = r; clearing() }) },
      } satisfies BrowserPaneView
    },
  }
  return { host: new BrowserPaneHost({ adapter, folders: () => folders, devOrigin: null }), events, navigationOptions, clearStarted,
    delayClear: () => { release = () => {} }, releaseClear: () => { const resolve = release; release = undefined; resolve?.() } }
}
const request = { verb: 'browser.navigate' as const, args: { action: 'navigate' as const, target: 'http://localhost:3000' } }

test('agent use is published before a browser operation completes, not for headers or status changes', async () => {
  let finishNavigation!: () => void
  const navigating = new Promise<void>(resolve => { finishNavigation = resolve })
  const uses: number[] = []
  const host = new BrowserPaneHost({ folders: () => null, devOrigin: null,
    onChange: record => { if (record) uses.push(record.agentUseSequence) },
    adapter: { startup: async () => {}, create: async () => ({
      navigate: async () => { await navigating }, back: async () => {}, forward: async () => {}, reload: async () => {},
      destroy: () => {}, clearData: async () => {},
    }) },
  })
  const pending = host.handleRequest('a', request)
  await new Promise<void>(resolve => { setImmediate(resolve) })
  const announcedBeforeFinish = uses.some(sequence => sequence > 0)
  const sequence = host.get('a')!.agentUseSequence
  finishNavigation()
  expect((await pending).ok).toBe(true)
  expect(announcedBeforeFinish).toBe(true)
  await host.headerNavigate('a', { action: 'reload' })
  await host.handleRequest('a', { verb: 'browser.describe', args: { operation: 'navigate', navigate: { action: 'reload' } } })
  host.takeOver('a'); host.handBack('a')
  expect(host.get('a')!.agentUseSequence).toBe(sequence)
  await host.dispose()
})

test('startup precedes creation; LRU protects visible and user-controlled views', async () => {
  const { host, events } = fixture()
  for (const id of ['a', 'b', 'c', 'd']) expect((await host.handleRequest(id, request)).ok).toBe(true)
  host.get('a')!.visible = true; host.get('b')!.controller = 'user'
  expect((await host.handleRequest('e', request)).ok).toBe(true)
  expect(host.get('c')).toBeUndefined()
  expect(events[0]).toBe('startup')
  expect(events).toContain('destroy:c'); expect(events).toContain('clear:c')
  for (const record of host.records.values()) record.visible = true
  expect(await host.handleRequest('f', request)).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  expect(await host.handleRequest('b', request)).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  await host.dispose()
})

test('close clears data before same-session reopen and unsupported verbs do not succeed', async () => {
  const { host, events, delayClear, releaseClear, clearStarted } = fixture()
  await host.handleRequest('a', request)
  delayClear()
  const close = host.close('a')
  await clearStarted
  const reopen = host.handleRequest('a', request)
  await Promise.resolve(); await Promise.resolve()
  expect(events.filter(x => x === 'create:a')).toHaveLength(1)
  releaseClear(); await close; expect((await reopen).ok).toBe(true)
  expect(events.filter(x => x === 'create:a')).toHaveLength(2)
  expect(await host.handleRequest('a', { verb: 'browser.read', args: {} })).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  releaseClear(); await host.dispose()
})

test('takeover blocks agent calls; handback and header commands are explicit', async () => {
  const { host } = fixture()
  await host.handleRequest('a', request)
  host.takeOver('a')
  expect(await host.handleRequest('a', request)).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  expect((await host.headerNavigate('a', { action: 'reload' })).ok).toBe(true)
  expect(host.get('a')!.controller).toBe('user')
  host.handBack('a')
  expect((await host.handleRequest('a', request)).ok).toBe(true)
  await host.dispose()
})

test('expired queued operations never dispatch and native dialog settles without an answer', async () => {
  let now = 0
  let hooks: import('./browserPaneHost.js').BrowserPaneViewHooks | undefined
  let unblock!: () => void
  const blocked = new Promise<void>(resolve => { unblock = resolve })
  const calls: string[] = []
  const host = new BrowserPaneHost({ folders: () => null, devOrigin: null, now: () => now, adapter: {
    startup: async () => {},
    create: async () => ({
      setHooks: value => { hooks = value },
      navigate: async () => { calls.push('navigate'); await blocked },
      back: async () => {}, forward: async () => {}, reload: async () => {}, destroy: () => {}, clearData: async () => {},
    }),
  } })
  const first = host.handleRequest('a', request)
  // Header commands share the queue, but carry their own deadline from arrival.
  const second = host.handleRequest('a', request)
  await new Promise<void>(resolve => { setImmediate(resolve) })
  now = 31_000
  hooks!.nativeDialog(true)
  expect(await first).toMatchObject({ ok: false, error: { message: 'A dialog is waiting for you' } })
  expect(await second).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  expect(calls).toEqual(['navigate'])
  unblock()
  await host.dispose()
})

test('loopback routes resolve against current page without overriding existing absolute files', async () => {
  const { host, events } = fixture()
  await host.navigate('a', { action: 'navigate', target: 'http://localhost:3000/nested/page' })
  expect(await host.navigate('a', { action: 'navigate', target: '/browser-route-not-a-real-file' })).toMatchObject({ ok: true, value: { url: 'http://localhost:3000/browser-route-not-a-real-file' } })
  expect(events).toContain('http://localhost:3000/browser-route-not-a-real-file')
  expect(await host.navigate('a', { action: 'navigate', target: '/etc/hosts' })).toMatchObject({ ok: false, error: { code: 'bad_request' } })
  await host.dispose()
})

async function describeNavigation(host: BrowserPaneHost, id: string, navigate: BrowserNavigateInput) {
  const result = await host.handleRequest(id, { verb: 'browser.describe', args: { operation: 'navigate', navigate } })
  if (!result.ok || !('paneAtCheck' in result.value)) throw new Error('Expected navigation description')
  return result.value
}

const route = { action: 'navigate', target: 'settings#refresh' } as const
const scopedNavigate = (host: BrowserPaneHost, id: string, token: string, input: BrowserNavigateInput = route) =>
  host.navigate(id, { ...input, sameOriginToken: token })

test('only a selected same-origin loopback destination receives a one-use no-reveal navigation restriction', async () => {
  const { host, navigationOptions } = fixture()
  try {
    expect(await describeNavigation(host, 'a', request.args)).toEqual({
      description: 'navigate to http://localhost:3000/', url: 'http://localhost:3000/', paneAtCheck: 'closed',
    })
    await host.navigate('a', request.args)
    expect(await describeNavigation(host, 'a', route)).toMatchObject({ paneAtCheck: 'hidden' })
    expect(await describeNavigation(host, 'a', route)).not.toHaveProperty('sameOriginToken')
    const pane = host.get('a')!
    pane.visible = true
    for (const input of [{ action: 'back' }, { action: 'forward' }, { action: 'reload' },
      { action: 'navigate', target: 'http://localhost:3001/' }, { action: 'navigate', target: 'http://127.0.0.1:3000/' }] as const) {
      expect(await describeNavigation(host, 'a', input)).not.toHaveProperty('sameOriginToken')
    }
    const { sameOriginToken: token } = await describeNavigation(host, 'a', route)
    expect(token).toBeDefined()
    const sequence = pane.agentUseSequence
    expect(await scopedNavigate(host, 'b', token!)).toMatchObject({ ok: false })
    expect(host.get('b')).toBeUndefined()
    expect(await scopedNavigate(host, 'a', token!)).toEqual({ ok: true, value: { url: 'http://localhost:3000/settings#refresh' } })
    expect(navigationOptions.at(-1)?.sameOrigin?.origin).toBe('http://localhost:3000')
    expect(pane.agentUseSequence).toBe(sequence)
    expect(await scopedNavigate(host, 'a', token!)).toMatchObject({ ok: false })
    expect(navigationOptions).toHaveLength(2)
  } finally { await host.dispose() }
})

test('stale or altered scoped navigation fails without opening or revealing a pane', async () => {
  const { host, navigationOptions } = fixture()
  try {
    await host.navigate('a', { action: 'navigate', target: 'http://localhost:3000/base/page' })
    const pane = host.get('a')!
    pane.visible = true
    const token = async () => (await describeNavigation(host, 'a', route)).sameOriginToken!
    const before = pane.agentUseSequence
    let grant = await token()
    expect(await scopedNavigate(host, 'a', grant, { ...route, target: 'elsewhere' })).toMatchObject({ ok: false })
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false })
    grant = await token()
    pane.visible = false
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false })
    pane.visible = true
    grant = await token()
    // Relative resolution can change, even when the current page stays on the same origin.
    pane.url = 'http://localhost:3000/different/page'
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false })
    grant = await token()
    pane.url = 'http://localhost:3001/different/page'
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false })
    pane.url = 'http://localhost:3000/base/page'
    grant = await token()
    host.takeOver('a')
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false, error: { message: 'The user is using the browser' } })
    host.handBack('a')
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false })
    grant = await token()
    await host.close('a')
    expect(await scopedNavigate(host, 'a', grant)).toMatchObject({ ok: false })
    expect(host.get('a')).toBeUndefined()
    expect(pane.agentUseSequence).toBe(before)
    expect(navigationOptions).toHaveLength(1)
  } finally { await host.dispose() }
})

test('scope is checked after asynchronous browser preparation and dialogs still interrupt a dispatched navigation', async () => {
  const preparing = Promise.withResolvers<void>()
  const prepared = Promise.withResolvers<void>()
  const dispatched = Promise.withResolvers<AbortSignal>()
  let hooks!: import('./browserPaneHost.js').BrowserPaneViewHooks
  const host = new BrowserPaneHost({ folders: () => null, devOrigin: null, adapter: {
    startup: async () => {}, create: async () => ({
      setHooks: value => { hooks = value },
      navigate: async (_url, options) => {
        if (!options?.sameOrigin) return
        const { signal } = options.sameOrigin
        dispatched.resolve(signal)
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
      back: async () => {}, forward: async () => {}, reload: async () => {}, destroy: () => {}, clearData: async () => {},
      debugger: { sendCommand: async () => ({}) }, capturePage: async () => undefined,
    }),
  } })
  try {
    await host.navigate('a', request.args)
    const pane = host.get('a')!
    pane.visible = true
    const token = async () => (await describeNavigation(host, 'a', route)).sameOriginToken!
    const clear = spyOn(pane.cdp!, 'clearMark').mockImplementationOnce(async () => {
      preparing.resolve(); await prepared.promise
    })
    const changed = scopedNavigate(host, 'a', await token())
    await preparing.promise
    pane.visible = false
    prepared.resolve()
    expect(await changed).toMatchObject({ ok: false })
    clear.mockRestore()
    pane.visible = true
    const running = scopedNavigate(host, 'a', await token())
    const signal = await dispatched.promise
    hooks.nativeDialog(true)
    expect(await running).toMatchObject({ ok: false, error: { message: 'A dialog is waiting for you' } })
    expect(signal.aborted).toBe(true)
  } finally { prepared.resolve(); await host.dispose() }
})

test('file URL preflight and dispatch resolve the same isolated page with its query and fragment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browser-file-navigation-'))
  const { host, events } = fixture([root])
  try {
    const file = join(root, 'job.html')
    await writeFile(file, '<title>Garage fixture</title>')
    const target = pathToFileURL(file).href + '?job=8&tab=money#receipt'
    const navigate = { action: 'navigate', target } as const
    const checked = await host.handleRequest('a', { verb: 'browser.describe', args: { operation: 'navigate', navigate } })
    if (!checked.ok || !('paneAtCheck' in checked.value)) throw new Error('Expected successful browser preflight')
    const url = checked.value.url
    expect(new URL(url)).toMatchObject({ protocol: 'cat-browser-local:', search: '?job=8&tab=money', hash: '#receipt' })
    expect(events).toEqual([])
    expect(await host.navigate('a', navigate)).toEqual({ ok: true, value: { url } })
    expect(events).toEqual(['startup', 'create:a', url])
    host.get('a')!.visible = true
    expect(await describeNavigation(host, 'a', { action: 'navigate', target: url })).not.toHaveProperty('sameOriginToken')
  } finally { await host.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('host routes read, describe and screenshot through CDP/capture and wires genuine input', async () => {
  let hooks!: import('./browserPaneHost.js').BrowserPaneViewHooks
  let captures = 0
  let frame = { data: 'png', width: 10, height: 10 }
  let onCapture: (() => void) | undefined
  let url = ''
  const commands: string[] = []
  const host = new BrowserPaneHost({ folders: () => null, devOrigin: null, adapter: {
    startup: async () => {},
    create: async () => ({
      setHooks: value => { hooks = value },
      navigate: async value => { url = value; hooks.navigated(true); hooks.loaded() },
      getURL: () => url,
      back: async () => {}, forward: async () => {}, reload: async () => {}, destroy: () => {}, clearData: async () => {},
      capturePage: async maxPixels => { captures++; expect(maxPixels).toBe(2_000_000); onCapture?.(); return frame },
      debugger: { sendCommand: async (method, params: any) => {
        commands.push(method)
        if (method === 'Accessibility.getFullAXTree') return { nodes: [
          { backendDOMNodeId: 1, role: { value: 'link' }, name: { value: 'Next' },
            properties: [{ name: 'url', value: { type: 'string', value: 'http://localhost:3000/next?q=secret#gated' } }] },
          { backendDOMNodeId: 2, role: { value: 'link' }, name: { value: 'Outside' },
            properties: [{ name: 'url', value: { type: 'string', value: 'https://example.com/' } }] },
          { backendDOMNodeId: 3, role: { value: 'RootWebArea' }, name: { value: 'Page' },
            properties: [{ name: 'url', value: { type: 'string', value: 'http://localhost:3000/' } }] },
        ] }
        if (method === 'Runtime.evaluate' && params.expression.includes('innerText')) return { result: {
          value: { text: 'Hello', viewport: { width: 10, height: 10, horizontalOverflow: true } },
        } }
        if (method === 'Runtime.evaluate' && params.expression.includes('window.innerWidth')) return { result: { value: { width: 10, height: 10 } } }
        return {}
      } },
    }),
  } })
  await host.handleRequest('a', request)
  expect(await host.handleRequest('a', { verb: 'browser.read', args: {} })).toMatchObject({ ok: true, value: {
    text: 'Hello', viewport: { width: 10, height: 10, horizontalOverflow: true },
    snapshot: expect.stringMatching(/^g\d+r1 link "Next" hrefHint="http:\/\/localhost:3000\/next"\ng\d+r2 link "Outside"\ng\d+r3 RootWebArea "Page"\n$/),
  } })
  expect(await host.handleRequest('a', { verb: 'browser.describe', args: { operation: 'screenshot' } })).toMatchObject({ ok: true, value: { description: 'screenshot on http://localhost:3000/' } })
  const sequence = host.get('a')!.agentUseSequence
  expect(await host.handleRequest('a', { verb: 'browser.screenshot', args: {} })).toMatchObject({ ok: true, value: { data: 'png' } })
  expect(host.get('a')!.agentUseSequence).toBe(sequence)
  expect(captures).toBe(1)
  expect(commands).not.toContain('Page.captureScreenshot')
  frame = { data: '', width: 10, height: 10 }
  expect(await host.handleRequest('a', { verb: 'browser.screenshot', args: {} })).toMatchObject({
    ok: false, error: { code: 'unavailable', message: expect.stringContaining('Open the browser pane') },
  })
  expect(host.get('a')!.agentUseSequence).toBe(sequence)
  const capturesBeforeTakeover = captures
  onCapture = () => { setImmediate(() => hooks.input({ type: 'keyDown' })) }
  expect(await host.handleRequest('a', { verb: 'browser.screenshot', args: {} })).toMatchObject({
    ok: false, error: { code: 'unavailable', message: 'The user is using the browser' },
  })
  onCapture = undefined
  expect(captures - capturesBeforeTakeover).toBe(1)
  host.handBack('a')
  hooks.input({ type: 'mouseDown', _modifiers: 1 << 23 })
  hooks.input({ type: 'mouseMove' })
  expect(host.get('a')!.controller).toBe('agent')
  hooks.input({ type: 'keyDown' })
  expect(host.get('a')!.controller).toBe('user')
  expect(await host.handleRequest('a', { verb: 'browser.read', args: {} })).toMatchObject({ ok: false })
  host.handBack('a')
  expect(host.get('a')!.controller).toBe('agent')
  await host.dispose()
})
