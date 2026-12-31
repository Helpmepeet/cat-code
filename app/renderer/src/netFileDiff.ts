/**
 * Several recorded edits to one file, as the one change they came to. A line
 * added and later removed drops out, so counts and lines describe the result
 * rather than the typing.
 *
 * Patches name only the lines around a change. When a later patch does not line
 * up with the earlier ones, something outside these edits changed the file and
 * the answer is null rather than a guess.
 */
import { diffArrays } from 'diff'
import type { ToolDiffHunk, ToolDiffProjection } from './transcriptProjector.js'

/** keep: unseen equal lines. ctx: a seen equal line. */
type Op = { kind: 'keep'; count: number } | { kind: 'ctx' | 'add' | 'del'; text: string }

const CONTEXT_LINES = 3
const MAX_BLOCK_LINES = 4000

function opsOf(hunks: readonly ToolDiffHunk[]): Op[] | null {
  const ops: Op[] = []
  let position = 1
  for (const hunk of [...hunks].sort((a, b) => a.oldStart - b.oldStart)) {
    // With context lines, only an empty file has none to show; recorders write its start as 0 or 1.
    const start = Math.max(1, hunk.oldStart)
    if (start < position) return null
    if (start > position) ops.push({ kind: 'keep', count: start - position })
    position = start
    for (const line of hunk.lines) {
      if (line.startsWith('\\')) continue
      const kind = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx'
      ops.push({ kind, text: line.slice(1) })
      if (kind !== 'add') position++
    }
  }
  return ops
}

function compose(first: readonly Op[], second: readonly Op[]): Op[] | null {
  const out: Op[] = []
  const left = [...first].reverse(), right = [...second].reverse()
  // Past its last change a patch keeps everything.
  const rest = (): Op => ({ kind: 'keep', count: Infinity })
  while (left.length || right.length) {
    const a = left.pop() ?? rest(), b = right.pop() ?? rest()
    if (a.kind === 'del') { out.push(a); right.push(b); continue }
    if (b.kind === 'add') { out.push(b); left.push(a); continue }
    if (a.kind === 'keep' && b.kind === 'keep') {
      const count = Math.min(a.count, b.count)
      if (count === Infinity) break
      out.push({ kind: 'keep', count })
      if (a.count > count) left.push({ kind: 'keep', count: a.count - count })
      if (b.count > count) right.push({ kind: 'keep', count: b.count - count })
    } else if (a.kind === 'keep') {
      if (b.kind === 'keep') continue
      out.push(b)
      if (a.count > 1) left.push({ kind: 'keep', count: a.count - 1 })
    } else if (b.kind === 'keep') {
      out.push(a)
      if (b.count > 1) right.push({ kind: 'keep', count: b.count - 1 })
    } else {
      if (a.text !== b.text) return null
      if (b.kind === 'ctx') out.push(a)
      else if (a.kind === 'ctx') out.push(b)
      // Added by the first and removed by the second: never there.
    }
  }
  return out
}

/** Lines removed and put back are not changes. */
function settle(ops: readonly Op[]): Op[] {
  const out: Op[] = []
  for (let i = 0; i < ops.length;) {
    const removed: string[] = [], added: string[] = []
    const start = i
    for (; i < ops.length && (ops[i]!.kind === 'del' || ops[i]!.kind === 'add'); i++) {
      const op = ops[i] as Extract<Op, { text: string }>
      ;(op.kind === 'del' ? removed : added).push(op.text)
    }
    if (i === start) { out.push(ops[i++]!); continue }
    if (!removed.length || !added.length || removed.length + added.length > MAX_BLOCK_LINES) { out.push(...ops.slice(start, i)); continue }
    for (const part of diffArrays(removed, added)) for (const text of part.value) {
      out.push({ kind: part.added ? 'add' : part.removed ? 'del' : 'ctx', text })
    }
  }
  return out
}

function hunksOf(ops: readonly Op[]): ToolDiffHunk[] {
  const hunks: ToolDiffHunk[] = []
  let oldLine = 1, newLine = 1
  let lines: string[] = [], oldStart = 1, newStart = 1, changed = false, trailing = 0
  const close = () => {
    if (changed) {
      const body = lines.slice(0, lines.length - Math.max(0, trailing - CONTEXT_LINES))
      const oldLines = body.filter(line => line[0] !== '+').length, newLines = body.filter(line => line[0] !== '-').length
      hunks.push({ oldStart, oldLines, newStart, newLines, lines: body })
    }
    lines = []; changed = false; trailing = 0
  }
  for (const op of ops) {
    if (op.kind === 'keep') { close(); oldLine += op.count; newLine += op.count; continue }
    if (op.kind === 'ctx') {
      if (changed && trailing >= CONTEXT_LINES * 2) close()
      if (!lines.length) { oldStart = oldLine; newStart = newLine }
      lines.push(' ' + op.text)
      if (changed) trailing++
      else if (lines.length > CONTEXT_LINES) { lines.shift(); oldStart++; newStart++ }
      oldLine++; newLine++
      continue
    }
    if (!lines.length) { oldStart = oldLine; newStart = newLine }
    lines.push((op.kind === 'add' ? '+' : '-') + op.text)
    changed = true
    trailing = 0
    if (op.kind === 'add') newLine++
    else oldLine++
  }
  close()
  return hunks
}

/** The net change, with no hunks when the edits cancel out, or null when they do not line up. */
export function netFileDiff(diffs: readonly ToolDiffProjection[]): ToolDiffProjection | null {
  const first = diffs[0]
  if (!first) return null
  if (diffs.length === 1) return first
  const last = diffs.at(-1)!
  const removed = (diff: ToolDiffProjection) => diff.operation === 'delete' && !diff.hunks.length
  // What was removed is not recorded, so nothing after it can be compared.
  if (diffs.slice(0, -1).some(removed)) return null
  if (last.operation === 'delete') {
    if (first.operation === 'add') return { filePath: last.filePath, hunks: [] }
    if (removed(last)) return last
  }
  let ops: Op[] | null = opsOf(first.hunks)
  for (const diff of diffs.slice(1)) {
    const next = opsOf(diff.hunks)
    ops = ops && next && compose(ops, next)
    if (!ops) return null
  }
  const operation = first.operation === 'add' ? 'add' as const : last.operation === 'delete' ? 'delete' as const : undefined
  return { filePath: last.filePath, hunks: hunksOf(settle(ops!)), ...(operation ? { operation } : {}) }
}

/** What a created file holds, as a diff from nothing. */
export function createdFileDiff(filePath: string, content: string): ToolDiffProjection {
  const lines = content.length ? content.replace(/\n$/, '').split('\n') : []
  return { filePath, operation: 'add', hunks: lines.length
    ? [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map(line => '+' + line) }] : [] }
}
