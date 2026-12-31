import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { createFocusedTranscriptScroll, FOCUSED_PREVIOUS_OUTPUT_PEEK_PX as PEEK } from './focusedTranscriptScroll.js'
import {
  _forTest, compensatePanePrefix, reportPaneLayoutChange, flushPaneScrollCorrections,
} from './markdownScrollCoordinator.js'
import { registerTranscriptRowOffsets } from './transcriptRowNavigation.js'
import { selectCompositeChildWindow } from './compositeChildWindow.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterAll(async () => { await harness.teardown() })

function fixture(initialFollowing = true, reducedMotion = true) {
  const scroller = document.createElement('div')
  const column = document.createElement('div')
  scroller.append(column)
  document.body.append(scroller)
  let end = 1100
  Object.defineProperties(scroller, {
    clientHeight: { value: 500 }, clientWidth: { value: 300 },
    scrollHeight: { get: () => Math.max(500, end + Number.parseFloat(scroller.lastElementChild?.getAttribute('style')?.match(/: ([\d.]+)px/)?.[1] ?? '0')) },
  })
  scroller.getBoundingClientRect = () => ({ top: 80, left: 20 } as DOMRect)
  const addRow = (id: string, top: number) => {
    const row = document.createElement('div')
    row.setAttribute('data-row-key', id)
    row.getBoundingClientRect = () => ({ top: 80 + top - scroller.scrollTop } as DOMRect)
    column.append(row)
  }
  addRow('user', 1000)
  addRow('answer', 1050)
  const controller = createFocusedTranscriptScroll(scroller, { initialFollowing, reducedMotion: () => reducedMotion })
  scroller.lastElementChild!.getBoundingClientRect = () => ({ top: 80 + end - scroller.scrollTop } as DOMRect)
  return { scroller, controller, addRow, setEnd: (value: number) => { end = value },
    space: () => (scroller.lastElementChild as HTMLElement).style.getPropertyValue('--focused-transcript-space-height') || '0px',
    cleanup: () => { controller.dispose(); scroller.remove() } }
}

test('reserves a viewport with scroller-relative row geometry, follows overflow and keeps the reader at the end of a followed answer', () => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.space()).toBe(`${400 - PEEK}px`)
  expect(f.scroller.scrollTop).toBe(1000 - PEEK)
  f.setEnd(1800)
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.space()).toBe('0px')
  expect(f.scroller.scrollTop).toBe(1300)
  f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
  expect(f.scroller.scrollTop).toBe(1300)
  expect(f.space()).toBe('0px')
  f.cleanup()
})

test('an answer that overflows only at completion returns to the message', () => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.scroller.scrollTop).toBe(1000 - PEEK)
  f.setEnd(1800)
  f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
  expect(f.scroller.scrollTop).toBe(1000 - PEEK)
  expect(f.space()).toBe('0px')
  f.cleanup()
})

test('a new send after a followed answer lands its own answer again', () => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: 'user' })
  f.setEnd(1800)
  f.controller.update({ generating: true, userRowId: 'user' })
  f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
  f.addRow('next', 1800)
  f.addRow('next-answer', 1850)
  f.setEnd(1900)
  f.controller.update({ generating: true, userRowId: 'next' })
  expect(f.scroller.scrollTop).toBe(1800 - PEEK)
  f.setEnd(2600)
  f.controller.update({ generating: false, userRowId: 'next', answerRowId: 'next-answer' })
  expect(f.scroller.scrollTop).toBe(1800 - PEEK)
  f.cleanup()
})

test('a sent message rests below the top so the end of the previous output stays visible', () => {
  const f = fixture()
  f.addRow('previous-answer-end', 1000 - 30)
  f.controller.update({ generating: true, userRowId: 'user' })
  const userTop = f.scroller.querySelector<HTMLElement>('[data-row-key="user"]')!.getBoundingClientRect().top - 80
  const previousTop = f.scroller.querySelector<HTMLElement>('[data-row-key="previous-answer-end"]')!.getBoundingClientRect().top - 80
  expect(userTop).toBe(PEEK)
  expect(previousTop).toBeGreaterThanOrEqual(0)
  f.cleanup()
})

