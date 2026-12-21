import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { layoutBrowser, runLayoutBrowser } from '../renderer/src/layoutBrowser.testSupport.js'
import { BrowserPaneCdp, isUserBrowserInput } from './browserPaneCdp.js'
import { browserCursorScript } from './browserPaneCursor.js'

function fixture(image = { data: 'png', width: 800, height: 600 }, viewport = { width: 800, height: 600 }, capture = async () => image) {
  const calls: { method: string; params: any }[] = []
  let password = false
  let crossOrigin = false
  const center = { x: 20, y: 30 }
  let covered = false
  let foreignFrameAtPoint = false
  const cdp = new BrowserPaneCdp({
    command: async (method, params: any) => {
      calls.push({ method, params })
      if (method === 'Accessibility.getFullAXTree') return { nodes: [{ nodeId: '1', backendDOMNodeId: 10, role: { value: 'textbox' }, name: { value: 'Display name' } }] }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'element' } }
      if (method === 'Runtime.evaluate' && params.expression.includes('innerText')) return { result: { value: { text: 'page text', viewport: { ...viewport, horizontalOverflow: false } } } }
      if (method === 'Runtime.evaluate' && params.expression.includes('window.innerWidth')) return { result: { value: { ...viewport } } }
      if (method === 'Runtime.evaluate' && foreignFrameAtPoint && params.expression.includes('elementFromPoint')) {
        return { exceptionDetails: { text: 'Cross-origin iframe actions are refused' } }
      }
      if (method === 'Runtime.evaluate') return { result: { objectId: 'element' } }
      if (method === 'Runtime.callFunctionOn' && params.functionDeclaration.includes('root.elementFromPoint')) {
        const element = {
          isConnected: true,
          ownerDocument: { defaultView: { innerWidth: viewport.width, innerHeight: viewport.height, get top() { return this } } },
          getBoundingClientRect: () => ({ left: center.x - 10, top: center.y - 20, width: 20, height: 40 }),
          getRootNode: () => ({ elementFromPoint: () => covered ? null : element }),
          contains: (hit: unknown) => hit === element,
        }
        const point = new Function('return (' + params.functionDeclaration + ')')().call(element)
        return { result: { value: point } }
      }
      if (method === 'Runtime.callFunctionOn' && params.returnByValue) return { result: { value: { password, crossOrigin, x: 20, y: 30, role: 'textbox', name: 'Display name', tag: 'INPUT' } } }
      if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'element' } }
      return {}
    },
    url: () => 'http://localhost:3000/',
    capture,
  })
  return { cdp, calls, center, password: () => { password = true }, crossOrigin: () => { crossOrigin = true }, cover: () => { covered = true },
    foreignFrameAtPoint: () => { foreignFrameAtPoint = true } }
}

test('read creates short generation refs and navigation invalidates them', async () => {
  const { cdp, calls } = fixture()
  const result = await cdp.read(() => {})
  expect(result.text).toBe('page text')
  expect(result.viewport).toEqual({ width: 800, height: 600, horizontalOverflow: false })
  expect(result.snapshot).toContain('g1r1 textbox "Display name"')
  cdp.navigated()
  await expect(cdp.act({ action: 'click', ref: 'g1r1' }, () => {})).rejects.toThrow('stale')
  expect(calls.some(c => c.method === 'Input.dispatchMouseEvent')).toBe(false)
})

