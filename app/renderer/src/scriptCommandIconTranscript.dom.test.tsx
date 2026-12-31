import { afterAll, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { codeModeBackgroundFixture } from './codeModeBackgroundFixture.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { TranscriptModeContext } from './transcriptMode.js'
import { TranscriptRowsView } from './TranscriptView.js'
import type { NestedToolUseRow } from './transcriptProjector.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterAll(async () => { await harness.teardown() })

test('Script marks follow observed and settled calls in Full and Focused transcripts', async () => {
  const fixture = codeModeBackgroundFixture('command-icons')
  const view = (mode: 'full' | 'focused', preceding?: NestedToolUseRow) => {
    const [user, ...rows] = fixture.rows()
    return <TranscriptModeContext.Provider value={{ mode, setMode() {} }}>
      <TranscriptRowsView rows={[user!, ...(preceding ? [preceding] : []), ...rows]} turnLive />
    </TranscriptModeContext.Provider>
  }
  const full = await harness.mount(view('full'))
  const focused = await harness.mount(view('focused'))
  const header = () => full.container.querySelector('.code-mode-disclosure')!
  const focusMark = () => focused.container.querySelector('.focused-step-gutter .code-mode-identity')!
  const expectKind = (kind: string) => {
    expect(header().closest('.code-mode')?.getAttribute('data-script-icon')).toBe(kind)
    expect(header().querySelector('.code-mode-mark svg')?.getAttribute('width')).toBe('14')
    expect(header().querySelector('.code-mode-word')?.textContent).toMatch(/^script$/i)
    expect(focusMark().getAttribute('data-script-icon')).toBe(kind)
    expect(focusMark().querySelector('svg')?.getAttribute('width')).toBe('17')
  }
  try {
    expectKind('script')
    fixture.start('read', 'Read', 2)
    fixture.finish('read', 'File content')
    await full.render(view('full'))
    await focused.render(view('focused'))
    expectKind('read')

    const script = fixture.row()
    const preceding: NestedToolUseRow = {
      ...script, id: 'done', toolUseId: 'done', messageId: 'done', status: 'success',
      toolName: 'Bash', toolFamily: 'bash', input: { command: 'pwd' }, children: [],
      result: { content: '/repo', isError: false, diff: null },
    }
    await focused.render(view('focused', preceding))
    expect([...focused.container.querySelectorAll('.focused-step-gutter .code-mode-identity')].map(mark => mark.getAttribute('data-script-icon'))).toEqual(['bash', 'read'])
    await focused.render(view('focused'))

    fixture.receipt('completed', [
      { toolUseId: 'read', name: 'Read', input: { file_path: '/repo/a' }, status: 'completed', line: 2 },
      { toolUseId: 'search', name: 'Bash', input: { command: 'rg pattern /repo' }, status: 'completed', line: 4 },
    ])
    await full.render(view('full'))
    await focused.render(view('focused'))
    expectKind('read+search')
    const fullMask = header().querySelector('mask')?.id
    const focusedMask = focusMark().querySelector('mask')?.id
    expect(fullMask).toBeTruthy()
    expect(focusedMask).toBeTruthy()
    expect(fullMask).not.toBe(focusedMask)
  } finally {
    await act(async () => { await harness.nextFrame() })
    await full.unmount()
    await focused.unmount()
  }
})