test('initial binding preserves retained position; new send resumes', () => {
  const f = fixture(false)
  f.scroller.scrollTop = 70
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.scroller.scrollTop).toBe(70)
  expect(f.controller.isFollowing()).toBe(false)
  f.addRow('new', 1100)
  f.setEnd(1200)
  f.controller.update({ generating: true, userRowId: 'new' })
  expect(f.controller.isFollowing()).toBe(true)
  expect(f.scroller.scrollTop).toBe(1100 - PEEK)
  f.cleanup()
})

test('replacing Welcome with the transcript keeps the reservation below the conversation', () => {
  const f = fixture()
  // React replaces the Welcome sibling after the controller has attached.
  const column = f.scroller.firstElementChild!
  column.remove()
  f.scroller.append(column)
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.scroller.firstElementChild === column).toBe(true)
  expect(f.scroller.lastElementChild?.className).toBe('focused-transcript-space')
  expect(f.space()).toBe(`${400 - PEEK}px`)
  f.cleanup()
})

test('a short first turn reserves from content height, not the viewport-sized scrollHeight', () => {
  const f = fixture()
  f.addRow('first-user', 0)
  f.setEnd(100)
  f.controller.update({ generating: true, userRowId: 'first-user' })
  expect(f.space()).toBe(`${400 - PEEK}px`)
  f.controller.update({ generating: true, userRowId: 'first-user' })
  expect(f.space()).toBe(`${400 - PEEK}px`)
  f.cleanup()
})

for (const kind of ['wheel', 'touch', 'ArrowUp', 'PageUp', 'Home', 'scrollbar']) {
  test(`${kind} immediately cancels send motion and geometry cannot reacquire`, async () => {
    const f = fixture(true, false)
    f.controller.update({ generating: true, userRowId: 'user' })
    f.addRow('new', 1100)
    f.controller.update({ generating: true, userRowId: 'new' })
    const event = kind === 'wheel' ? new WheelEvent('wheel', { deltaY: -0.01 })
      : kind === 'touch' ? new Event('touchmove')
        : kind === 'scrollbar' ? new PointerEvent('pointerdown', { clientX: 325 })
          : new KeyboardEvent('keydown', { key: kind })
    f.scroller.dispatchEvent(event)
    expect(f.controller.isFollowing()).toBe(false)
    const position = f.scroller.scrollTop
    f.setEnd(1900)
    f.controller.update({ generating: true, userRowId: 'new' })
    await harness.nextFrame()
    expect(f.scroller.scrollTop).toBe(position)
    expect(f.controller.isFollowing()).toBe(false)
    f.scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 1 }))
    f.scroller.scrollTop = f.scroller.scrollHeight - f.scroller.clientHeight
    f.scroller.dispatchEvent(new Event('scroll'))
    expect(f.controller.isFollowing()).toBe(true)
    f.cleanup()
  })
}

test('programmatic scroll stays following; completion has exactly zero reserved height', async () => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: 'user' })
  f.scroller.dispatchEvent(new Event('scroll'))
  expect(f.controller.isFollowing()).toBe(true)
  f.controller.update({ generating: false, userRowId: 'user' })
  expect(f.space()).toBe('0px')
  expect(f.scroller.scrollHeight).toBe(1100)
  f.cleanup()
  expect(_forTest.isPaneAttached(f.scroller)).toBe(false)
  expect(f.scroller.querySelector('.focused-transcript-space')).toBeNull()
  f.scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }))
  expect(f.controller.isFollowing()).toBe(true)
  await harness.nextFrame()
})

test('pooled correction reaching the end does not resume a released reader', () => {
  const f = fixture(false)
  f.controller.update({ generating: true, userRowId: 'user' })
  compensatePanePrefix(f.scroller, f.scroller.scrollHeight - f.scroller.clientHeight)
  f.scroller.dispatchEvent(new Event('scroll'))
  expect(f.controller.isFollowing()).toBe(false)
  f.cleanup()
})