test('read only reports explicit supported AX states, not field values or unrelated properties', async () => {
  function property(name: string, type: string, value: unknown) { return { name, value: { type, value } } }
  const node = (role: string, name: string, properties: ReturnType<typeof property>[] = []) => ({ role: { value: role }, name: { value: name }, properties })
  const nodes = [
    node('checkbox', 'Checked', [property('checked', 'tristate', 'true')]),
    node('radio', 'Unchecked', [property('checked', 'tristate', 'false')]),
    node('checkbox', 'Mixed', [property('checked', 'tristate', 'mixed')]),
    node('option', 'Selected', [property('selected', 'booleanOrUndefined', true)]),
    node('option', 'Unselected', [property('selected', 'booleanOrUndefined', false)]),
    node('button', 'Unavailable', [property('disabled', 'boolean', true)]),
    node('button', 'Collapsed', [property('expanded', 'booleanOrUndefined', false)]),
    node('button', 'Expanded', [property('expanded', 'booleanOrUndefined', true)]),
    node('button', 'Ordinary', [property('expanded', 'booleanOrUndefined', 'operator-text'), property('selected', 'string', 'true'), property('focused', 'boolean', true)]),
    { ...node('textbox', 'Password'), value: { value: 'synthetic-password' } },
    node('StaticText', 'synthetic-input-value', [property('editable', 'token', 'plaintext')]),
    node('InlineTextBox', 'synthetic-textarea-value', [property('editable', 'token', 'plaintext')]),
    node('StaticText', 'Visible text'),
    { ...node('checkbox', 'Ignored', [property('checked', 'tristate', 'true')]), ignored: true },
  ]
  const cdp = new BrowserPaneCdp({
    command: async method => method === 'Accessibility.getFullAXTree' ? { nodes } : { result: { value: { text: '' } } },
    url: () => 'http://localhost:3000/', capture: async () => undefined,
  })
  expect((await cdp.read(() => {})).snapshot.trim().split('\n').map(line => line.trim())).toEqual([
    'checkbox "Checked" checked=true', 'radio "Unchecked" checked=false', 'checkbox "Mixed" checked=mixed',
    'option "Selected" selected=true', 'option "Unselected" selected=false', 'button "Unavailable" disabled=true',
    'button "Collapsed" expanded=false', 'button "Expanded" expanded=true', 'button "Ordinary"',
    'textbox "Password"', 'StaticText "Visible text"',
  ])
})

test('navigation during link validation stops the read without reviving stale refs', async () => {
  let navigated = false
  const cdp = new BrowserPaneCdp({
    command: async method => method === 'Accessibility.getFullAXTree' ? {
      nodes: [{ backendDOMNodeId: 10, role: { value: 'link' }, name: { value: 'Next' },
        properties: [{ name: 'url', value: { type: 'string', value: 'http://localhost:3000/next' } }] }],
    } : { result: { value: { text: '' } } },
    readLinkDestination: async url => { if (!navigated) { navigated = true; cdp.navigated() }; return { url, partsOmitted: false } },
    url: () => 'http://localhost:3000/', capture: async () => undefined,
  })
  await expect(cdp.read(() => {})).rejects.toThrow('page changed')
  await expect(cdp.act({ action: 'click', ref: 'g1r1' }, () => {})).rejects.toThrow('stale')
  expect((await cdp.read(() => {})).snapshot).toContain('g2r1 link "Next" href="http://localhost:3000/next"')
})

