import { describe, expect, test } from 'bun:test'
import {
  COMPOSITE_CHILD_OVERSCAN,
  MAX_MOUNTED_COMPOSITE_CHILDREN,
  MAX_RETAINED_CHILD_MEASUREMENTS,
  compositeChildOffset,
  createCompositeChildState,
  reduceCompositeChildState,
  sameCompositeChildWindow,
  selectCompositeChildEntries,
  selectCompositeChildWindow,
  selectInitialCompositeChildWindow,
  withLiveChildHeights,
  type CompositeChildEntry,
} from './compositeChildWindow.js'

function keysOf(count: number, prefix = 'k'): string[] {
  return Array.from({ length: count }, (_unused, index) => `${prefix}${index}`)
}

function uniformEntries(count: number, height: number): CompositeChildEntry[] {
  return selectCompositeChildEntries(keysOf(count), height, createCompositeChildState())
}

function totalHeight(entries: readonly CompositeChildEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.height, 0)
}

describe('selectCompositeChildEntries', () => {
  test('reuses entries when keys and effective heights match', () => {
    const state = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured',
      measurements: [{ key: 'k1', height: 44.5 }],
    })
    const previous = selectCompositeChildEntries(keysOf(3), 120, state)
    expect(selectCompositeChildEntries(keysOf(3), 120, state, previous)).toBe(previous)

    const updatedState = reduceCompositeChildState(state, {
      kind: 'measured',
      measurements: [{ key: 'k1', height: 44.75 }],
    })
    const measured = selectCompositeChildEntries(keysOf(3), 120, updatedState, previous)
    expect(measured[0]).toBe(previous[0])
    expect(measured[1]).not.toBe(previous[1])
    expect(measured[1]?.height).toBe(44.75)
    expect(measured[2]).toBe(previous[2])

    const estimated = selectCompositeChildEntries(keysOf(3), 121.5, updatedState, measured)
    expect(estimated[0]).not.toBe(measured[0])
    expect(estimated[0]?.height).toBe(122)
    expect(estimated[1]).toBe(measured[1])
    expect(estimated[2]).not.toBe(measured[2])
    expect(estimated[2]?.height).toBe(122)
  })

  test('reuses a stable prefix on append and truncate and respects reordered keys', () => {
    const state = createCompositeChildState()
    const previous = selectCompositeChildEntries(keysOf(3), 120, state)

    const appended = selectCompositeChildEntries(keysOf(4), 120, state, previous)
    expect(appended.map(entry => entry.key)).toEqual(keysOf(4))
    for (const [index, entry] of previous.entries()) {
      expect(appended[index]).toBe(entry)
    }

    const truncated = selectCompositeChildEntries(keysOf(2), 120, state, appended)
    expect(truncated.map(entry => entry.key)).toEqual(keysOf(2))
    expect(truncated[0]).toBe(appended[0])
    expect(truncated[1]).toBe(appended[1])

    const reordered = selectCompositeChildEntries(['k1', 'k0'], 120, state, truncated)
    expect(reordered.map(entry => entry.key)).toEqual(['k1', 'k0'])
    expect(reordered[0]).toEqual(truncated[1])
    expect(reordered[1]).toEqual(truncated[0])
  })
})