test('a browser scroll event caused by document shrink cannot reacquire after an upward wheel', () => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: 'user' })
  f.scroller.dispatchEvent(new Event('scroll'))
  f.scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -0.01 }))
  f.setEnd(1000)
  f.scroller.scrollTop = f.scroller.scrollHeight - f.scroller.clientHeight
  f.scroller.dispatchEvent(new Event('scroll'))
  expect(f.controller.isFollowing()).toBe(false)
  f.cleanup()
})

test('opening a work disclosure preserves the reader position through its layout change', () => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: 'user' })
  const head = document.createElement('button')
  head.className = 'focused-step-head'
  f.scroller.firstElementChild!.append(head)
  head.click()
  const top = f.scroller.scrollTop
  f.setEnd(1800)
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.controller.isFollowing()).toBe(false)
  expect(f.scroller.scrollTop).toBe(top)
  f.cleanup()
})

for (const input of ['wheel', 'PageDown']) test(`${input} at the live end resumes after a disclosure without a scroll event`, () => {
  const f = fixture()
  f.setEnd(1800)
  f.controller.update({ generating: true, userRowId: 'user' })
  const head = document.createElement('button')
  head.className = 'focused-step-head'
  f.scroller.firstElementChild!.append(head)
  head.click()
  expect(f.controller.isFollowing()).toBe(false)
  // Already at the end: the browser has no distance to move and emits no scroll.
  f.scroller.dispatchEvent(input === 'wheel' ? new WheelEvent('wheel', { deltaY: 1 })
    : new KeyboardEvent('keydown', { key: input }))
  f.setEnd(2000)
  f.controller.update({ generating: true, userRowId: 'user' })
  expect(f.scroller.scrollTop).toBe(1500)
  expect(f.controller.isFollowing()).toBe(true)
  f.cleanup()
})

test('animated collapse ends at zero and dispose cancels outstanding motion', async () => {
  const f = fixture(true, false)
  f.controller.update({ generating: true, userRowId: 'user' })
  f.controller.update({ generating: false, userRowId: 'user' })
  await new Promise(resolve => setTimeout(resolve, 370))
  expect(f.space()).toBe('0px')
  f.controller.update({ generating: true, userRowId: 'user' })
  f.addRow('new', 1100)
  f.controller.update({ generating: true, userRowId: 'new' })
  f.cleanup()
  const top = f.scroller.scrollTop
  await harness.nextFrame()
  expect(f.scroller.scrollTop).toBe(top)
  expect(_forTest.isPaneAttached(f.scroller)).toBe(false)
})

for (const input of ['wheel', 'PageDown']) {
  test(`completed answers permit downward reading with ${input}`, async () => {
    const f = fixture()
    try {
      f.controller.update({ generating: true, userRowId: 'user' })
      f.setEnd(2400)
      f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
      expect(f.scroller.scrollTop).toBe(1000 - PEEK)
      f.scroller.dispatchEvent(input === 'wheel' ? new WheelEvent('wheel', { deltaY: 100 }) : new KeyboardEvent('keydown', { key: input }))
      f.scroller.scrollTop = 1200
      f.scroller.dispatchEvent(new Event('scroll'))
      await harness.nextFrame()
      await harness.nextFrame()
      expect(f.scroller.scrollTop).toBe(1200)
      expect(f.controller.isFollowing()).toBe(false)
    } finally { f.cleanup() }
  })
}

test('resume during completion clears reserved space instead of cancelling its cleanup', async () => {
  const f = fixture(true, false)
  try {
    f.controller.update({ generating: true, userRowId: 'user' })
    expect(f.space()).toBe(`${400 - PEEK}px`)
    f.controller.release()
    f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
    f.controller.resume()
    expect(f.space()).toBe('0px')
    await new Promise(resolve => setTimeout(resolve, 370))
    expect(f.space()).toBe('0px')
  } finally { f.cleanup() }
})

