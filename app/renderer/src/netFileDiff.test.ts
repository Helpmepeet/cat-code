import { expect, test } from 'bun:test'
import { applyPatch, structuredPatch } from 'diff'
import { createdFileDiff, netFileDiff } from './netFileDiff.js'
import type { ToolDiffProjection } from './transcriptProjector.js'

const text = (lines: readonly string[]) => lines.length ? lines.join('\n') + '\n' : ''
const patch = (before: readonly string[], after: readonly string[]): ToolDiffProjection =>
  ({ filePath: 'a.ts', hunks: structuredPatch('a', 'a', text(before), text(after), '', '', { context: 3 }).hunks })
const replaced = (lines: readonly string[], index: number, value: string) => lines.map((line, at) => at === index ? value : line)
const changes = (diff: ToolDiffProjection | null) => diff?.hunks.flatMap(hunk => hunk.lines.filter(line => /^[+-]/.test(line)))
const base = Array.from({ length: 40 }, (_, index) => 'line ' + index)

test('a line added and later removed is not a change', () => {
  const added = [...base.slice(0, 5), 'temporary', ...base.slice(5)]
  expect(netFileDiff([patch(base, added), patch(added, base)])?.hunks).toEqual([])
})

test('edits in different places and over each other keep only the result', () => {
  const first = replaced(base, 3, 'three'), second = replaced(first, 30, 'thirty'), third = replaced(second, 3, 'THREE')
  expect(changes(netFileDiff([patch(base, first), patch(first, second), patch(second, third)]))).toEqual(['-line 3', '+THREE', '-line 30', '+thirty'])
})

test('edits to a created file read as the file that was left', () => {
  const net = netFileDiff([createdFileDiff('a.ts', 'one\ntwo\n'), patch(['one', 'two'], ['one', 'TWO', 'three'])])
  expect(net?.operation).toBe('add')
  expect(changes(net)).toEqual(['+one', '+TWO', '+three'])
})

test('patches that do not line up give no answer', () => {
  expect(netFileDiff([patch(base, replaced(base, 3, 'three')), patch(base, replaced(base, 3, 'other'))])).toBeNull()
})

test('random edit histories always reproduce the final file', () => {
  let state = 99
  const random = (limit: number) => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return Math.floor(((value ^ (value >>> 14)) >>> 0) / 4294967296 * limit)
  }
  for (let round = 0; round < 300; round++) {
    const start = Array.from({ length: 1 + random(50) }, () => 'abcde'[random(5)]! + (random(2) ? random(9) : ''))
    let current = start
    const patches: ToolDiffProjection[] = []
    for (let edits = 2 + random(4); edits > 0; edits--) {
      const next = [...current]
      for (let spots = 1 + random(3); spots > 0; spots--) next.splice(random(next.length + 1), random(4), ...Array.from({ length: random(4) }, () => 'n' + random(9)))
      patches.push(patch(current, next))
      current = next
    }
    const net = netFileDiff(patches)!
    const applied = applyPatch(text(start), { oldFileName: 'a', newFileName: 'a', oldHeader: '', newHeader: '', index: undefined, hunks: net.hunks })
    expect(applied).toBe(text(current))
  }
})

test('deleting a file ends what the edits before it came to', () => {
  const gone: ToolDiffProjection = { filePath: 'a.ts', operation: 'delete', hunks: [] }
  expect(netFileDiff([createdFileDiff('a.ts', 'one\n'), gone])).toEqual({ filePath: 'a.ts', hunks: [] })
  expect(netFileDiff([patch(base, replaced(base, 3, 'three')), gone])).toEqual(gone)
  expect(netFileDiff([gone, createdFileDiff('a.ts', 'one\n')])).toBeNull()
})