describe('withLiveChildHeights', () => {
  test('preserves unchanged entries in a measured block near the end', () => {
    const entries = uniformEntries(400, 120)
    const originals = [...entries]
    const measurements = entries.slice(390).map(entry => ({ key: entry.key, height: entry.height }))
    expect(withLiveChildHeights(entries, measurements, 390)).toBe(entries)

    measurements[4] = { key: 'k394', height: 88.25 }
    const updated = withLiveChildHeights(entries, measurements, 390)
    expect(updated).not.toBe(entries)
    expect(updated[394]).toEqual({ key: 'k394', height: 88.25 })
    expect(updated[394]).not.toBe(originals[394])
    for (const [index, original] of originals.entries()) {
      expect(entries[index]).toBe(original)
      if (index !== 394) expect(updated[index]).toBe(original)
    }
    expect(entries).toEqual(uniformEntries(400, 120))
  })

  test('a stale or discontinuous measurement hint has the same result as no hint', () => {
    const entries = uniformEntries(400, 120)
    const cases = [
      { start: 389, measurements: [{ key: 'k390', height: 44.5 }] },
      { start: 390, measurements: [{ key: 'k390', height: 44.5 }, { key: 'k392', height: 88.25 }] },
      { start: 390, measurements: [{ key: 'k390', height: 44.5 }, { key: 'k2', height: 88.25 }] },
      { start: 390, measurements: [{ key: 'k390', height: 44.5 }, { key: 'k390', height: 44.75 }] },
      { start: 390, measurements: [{ key: 'k390', height: 44.5 }, { key: 'missing', height: 200 }] },
    ]
    for (const { start, measurements } of cases) {
      expect(withLiveChildHeights(entries, measurements, start)).toEqual(withLiveChildHeights(entries, measurements))
    }
    const repeated = cases[3]!
    expect(withLiveChildHeights(entries, repeated.measurements, repeated.start)[390]?.height).toBe(44.75)
  })

  test('returns the original entries when no measured height changes', () => {
    const entries = uniformEntries(4, 120)

    expect(withLiveChildHeights(entries, [])).toBe(entries)
    expect(withLiveChildHeights(entries, [
      { key: 'k1', height: 120 },
      { key: 'missing', height: 200 },
    ])).toBe(entries)
  })

  test('replaces only changed entries and preserves the latest fractional measurements', () => {
    const entries = uniformEntries(5, 120)
    const originals = [...entries]
    const updated = withLiveChildHeights(entries, [
      { key: 'k1', height: 44.5 },
      { key: 'k3', height: 88.25 },
      { key: 'k1', height: 44.75 },
    ])

    expect(updated).not.toBe(entries)
    expect(updated).toEqual([
      { key: 'k0', height: 120 },
      { key: 'k1', height: 44.75 },
      { key: 'k2', height: 120 },
      { key: 'k3', height: 88.25 },
      { key: 'k4', height: 120 },
    ])
    expect(updated[0]).toBe(originals[0])
    expect(updated[1]).not.toBe(originals[1])
    expect(updated[2]).toBe(originals[2])
    expect(updated[3]).not.toBe(originals[3])
    expect(updated[4]).toBe(originals[4])
    expect(entries).toEqual(uniformEntries(5, 120))
    expect(originals).toEqual(uniformEntries(5, 120))
    for (const [index, original] of originals.entries()) {
      expect(entries[index]).toBe(original)
    }
  })
})

describe('selectInitialCompositeChildWindow', () => {
  test('a container under the ceiling mounts all of its children', () => {
    const entries = uniformEntries(12, 120)
    const first = selectInitialCompositeChildWindow(entries)

    expect(first).toEqual({
      start: 0,
      end: 12,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
    })
  })

  test('a container over the ceiling mounts the prefix and stands the rest off', () => {
    const entries = uniformEntries(5_000, 120)
    const first = selectInitialCompositeChildWindow(entries)

    expect(first.start).toBe(0)
    expect(first.end).toBe(MAX_MOUNTED_COMPOSITE_CHILDREN)
    expect(first.topSpacerHeight).toBe(0)
    // The unmounted remainder still occupies its full height, so the scroller
    // reports the size of the whole container, not of the mounted slice.
    expect(first.bottomSpacerHeight).toBe((5_000 - MAX_MOUNTED_COMPOSITE_CHILDREN) * 120)
  })

  test('an empty container has no window and no spacers', () => {
    expect(selectInitialCompositeChildWindow([])).toEqual({
      start: 0,
      end: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
    })
  })
})