test('completion uses virtual offsets when a long answer has unmounted both message roots', () => {
  const f = fixture()
  const entries = [{ key: 'user', height: 60 }, { key: 'work', height: 1800 }, { key: 'answer', height: 2200 }, { key: 'result', height: 30 }]
  expect(selectCompositeChildWindow(entries, 3590, 500).start).toBe(2)
  const unregister = registerTranscriptRowOffsets(f.scroller, key => key === 'user' ? 1000 : null)
  try {
    f.controller.update({ generating: true, userRowId: 'user' })
    f.setEnd(5090)
    f.scroller.querySelector('[data-row-key="user"]')!.remove()
    f.scroller.querySelector('[data-row-key="answer"]')!.remove()
    f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
    expect(f.scroller.scrollTop).toBe(1000 - PEEK)
  } finally { unregister(); f.cleanup() }
})

// Count real text traversal with injected boxes. These are operation counts,
// not evidence about native browser layout or elapsed renderer time.
function countedFixture(reducedMotion = true) {
  const f = fixture(true, reducedMotion)
  const originalRange = document.createRange.bind(document)
  const raf = globalThis.requestAnimationFrame
  const cancel = globalThis.cancelAnimationFrame
  let frames: FrameRequestCallback[] = []
  let reads = 0
  let prefix = 0
  const disclosure = document.createElement('div')
  disclosure.setAttribute('aria-hidden', 'false')
  f.scroller.firstElementChild!.append(disclosure)
  for (let i = 0; i < 1200; i++) {
    const p = document.createElement('p')
    p.textContent = `Reading paragraph ${i}`
    p.dataset.last = String(i === 1199)
    disclosure.append(p)
  }
  document.createRange = () => {
    const range = originalRange()
    range.getBoundingClientRect = () => {
      reads++
      const top = range.startContainer.parentElement?.dataset.last === 'true'
        ? 80 + 1320 + prefix - f.scroller.scrollTop : -100
      return { top, bottom: top + 20, height: 20 } as DOMRect
    }
    return range
  }
  globalThis.requestAnimationFrame = cb => { frames.push(cb); return frames.length }
  globalThis.cancelAnimationFrame = () => {}
  return {
    ...f,
    reads: () => reads,
    resetReads: () => { reads = 0 },
    moveText: (delta: number) => { prefix += delta },
    flush: (now = performance.now()) => {
      const pending = frames
      frames = []
      for (const cb of pending) cb(now)
    },
    cleanup: () => {
      f.cleanup()
      document.createRange = originalRange
      globalThis.requestAnimationFrame = raf
      globalThis.cancelAnimationFrame = cancel
    },
  }
}

test('active overflowing output delegates bottom following without Range scans and remembers being carried', () => {
  const f = countedFixture()
  try {
    // Exactly the sent-message resting position, with no reservation. Its
    // initial write has not yet carried the reader beyond the prompt.
    f.setEnd(1000 - PEEK + 500)
    f.controller.update({ generating: true, userRowId: 'user' })
    f.flush()
    f.resetReads()
    for (let i = 0; i < 20; i++) {
      f.setEnd(1800 + i * 20)
      reportPaneLayoutChange(f.scroller)
      flushPaneScrollCorrections(f.scroller)
      f.flush()
      f.scroller.dispatchEvent(new Event('scroll'))
    }
    expect(f.scroller.scrollTop).toBe(1680)
    expect(f.reads()).toBe(0)
    f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
    f.flush()
    expect(f.scroller.scrollTop).toBe(1680)
    expect(f.space()).toBe('0px')
  } finally { f.cleanup() }
})