test.skipIf(!layoutBrowser)('read measures the CSS viewport and document overflow as the pane width changes', async () => {
  const { cdp: fixtureCdp, calls } = fixture()
  await fixtureCdp.read(() => {})
  expect(calls.map(call => call.method)).toEqual(['Accessibility.getFullAXTree', 'Runtime.evaluate'])
  const expression = calls[1]!.params.expression
  const scratch = mkdtempSync(join(tmpdir(), 'browser-read-layout-'))
  try {
    const page = join(scratch, 'fixture.html')
    writeFileSync(page, `<!doctype html>
      <style>body { margin: 0; } main { width: 900px; height: 1400px; }</style>
      <main>Viewport fixture</main><pre id="result"></pre>
      <script>
        const { viewport } = ${expression};
        document.getElementById('result').textContent = JSON.stringify(viewport);
      </script>`)
    for (const width of [800, 1000]) {
      const { stdout, diagnostics } = runLayoutBrowser(page, join(scratch, `profile-${width}`), width)
      const raw = stdout.match(/<pre id="result">(.*?)<\/pre>/)?.[1]
      if (!raw) throw new Error(diagnostics)
      expect(JSON.parse(raw)).toEqual({ width, height: expect.any(Number), horizontalOverflow: width < 900 })
      expect(JSON.parse(raw).height).toBeGreaterThan(0)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test('password typing is refused for ref, point and focused targets', async () => {
  for (const target of [{ ref: 'g1r1' }, { x: 3, y: 4 }, {}]) {
    const { cdp, calls, password } = fixture()
    await cdp.read(() => {}); password()
    await expect(cdp.act({ action: 'type', text: 'secret', ...target }, () => {})).rejects.toThrow('password')
    expect(calls.some(c => c.method === 'Input.insertText')).toBe(false)
  }
})

test('cross-origin targets and modifier keys are refused; description uses real target', async () => {
  const { cdp, calls, crossOrigin } = fixture()
  await cdp.read(() => {})
  expect((await cdp.describe({ operation: 'act', act: { action: 'click', ref: 'g1r1' } }, () => {})).description).toContain('Display name')
  expect(calls.some(c => c.method.startsWith('Input.'))).toBe(false)
  await expect(cdp.act({ action: 'key', key: 'Control+L' }, () => {})).rejects.toThrow('key')
  crossOrigin()
  await expect(cdp.act({ action: 'click', x: 3, y: 4 }, () => {})).rejects.toThrow('Cross-origin')
})

test('hover moves only the page pointer at a ref or a scaled screenshot point', async () => {
  const { cdp, calls, crossOrigin, cover, foreignFrameAtPoint } = fixture({ data: 'png', width: 1200, height: 800 }, { width: 600, height: 400 })
  await cdp.read(() => {})
  await cdp.screenshot(() => {})
  const ref = { action: 'hover', ref: 'g1r1' } as const
  const point = { action: 'hover', x: 200, y: 100 } as const
  expect((await cdp.describe({ operation: 'act', act: ref }, () => {})).description).toContain('hover textbox "Display name"')
  expect(calls.some(call => call.method.startsWith('Input.'))).toBe(false)
  await cdp.act(ref, () => {})
  await cdp.act(point, () => {})
  expect(calls.filter(call => call.method.startsWith('Input.'))).toEqual([
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 20, y: 30 } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 100, y: 50 } },
  ])
  expect(calls.some(call => call.params?.functionDeclaration?.includes('this.focus()'))).toBe(false)

  foreignFrameAtPoint()
  await expect(cdp.act(ref, () => {})).rejects.toThrow('Cross-origin')
  await expect(cdp.act(point, () => {})).rejects.toThrow('Cross-origin')
  cover()
  await expect(cdp.act(ref, () => {})).rejects.toThrow('covered or outside the page')
  cdp.navigated()
  await expect(cdp.act(ref, () => {})).rejects.toThrow('stale')
  crossOrigin()
  await expect(cdp.act(point, () => {})).rejects.toThrow('Cross-origin')
  expect(calls.filter(call => call.method.startsWith('Input.'))).toHaveLength(2)
})

for (const action of ['click', 'scroll'] as const) {
  const input = { action, ref: 'g1r1', ...(action === 'scroll' && { deltaY: 25 }) }
  test(`a ref ${action} refuses a covered target or a foreign frame at the final point`, async () => {
    const { cdp, calls, cover, foreignFrameAtPoint } = fixture()
    await cdp.read(() => {})
    foreignFrameAtPoint()
    await expect(cdp.act(input, () => {})).rejects.toThrow('Cross-origin')
    cover()
    await expect(cdp.act(input, () => {})).rejects.toThrow('covered or outside the page')
    expect(calls.some(call => call.method.startsWith('Input.'))).toBe(false)
  })

  test(`a ref ${action} checks the current viewport and uses the freshly validated point`, async () => {
    const viewport = { width: 400, height: 300 }
    const { cdp, calls, center } = fixture(undefined, viewport)
    await cdp.read(() => {})
    Object.assign(viewport, { width: 0, height: 0 })
    await expect(cdp.act(input, () => {})).rejects.toThrow('covered or outside the page')
    expect(calls.some(call => call.method.startsWith('Input.'))).toBe(false)
    Object.assign(viewport, { width: 400, height: 300 })
    Object.assign(center, { x: 24, y: 32 })
    await cdp.act(input, () => {})
    const events = calls.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => call.params)
    expect(events.map(event => event.type)).toEqual(action === 'click' ? ['mousePressed', 'mouseReleased'] : ['mouseWheel'])
    for (const event of events) expect(event).toMatchObject({ x: 24, y: 32 })
  })

  test(`${action} refuses missing ref and point`, async () => {
    const { cdp, calls } = fixture()
    await expect(cdp.act({ action, ...(action === 'scroll' && { deltaY: 25 }) }, () => {}))
      .rejects.toThrow(/needs a ref or point/)
    expect(calls).toHaveLength(0)
  })
}

