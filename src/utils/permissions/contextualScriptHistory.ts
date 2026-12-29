import { parse, type AnyNode } from 'acorn'
import { analyze } from 'eslint-scope'
import type { Program } from 'estree'
import type { ContextualEvidence, ContextualScriptHistory } from './contextualReviewPrompt.js'

// Drop one whole batch at a time. A sliding suffix invalidates the provider's
// cached prefix almost every review. At 16 KiB, the long-session replay had
// 70 prefix changes vs 126 at 8 KiB, for 1.4k more tokens per review.
const BATCH_BYTES = 16 * 1024

function recentStart(entries: readonly unknown[]): number {
  if (entries.length <= 2) return 0
  let total = 0
  const ends = entries.map(entry => {
    total += Buffer.byteLength(JSON.stringify(entry)) + 1
    return total
  })
  const cutoff = (Math.ceil(total / BATCH_BYTES) - 2) * BATCH_BYTES
  // Always keep the last two complete cells, even for large individual Scripts.
  return Math.min(entries.length - 2, ends.findIndex(end => end > cutoff))
}

// This is evidence selection, not a claim that a Script is safe. Keep possible
// shared mutations even when the pending cell uses a different alias.
const mutators = new Set([
  'prototype', '__proto__', 'defineProperty', 'defineProperties', 'setPrototypeOf', 'assign',
  'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'copyWithin', 'fill',
  'set', 'add', 'delete', 'clear',
])

function inspectCell(source: string) {
  const ast = parse(source, {
    ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, ranges: true,
  })
  const scope = analyze(ast as Program, { ecmaVersion: 2024, optimistic: true }).globalScope!
  const writes = scope.variables.map(variable => variable.name)
  const reads = new Set<string>()
  for (const ref of scope.through) {
    reads.add(ref.identifier.name)
    if (ref.isWrite()) writes.push(ref.identifier.name)
  }
  let opaque = reads.has('eval') || reads.has('Function')
  let mutation = false
  function visit(node: AnyNode, parent?: AnyNode) {
    if (node.type === 'WithStatement' || node.type === 'ThisExpression') opaque = true
    if ((node.type === 'AssignmentExpression' && node.left.type !== 'Identifier') ||
        (node.type === 'UpdateExpression' && node.argument.type === 'MemberExpression') ||
        (node.type === 'UnaryExpression' && node.operator === 'delete')) mutation = true
    if (node.type === 'MemberExpression') {
      const property = node.property.type === 'Literal' ? String(node.property.value)
        : !node.computed && node.property.type === 'Identifier' ? node.property.name : undefined
      const computedCall = property === undefined && parent?.type === 'CallExpression' && parent.callee === node
      if (computedCall || (property !== undefined && mutators.has(property))) mutation = true
    }
    if (node.type === 'Identifier' && (node.name === 'globalThis' || node.name === 'self') && reads.has(node.name)) {
      if (parent?.type === 'MemberExpression' && parent.object === node && !parent.computed && parent.property.type === 'Identifier') {
        reads.add(parent.property.name)
        mutation = true
      } else opaque = true
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child, node)
      } else if (value?.type) visit(value, node)
    }
  }
  visit(ast)
  return { writes, reads, opaque, mutation }
}

export function selectScriptHistory(
  history: ContextualScriptHistory,
  script: ContextualEvidence['action']['script'],
): ContextualScriptHistory {
  if (!script?.source) return history
  const { earlierSources: sources = [], earlierCells: receipts = [] } = history
  const start = recentStart(sources)
  if (!start) return history

  const keep = new Set<number>()
  const writers = new Map<string, number[]>()
  const needed = new Set<string>()
  for (const receipt of receipts) {
    if (receipt.children.some(child => child.outcome !== 'completed')) keep.add(receipt.cell)
  }
  let cells: ReturnType<typeof inspectCell>[]
  try {
    const active = [script.source, ...(script.concurrentSources ?? []).map(entry => entry.source)]
    for (const source of active) {
      const info = inspectCell(source)
      if (info.opaque) return history
      for (const name of info.reads) needed.add(name)
    }
    cells = sources.map(entry => inspectCell(entry.source))
  } catch {
    // Parsing a redacted or unsupported cell must not erase a possible writer.
    return history
  }
  for (const [i, info] of cells.entries()) {
    if (info.opaque) return history
    const cell = sources[i]!.cell
    if (i >= start || info.mutation || keep.has(cell)) {
      keep.add(cell)
      for (const name of info.reads) needed.add(name)
    }
    for (const name of info.writes) {
      const indices = writers.get(name)
      if (indices) indices.push(i)
      else writers.set(name, [i])
    }
  }
  // Set iteration visits newly added names. Include every possible writer:
  // a helper can read a later assignment, and a failed cell can write partially.
  for (const name of needed) {
    for (const i of writers.get(name) ?? []) {
      const cell = sources[i]!.cell
      if (keep.has(cell)) continue
      keep.add(cell)
      for (const read of cells[i]!.reads) needed.add(read)
    }
  }
  const earlierSources = sources.filter(entry => keep.has(entry.cell))
  const dropped = sources.length - earlierSources.length
  // Preserve all host outcomes, even for omitted sources. Only the outer
  // request limit can displace a receipt.
  return dropped ? {
    ...history, earlierSources, earlierSourcesOmitted: (history.earlierSourcesOmitted ?? 0) + dropped,
  } : history
}