test('release establishes a reading anchor before disclosure reflow without waiting for a scroll event', () => {
  const f = countedFixture()
  try {
    f.setEnd(1800)
    f.controller.update({ generating: true, userRowId: 'user' })
    f.flush()
    f.resetReads()
    f.controller.release()
    expect(f.reads()).toBeGreaterThanOrEqual(1200)
    f.moveText(24)
    f.setEnd(1824)
    reportPaneLayoutChange(f.scroller)
    flushPaneScrollCorrections(f.scroller)
    f.flush()
    expect(f.scroller.scrollTop).toBe(1324)
    expect(f.controller.isFollowing()).toBe(false)
    f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
    f.flush()
    expect(f.scroller.scrollTop).toBe(1324)
  } finally { f.cleanup() }
})

test('reserved sent-message space does not acquire bottom ownership or falsely mark a short turn carried', () => {
  const f = countedFixture()
  try {
    f.controller.update({ generating: true, userRowId: 'user' })
    f.flush()
    f.resetReads()
    f.setEnd(1120)
    reportPaneLayoutChange(f.scroller)
    flushPaneScrollCorrections(f.scroller)
    expect(f.scroller.scrollTop).toBe(1000 - PEEK)
    f.flush()
    expect(f.reads()).toBeGreaterThanOrEqual(1200)
    f.setEnd(1800)
    f.controller.update({ generating: false, userRowId: 'user', answerRowId: 'answer' })
    f.flush()
    expect(f.scroller.scrollTop).toBe(1000 - PEEK)
    expect(f.space()).toBe('0px')
  } finally { f.cleanup() }
})

test('a pending send animation retains navigation ownership during an early coordinator flush', () => {
  const f = countedFixture(false)
  try {
    f.setEnd(1800)
    f.controller.update({ generating: true, userRowId: 'user' })
    f.addRow('next', 1800)
    f.setEnd(2600)
    f.controller.update({ generating: true, userRowId: 'next' })
    const top = f.scroller.scrollTop
    reportPaneLayoutChange(f.scroller)
    flushPaneScrollCorrections(f.scroller)
    expect(f.scroller.scrollTop).toBe(top)
    f.flush(performance.now() + 500)
    expect(f.scroller.scrollTop).toBe(2100)
  } finally { f.cleanup() }
})

test('closing a detail near the end keeps the reader where they are until they scroll', async () => {
  const f = fixture(false)
  f.controller.update({ generating: false, userRowId: 'user' })
  const head = document.createElement('button')
  head.className = 'focused-line-head'
  head.setAttribute('aria-expanded', 'true')
  f.scroller.firstElementChild!.append(head)
  f.scroller.scrollTop = 600
  head.click()
  // The detail is gone: 200px less content than the view needs.
  f.setEnd(900)
  await new Promise(resolve => setTimeout(resolve, 560))
  expect(f.scroller.scrollTop).toBe(600)
  expect(f.space()).toBe('200px')
  // Reaching the end of that space is not reaching the end of the output.
  f.scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 10 }))
  f.scroller.dispatchEvent(new Event('scroll'))
  expect(f.controller.isFollowing()).toBe(false)
  expect(f.space()).toBe('200px')
  f.scroller.scrollTop = 450
  f.scroller.dispatchEvent(new Event('scroll'))
  expect(f.space()).toBe('50px')
  f.scroller.scrollTop = 300
  f.scroller.dispatchEvent(new Event('scroll'))
  expect(f.space()).toBe('0px')
  f.cleanup()
})

test.each(['focused-step-head', 'browser-tool-line', 'memory-recall-line'])('opening %s while following stops at the row and adds no space', name => {
  const f = fixture()
  f.controller.update({ generating: true, userRowId: null })
  const head = document.createElement('button')
  head.className = name
  head.setAttribute('aria-expanded', 'false')
  f.scroller.firstElementChild!.append(head)
  const before = f.scroller.scrollTop
  head.click()
  expect(f.controller.isFollowing()).toBe(false)
  f.setEnd(1900)
  f.controller.update({ generating: true, userRowId: null })
  expect(f.scroller.scrollTop).toBe(before)
  expect(f.space()).toBe('0px')
  // Asking for the end again takes the reader there.
  f.controller.resume()
  expect(f.scroller.scrollTop).toBe(1400)
  f.cleanup()
})