test('screenshots use injected capturePage, not CDP screenshot; gate before each dispatch', async () => {
  const { cdp, calls } = fixture()
  expect(await cdp.screenshot(() => {})).toEqual({ data: 'png', mimeType: 'image/png', width: 800, height: 600 })
  expect(calls.some(c => c.method === 'Page.captureScreenshot')).toBe(false)
  await expect(cdp.act({ action: 'click', x: 1, y: 2 }, () => {
    if (calls.some(c => c.params?.type === 'mousePressed')) throw new Error('user control')
  })).rejects.toThrow('user control')
  expect(calls.some(c => c.params?.type === 'mousePressed')).toBe(true)
  expect(calls.some(c => c.params?.type === 'mouseReleased')).toBe(false)
})

test('screenshot points are translated for target checks, descriptions, clicks and scrolls while refs stay in CSS pixels', async () => {
  for (const image of [{ data: 'png', width: 1200, height: 800 }, { data: 'png', width: 300, height: 200 }]) {
    const { cdp, calls } = fixture(image, { width: 600, height: 400 })
    await cdp.screenshot(() => {})
    const point = { x: image.width / 6, y: image.height / 4 }
    await cdp.describe({ operation: 'act', act: { action: 'click', ...point } }, () => {})
    const expressions = () => calls.filter(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('elementFromPoint'))
    expect(expressions().at(-1)?.params.expression).toContain('x = 100, y = 100')
    await cdp.act({ action: 'click', ...point }, () => {})
    expect(expressions().at(-1)?.params.expression).toContain('x = 100, y = 100')
    expect(calls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params)).toEqual([
      { type: 'mousePressed', x: 100, y: 100, button: 'left', clickCount: 1 },
      { type: 'mouseReleased', x: 100, y: 100, button: 'left', clickCount: 1 },
    ])
    expect(calls.some(c => c.method === 'Runtime.evaluate' && c.params.expression === browserCursorScript({ x: 100, y: 100, color: { r: 244, g: 114, b: 182 } }))).toBe(true)
    await cdp.act({ action: 'scroll', ...point, deltaY: 25 }, () => {})
    expect(calls.filter(c => c.method === 'Input.dispatchMouseEvent').at(-1)?.params).toMatchObject({ type: 'mouseWheel', x: 100, y: 100, deltaY: 25 })
    await cdp.read(() => {})
    await cdp.act({ action: 'click', ref: 'g1r1' }, () => {})
    expect(calls.filter(c => c.method === 'Input.dispatchMouseEvent').at(-1)?.params).toMatchObject({ x: 20, y: 30 })
    cdp.navigated()
    await cdp.act({ action: 'click', x: 40, y: 50 }, () => {})
    expect(calls.filter(c => c.method === 'Input.dispatchMouseEvent').at(-1)?.params).toMatchObject({ x: 40, y: 50 })
  }
})