describe('selectCompositeChildWindow', () => {
  test('fractional measured rows retain identical total geometry when a window changes', () => {
    const keys = keysOf(200)
    const actualHeight = 44.75
    const gap = 8
    const state = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured', measurements: keys.map(key => ({ key, height: actualHeight })),
    })
    const entries = selectCompositeChildEntries(keys, 120, state)
    for (const offset of [0, 1000, 1040, 4000]) {
      const window = selectCompositeChildWindow(entries, offset, 800, 400, 80, gap)
      const boxes = window.end - window.start +
        Number(window.topSpacerHeight > 0) + Number(window.bottomSpacerHeight > 0)
      const rendered = window.topSpacerHeight + window.bottomSpacerHeight +
        (window.end - window.start) * actualHeight + (boxes - 1) * gap
      expect(rendered).toBe(200 * actualHeight + 199 * gap)
    }
  })

  test('exact nested gaps keep total geometry invariant across window boundaries', () => {
    const entries = uniformEntries(200, 120)
    const gap = 8
    for (const offset of [0, 1559, 1561, 10_000, 30_000]) {
      const window = selectCompositeChildWindow(entries, offset, 800, 400, 80, gap)
      const boxes = window.end - window.start +
        Number(window.topSpacerHeight > 0) + Number(window.bottomSpacerHeight > 0)
      expect(window.topSpacerHeight + window.bottomSpacerHeight +
        (window.end - window.start) * 120 + (boxes - 1) * gap).toBe(25_592)
    }
  })

  test('at the top of the pane it mounts from the first child', () => {
    const window = selectCompositeChildWindow(uniformEntries(5_000, 120), 0, 800)

    expect(window.start).toBe(0)
    expect(window.topSpacerHeight).toBe(0)
    expect(window.end).toBeGreaterThan(0)
    expect(window.end).toBeLessThanOrEqual(MAX_MOUNTED_COMPOSITE_CHILDREN)
  })

  test('the mounted range tracks the scroll offset and the spacers follow it', () => {
    const entries = uniformEntries(5_000, 120)
    const window = selectCompositeChildWindow(entries, 60_000, 800)

    // The first child whose bottom edge reaches the overscan boundary.
    expect(window.start).toBe(Math.floor((60_000 - COMPOSITE_CHILD_OVERSCAN) / 120))
    expect(window.topSpacerHeight).toBe(window.start * 120)
    expect(window.bottomSpacerHeight).toBe((5_000 - window.end) * 120)
    // Nothing is lost: the mounted range plus both spacers is the whole thing.
    expect(
      window.topSpacerHeight +
        (window.end - window.start) * 120 +
        window.bottomSpacerHeight,
    ).toBe(totalHeight(entries))
  })

  test('the window covers the whole viewport for the shortest child kind', () => {
    // The tool-run member row is the smallest child any container has. The
    // ceiling must still reach past the bottom of an 800px viewport, or a run
    // scrolled into view would render blank below the fold.
    const entries = uniformEntries(5_000, 28)
    const window = selectCompositeChildWindow(entries, 10_000, 800)
    const mountedTop = window.topSpacerHeight
    const mountedBottom = mountedTop + (window.end - window.start) * 28

    expect(mountedTop).toBeLessThanOrEqual(10_000)
    expect(mountedBottom).toBeGreaterThanOrEqual(10_000 + 800)
  })

  test('a fixed viewport keeps a fixed bound as the child count grows ten times', () => {
    const small = selectCompositeChildWindow(uniformEntries(500, 120), 0, 800)
    const large = selectCompositeChildWindow(uniformEntries(5_000, 120), 0, 800)
    const huge = selectCompositeChildWindow(uniformEntries(50_000, 120), 0, 800)

    expect(large.end - large.start).toBe(small.end - small.start)
    expect(huge.end - huge.start).toBe(small.end - small.start)
    expect(huge.end - huge.start).toBeLessThanOrEqual(MAX_MOUNTED_COMPOSITE_CHILDREN)
  })

  test('a container scrolled entirely past keeps one child mounted', () => {
    const entries = uniformEntries(400, 120)
    const window = selectCompositeChildWindow(entries, 10_000_000, 800)

    expect(window.end - window.start).toBe(1)
    expect(window.end).toBeLessThanOrEqual(entries.length)
  })

  test('an empty container selects an empty window', () => {
    expect(selectCompositeChildWindow([], 0, 800)).toEqual({
      start: 0,
      end: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
    })
  })

  test('measured heights, not estimates, decide the range', () => {
    // A container whose children turned out to be four times the estimate must
    // mount a quarter as many for the same viewport.
    const estimated = selectCompositeChildWindow(uniformEntries(1_000, 100), 0, 800)
    const measured = selectCompositeChildWindow(uniformEntries(1_000, 400), 0, 800)

    expect(measured.end).toBeLessThan(estimated.end)
    expect(measured.bottomSpacerHeight).toBeGreaterThan(estimated.bottomSpacerHeight)
  })
})

describe('reduceCompositeChildState', () => {
  test('a measurement replaces the estimate for that child only', () => {
    const state = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured',
      measurements: [{ key: 'k1', height: 640 }],
    })
    const entries = selectCompositeChildEntries(keysOf(3), 120, state)

    expect(entries).toEqual([
      { key: 'k0', height: 120 },
      { key: 'k1', height: 640 },
      { key: 'k2', height: 120 },
    ])
  })

  test('re-reporting a height a child already had returns the same state object', () => {
    const first = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured',
      measurements: [{ key: 'k0', height: 200 }],
    })
    const again = reduceCompositeChildState(first, {
      kind: 'measured',
      measurements: [{ key: 'k0', height: 200 }],
    })

    expect(again).toBe(first)
  })

  test('a zero or negative measurement is ignored', () => {
    const state = createCompositeChildState()
    const next = reduceCompositeChildState(state, {
      kind: 'measured',
      measurements: [
        { key: 'k0', height: 0 },
        { key: 'k1', height: -12 },
        { key: 'k2', height: Number.NaN },
      ],
    })

    expect(next).toBe(state)
  })

  test('retained measurements are capped, evicting the least recently measured', () => {
    // Scrolling through a very large container measures every child it passes.
    // Without the cap the measurement map becomes the unbounded structure the
    // mounted DOM stopped being.
    let state = createCompositeChildState()
    for (let index = 0; index < MAX_RETAINED_CHILD_MEASUREMENTS + 500; index += 1) {
      state = reduceCompositeChildState(state, {
        kind: 'measured',
        measurements: [{ key: `k${index}`, height: 100 + index }],
      })
    }

    expect(state.heights.size).toBe(MAX_RETAINED_CHILD_MEASUREMENTS)
    expect(state.heights.has('k0')).toBe(false)
    expect(state.heights.has(`k${MAX_RETAINED_CHILD_MEASUREMENTS + 499}`)).toBe(true)
  })

  test('re-measuring an old child renews it against eviction', () => {
    let state = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured',
      measurements: [{ key: 'oldest', height: 100 }],
    })
    for (let index = 0; index < MAX_RETAINED_CHILD_MEASUREMENTS - 1; index += 1) {
      state = reduceCompositeChildState(state, {
        kind: 'measured',
        measurements: [{ key: `k${index}`, height: 100 }],
      })
    }
    // Touching it again moves it to the end of the eviction order.
    state = reduceCompositeChildState(state, {
      kind: 'measured',
      measurements: [{ key: 'oldest', height: 101 }],
    })
    state = reduceCompositeChildState(state, {
      kind: 'measured',
      measurements: [{ key: 'newcomer', height: 100 }],
    })

    expect(state.heights.has('oldest')).toBe(true)
    expect(state.heights.has('k0')).toBe(false)
  })

  test('a height retained for a departed child is never read back', () => {
    const state = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured',
      measurements: [{ key: 'gone', height: 900 }],
    })

    expect(selectCompositeChildEntries(['k0'], 120, state)).toEqual([
      { key: 'k0', height: 120 },
    ])
  })
})

