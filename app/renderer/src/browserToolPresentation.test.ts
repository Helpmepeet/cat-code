import { expect, test } from 'bun:test'
import { browserToolView } from './browserToolPresentation.js'
import type { ToolResultProjection } from './transcriptProjector.js'

const result = (value: unknown, isError = false): ToolResultProjection => ({
  content: typeof value === 'string' ? value : JSON.stringify(value), isError, diff: null,
})
const page = 'http://localhost:4173/intake'

test('navigation uses the landed URL and distinguishes history, reload, and local pages', () => {
  const go = { action: 'navigate', target: '/start' }
  expect(browserToolView('BrowserNavigate', go, 'running', null)).toMatchObject({ verb: 'Opening', location: { path: '/start' } })
  expect(browserToolView('BrowserNavigate', go, 'done', result({ url: page + '?id=8#form' }))).toMatchObject({
    verb: 'Opened', location: { host: 'localhost:4173', path: '/intake?id=8#form' },
  })
  for (const [action, verb] of [['back', 'Went back'], ['forward', 'Went forward'], ['reload', 'Reloaded']]) {
    expect(browserToolView('BrowserNavigate', { action }, 'done', result({ url: page }))).toMatchObject({ verb })
  }
  expect(browserToolView('BrowserNavigate', go, 'done', result({ url: 'cat-browser-local://internal/Intake%20form.html?mode=mobile' })))
    .toMatchObject({ location: { host: '', path: '/Intake form.html?mode=mobile', title: '/Intake form.html?mode=mobile' } })
  expect(browserToolView('BrowserNavigate', go, 'done', result('{}'))).toMatchObject({ verb: 'Opened page', location: null })
})

test('read keeps the original page text and CSS viewport, not the accessibility snapshot', () => {
  const text = 'New intake\n\nRegistration  Number\n\n<p>Inert page text</p>'
  const view = browserToolView('BrowserRead', {}, 'done', result({ url: page, text,
    snapshot: 'g4r1 RootWebArea "New intake"\ng4r2 button "Add photo"\n[truncated]\n',
    truncated: true, generation: 4, viewport: { width: 390, height: 844, horizontalOverflow: true },
  }))
  expect(view).toMatchObject({ label: '“New intake”', text, meta: '390 × 844 CSS px', overflow: true, location: { host: '', path: '/intake' } })
  const older = browserToolView('BrowserRead', {}, 'done', result({ url: page, snapshot: 'g1r1 RootWebArea "bad\\q"', text, generation: 1 }))
  expect(older).toMatchObject({ label: null, text, location: { host: 'localhost:4173' } })
  expect(older.meta).toBeUndefined()
})

test('actions use returned labels and only show an observed destination change', () => {
  expect(browserToolView('BrowserAct', { action: 'click', ref: 'g3r4' }, 'done', result({
    url: page, description: 'click link "Back to \\"intake\\"" on ' + page + '/review',
  }))).toMatchObject({ verb: 'Clicked', label: '“Back to "intake"”', arrivedAt: true, location: { path: '/intake' } })
  for (const [input, description, verb, label] of [
    [{ action: 'hover' }, 'hover button "Help"', 'Hovered', '“Help”'],
    [{ action: 'scroll' }, 'scroll div ""', 'Scrolled', null],
    [{ action: 'type', text: 'value "with quotes"' }, 'type "value \\"with quotes\\"" into textbox "Registration"', 'Typed', '“Registration”'],
    [{ action: 'key', key: 'Enter' }, 'press Enter on button "Save"', 'Pressed', 'Enter on “Save”'],
    [{ action: 'select', value: 'new' }, 'select "new" in select "Condition"', 'Selected', '“Condition”'],
  ] as const) {
    expect(browserToolView('BrowserAct', input, 'done', result({ url: page, description: description + ' on ' + page + '; alert: Done' })))
      .toMatchObject({ verb, label, arrivedAt: false, location: null })
  }
  expect(browserToolView('BrowserAct', { action: 'acceptConfirm' }, 'done', result({ url: page, description: 'accept the next confirm on ' + page })).verb)
    .toBe('Armed next confirmation')
  const local = browserToolView('BrowserAct', { action: 'click', x: 40, y: 70 }, 'done', result({
    url: 'cat-browser-local://internal/index.html', description: 'click button "OK" on /project/index.html',
  }))
  expect(local).toMatchObject({ label: '“OK”', arrivedAt: false, location: null })
})

test('host interruptions and plain engine failures have readable diagnostics without a raw fallback', () => {
  const change = 'The page changed before the action completed'
  expect(browserToolView('BrowserAct', { action: 'click' }, 'failed', result({ error: change }, true)))
    .toMatchObject({ verb: 'Click interrupted', error: change })
  expect(browserToolView('BrowserRead', {}, 'failed', result('<tool_use_error>No browser page is open</tool_use_error>', true)))
    .toMatchObject({ verb: 'Page read failed', error: 'No browser page is open' })
  expect(browserToolView('BrowserScreenshot', {}, 'failed', result('{"broken":', true)))
    .toMatchObject({ verb: 'Screenshot failed', error: null })
  expect(browserToolView('BrowserAct', { action: 'hover' }, 'blocked', result('', true), 'Approval denied'))
    .toMatchObject({ verb: 'Hover blocked', error: 'Approval denied' })
})

test('screenshot dimensions come from its own result rather than the page viewport', () => {
  const image = { mediaType: 'image/png' as const, data: 'AAAA' }
  expect(browserToolView('BrowserScreenshot', {}, 'done', {
    ...result("Screenshot: 780 x 1688 pixels. BrowserAct points use this image's pixel coordinates."), images: [image],
  })).toEqual({ verb: 'Captured screenshot', image, meta: '780 × 1688 px' })
  expect(browserToolView('BrowserScreenshot', {}, 'done', result('Screenshot: 780 x 1688 pixels.')))
    .toEqual({ verb: 'Screenshot unavailable' })
  expect(browserToolView('BrowserScreenshot', {}, 'done', { ...result(''), images: [image] }).meta).toBeUndefined()
})