test.skipIf(!layoutBrowser)('a ref click hits the button immediately inside a smooth-scrolling pane', async () => {
  const { cdp, calls } = fixture()
  await cdp.read(() => {})
  await cdp.act({ action: 'click', ref: 'g1r1' }, () => {})
  // Replay the actual page functions in order, without waiting for an animation
  // frame between scrolling and taking the coordinates used by mousePressed.
  const press = calls.findIndex(call => call.params?.type === 'mousePressed')
  expect(press).toBeGreaterThan(0)
  const functions = calls.slice(0, press).filter(call => call.method === 'Runtime.callFunctionOn')
    .map(call => '(' + call.params.functionDeclaration + ').call(button)')
  const scratch = mkdtempSync(join(tmpdir(), 'browser-ref-click-'))
  try {
    const page = join(scratch, 'fixture.html')
    writeFileSync(page, `<!doctype html>
      <div style="height:100px;overflow:auto;scroll-behavior:smooth">
        <div style="height:300px"></div><button id="target">Save</button>
      </div>
      <div style="height:500px" id="outside"></div><pre id="result"></pre>
      <script>
        const button = document.getElementById('target');
        const { x, y } = [${functions.join(',')}].at(-1);
        document.getElementById('result').textContent = document.elementFromPoint(x, y)?.id;
      </script>`)
    const { stdout, diagnostics } = runLayoutBrowser(page, join(scratch, 'profile'), 800)
    const hit = stdout.match(/<pre id="result">(.*?)<\/pre>/)?.[1]
    if (!hit) throw new Error(diagnostics)
    expect(hit).toBe('target')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test.skipIf(!layoutBrowser)('padded and scaled same-origin iframes translate ref points and reject nested cross-origin frames', async () => {
  const { cdp, calls } = fixture()
  await cdp.read(() => {})
  await cdp.act({ action: 'click', ref: 'g1r1' }, () => {})
  const refPointFn = calls.find(call => call.method === 'Runtime.callFunctionOn' && call.params.functionDeclaration.includes('root.elementFromPoint'))!.params.functionDeclaration
  const targetExpr = calls.filter(call => call.method === 'Runtime.evaluate' && call.params.expression.includes('elementFromPoint')).at(-1)!.params.expression
  const scratch = mkdtempSync(join(tmpdir(), 'browser-iframe-padding-'))
  try {
    const page = join(scratch, 'fixture.html')
    writeFileSync(page, `<!doctype html>
      <body style="margin:0">
        <iframe id="padded" style="position:fixed;left:10px;top:10px;width:200px;height:120px;border:5px solid #000;padding:20px;transform:scale(0.5);transform-origin:0 0;box-sizing:content-box"></iframe>
        <pre id="result"></pre>
        <script>
          const frame = document.getElementById('padded');
          const doc = frame.contentDocument;
          doc.open();
          doc.write('<!doctype html><body style="margin:0">'
            + '<button id="innerBtn" style="position:fixed;left:0;top:0;width:30px;height:20px">Go</button>'
            + '<iframe id="foreign" sandbox="" srcdoc="<p>x</p>" style="position:fixed;left:40px;top:0;width:40px;height:40px;border:0"></iframe>'
            + '<div id="harmless" style="position:fixed;left:100px;top:0;width:60px;height:60px"></div>'
            + '</body>');
          doc.close();
          const btn = doc.getElementById('innerBtn');
          const refPoint = (${refPointFn}).call(btn);
          const foreignPoint = (${refPointFn}).call(doc.getElementById('foreign'));
          const checkPoint = (x, y) => {
            try {
              const expr = ${JSON.stringify(targetExpr)}.replace(/x = [-\\d.]+, y = [-\\d.]+/, 'x = ' + x + ', y = ' + y);
              return eval(expr)?.id ?? 'none';
            } catch (err) {
              return 'ERR:' + err.message;
            }
          };
          // Outer border starts at (10,10); scaled (border 5 + padding 20)*0.5 = 12.5 => content origin (22.5,22.5).
          // Button center at inner (15,10) => outer (30, 27.5). Foreign center at inner (60,20) => outer (52.5, 32.5).
          document.getElementById('result').textContent = JSON.stringify({
            refPoint,
            btnHit: checkPoint(refPoint.x, refPoint.y),
            foreignHit: checkPoint(foreignPoint.x, foreignPoint.y),
          });
        </script>
      </body>`)
    const { stdout, diagnostics } = runLayoutBrowser(page, join(scratch, 'profile'), 800)
    const raw = stdout.match(/<pre id="result">(.*?)<\/pre>/)?.[1]
    if (!raw) throw new Error(diagnostics)
    const parsed = JSON.parse(raw)
    expect(parsed.refPoint).toEqual({ x: 30, y: 27.5 })
    expect(parsed.btnHit).toBe('innerBtn')
    expect(parsed.foreignHit).toContain('ERR:Cross-origin iframe actions are refused')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)

test('opening retries reject missing frames and use the viewport of the returned frame after resize', async () => {
  const viewport = { width: 1024, height: 768 }
  const image = { data: 'png', width: 400, height: 300 }
  let captures = 0
  const { cdp, calls } = fixture(image, viewport, async () => {
    switch (++captures) {
      case 1:
        Object.assign(viewport, { width: 1000, height: 750 })
        return { data: '', width: 0, height: 0 }
      case 2:
        Object.assign(viewport, { width: 800, height: 600 })
        return { data: 'pre-resize', width: 500, height: 375 }
      default:
        return image
    }
  })
  expect(await cdp.screenshot(() => {})).toMatchObject(image)
  await cdp.act({ action: 'click', x: 50, y: 75 }, () => {})
  expect(calls.find(c => c.params?.type === 'mousePressed')?.params).toMatchObject({ x: 100, y: 150 })
})

test.each(['navigation', 'cancellation'])('%s stops a screenshot before another capture attempt', async interruption => {
  let captures = 0
  let interrupted = false
  const empty = { data: '', width: 0, height: 0 }
  const { cdp } = fixture(empty, { width: 800, height: 600 }, async () => {
    if (++captures === 1) setImmediate(() => {
      interrupted = true
      if (interruption === 'navigation') cdp.navigated()
    })
    return empty
  })
  await expect(cdp.screenshot(() => {
    if (interruption === 'cancellation' && interrupted) throw new Error('Browser is closed')
  })).rejects.toThrow(interruption === 'navigation' ? 'page changed' : 'Browser is closed')
  expect(captures).toBe(1)
})

test('only genuine user activation input takes control', () => {
  for (const type of ['mouseDown', 'rawKeyDown', 'keyDown', 'touchStart']) {
    expect(isUserBrowserInput({ type, _modifiers: 0 })).toBe(true)
    expect(isUserBrowserInput({ type, _modifiers: 1 << 23 })).toBe(false)
  }
  for (const type of ['mouseMove', 'mouseWheel', 'touchMove']) expect(isUserBrowserInput({ type })).toBe(false)
})

test('dialog shim is installed in main world and attached iframe before it resumes; native dialogs are never answered', async () => {
  const events: any[] = []
  const instrumented = new BrowserPaneCdp({
    command: async (method, params, sessionId) => { events.push({ method, params, sessionId }); return {} },
    url: () => 'http://localhost:3000/', capture: async () => ({ data: '', width: 1, height: 1 }),
    onNativeDialog: open => events.push({ native: open }),
  })
  await instrumented.initialize(() => {})
  await instrumented.event('Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe' } }, () => {})
  const scripts = events.filter(e => e.method === 'Page.addScriptToEvaluateOnNewDocument')
  expect(scripts).toHaveLength(2)
  expect(scripts[0].params.worldName).toBeUndefined()
  expect(scripts[1].sessionId).toBe('child')
  expect(events.filter(e => e.method === 'Page.setInterceptFileChooserDialog' && e.params.enabled === true).map(e => e.sessionId)).toEqual([undefined, 'child'])
  expect([...events].reverse().find(e => e.method)?.method).toBe('Runtime.runIfWaitingForDebugger')
  await instrumented.event('Page.javascriptDialogOpening', {}, () => {})
  expect(events.at(-1)).toEqual({ native: true })
  expect(events.some(e => e.method === 'Page.handleJavaScriptDialog')).toBe(false)
})

test('read bounds text and nodes with a truncation marker; oversized captures are refused', async () => {
  const cdp = new BrowserPaneCdp({
    command: async method => method === 'Accessibility.getFullAXTree'
      ? { nodes: Array.from({ length: 1000 }, (_, i) => ({ backendDOMNodeId: i + 1, role: { value: 'button' }, name: { value: 'a'.repeat(500) } })) }
      : { result: { value: { text: 'x'.repeat(40_000), viewport: { width: 800, height: 600 } } } },
    url: () => 'http://localhost:3000/', capture: async () => ({ data: 'png', width: 4096, height: 4096 }),
  })
  const read = await cdp.read(() => {})
  expect(read.viewport).toBeUndefined()
  expect(read.text.length).toBeLessThanOrEqual(32_000)
  expect(read.snapshot.length).toBeLessThan(33_000)
  expect(read.truncated).toBe(true)
  expect(read.snapshot).toContain('[truncated]')
  await expect(cdp.screenshot(() => {})).rejects.toThrow('pixel limit')
})

test('dialog reports reach the next read without opening or answering native dialogs', async () => {
  const { cdp } = fixture()
  await cdp.event('Runtime.bindingCalled', { name: '__catBrowserDialogReport', payload: JSON.stringify({ type: 'alert', message: 'Saved', accepted: false }) }, () => {})
  expect((await cdp.read(() => {})).snapshot).toContain('[dialog] alert: Saved')
  expect((await cdp.read(() => {})).snapshot).not.toContain('[dialog]')
})

test('last action point uses one accent-colored pointer and local descriptions use the human path', async () => {
  const calls: { method: string; params: any }[] = []
  const cdp = new BrowserPaneCdp({
    command: async (method, params: any) => {
      calls.push({ method, params })
      if (method === 'Runtime.evaluate') return { result: { objectId: 'target' } }
      if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 10, y: 20, role: 'button', name: 'Save' } } }
      return {}
    },
    url: () => 'cat-browser-local://opaque/index.html', displayUrl: async () => '/project/index.html',
    capture: async () => ({ data: '', width: 1, height: 1 }),
  })
  cdp.setAccent({ r: 100, g: 110, b: 120 })
  expect((await cdp.act({ action: 'click', x: 10, y: 20 }, () => {})).description).toContain('/project/index.html')
  const marks = calls.filter(call => call.method === 'Runtime.evaluate' && call.params.expression === browserCursorScript({ x: 10, y: 20, color: { r: 100, g: 110, b: 120 } }))
  expect(marks).toHaveLength(1)
  expect(calls.some(call => call.method.startsWith('Overlay.'))).toBe(false)
  await cdp.clearMark(() => {})
  expect(calls.at(-1)?.params.expression).toBe(browserCursorScript(null))
  const count = calls.length
  await cdp.clearMark(() => {})
  expect(calls).toHaveLength(count)
})

test('user takeover can clear a pointer whose render command has not returned yet', async () => {
  let takenOver = false
  let cleared = false
  const draw = browserCursorScript({ x: 10, y: 20, color: { r: 244, g: 114, b: 182 } })
  const cdp = new BrowserPaneCdp({
    command: async (method, params) => {
      if (method === 'Runtime.evaluate' && params.expression === draw) {
        takenOver = true
        await cdp.clearMark(() => {})
      } else if (method === 'Runtime.evaluate' && params.expression === browserCursorScript(null)) cleared = true
      if (method === 'Runtime.evaluate') return { result: { objectId: 'target' } }
      if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 10, y: 20 } } }
      return {}
    },
    url: () => 'http://localhost:3000/',
    capture: async () => ({ data: '', width: 1, height: 1 }),
  })
  await expect(cdp.act({ action: 'click', x: 10, y: 20 }, () => {
    if (takenOver) throw new Error('user control')
  })).rejects.toThrow('user control')
  expect(cleared).toBe(true)
})