describe('sameCompositeChildWindow', () => {
  test('distinguishes a moved range from an unchanged one', () => {
    const entries = uniformEntries(5_000, 120)
    const top = selectCompositeChildWindow(entries, 0, 800)

    expect(sameCompositeChildWindow(top, selectCompositeChildWindow(entries, 0, 800))).toBe(
      true,
    )
    expect(
      sameCompositeChildWindow(top, selectCompositeChildWindow(entries, 9_000, 800)),
    ).toBe(false)
  })
})

/**
 * Review finding: insertion order was renewed only when a height CHANGED, so a
 * mounted child whose height is stable aged like an unmounted one. Eviction
 * could then drop it while it was still on screen, and the model handed it the
 * estimate while the DOM rendered its real height.
 */
describe('eviction never drops a mounted child', () => {
  test('a stable child measured in the overflowing batch is not the eviction candidate', () => {
    const stable = Array.from({ length: 80 }, (_, index) => ({
      key: `a${index}`,
      height: 30,
    }))
    // Oldest entries in the map, and their height never changes again.
    let state = reduceCompositeChildState(createCompositeChildState(), {
      kind: 'measured',
      measurements: stable,
    })
    // Fill exactly to the ceiling with newer, unrelated children.
    state = reduceCompositeChildState(state, {
      kind: 'measured',
      measurements: Array.from(
        { length: MAX_RETAINED_CHILD_MEASUREMENTS - stable.length },
        (_, index) => ({ key: `b${index}`, height: 50 }),
      ),
    })
    expect(state.heights.size).toBe(MAX_RETAINED_CHILD_MEASUREMENTS)

    // One flush reporting every mounted child: the stable ones at the height
    // they already had, plus enough new ones to overflow. Reporting an
    // unchanged height renews nothing, so the stable keys are still the oldest.
    state = reduceCompositeChildState(state, {
      kind: 'measured',
      measurements: [
        ...stable,
        ...Array.from({ length: 80 }, (_, index) => ({
          key: `c${index}`,
          height: 70,
        })),
      ],
    })

    expect(state.heights.size).toBeLessThanOrEqual(MAX_RETAINED_CHILD_MEASUREMENTS)
    for (const measurement of stable) {
      expect(state.heights.get(measurement.key)).toBe(30)
    }
  })
})

describe('compositeChildOffset', () => {
  test('returns the offset of the first matching child including preceding gaps', () => {
    const entries = [
      { key: 'a', height: 10.25 },
      { key: 'b', height: 20.5 },
      { key: 'c', height: 30.75 },
      { key: 'b', height: 40 },
    ]
    const gap = 2.5

    expect(compositeChildOffset([], 'a', gap)).toBeNull()
    expect(compositeChildOffset(entries, 'missing', gap)).toBeNull()
    expect(compositeChildOffset(entries, 'a', gap)).toBe(0)
    expect(compositeChildOffset(entries, 'b', gap)).toBe(12.75)
    expect(compositeChildOffset(entries, 'c', gap)).toBe(35.75)
  })

  test('uses updated heights from a new array', () => {
    const entries = [
      { key: 'a', height: 10.25 },
      { key: 'b', height: 20.5 },
    ]
    const updated = [{ key: 'a', height: 15.75 }, entries[1]!]

    expect(compositeChildOffset(entries, 'b', 2.5)).toBe(12.75)
    expect(compositeChildOffset(updated, 'b', 2.5)).toBe(18.25)
  })
})
