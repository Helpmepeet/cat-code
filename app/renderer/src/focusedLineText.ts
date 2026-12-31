import type { ReactNode } from 'react'
import { readSourceLanguage } from './readSource.js'
import { MAX_HIGHLIGHTED_SOURCE_CHARS, MAX_HIGHLIGHTED_SOURCE_LINES, selectHighlightedSourceRows } from './sourceHighlight.js'

/** What a command printed, without the lines that only repeat it. */
export function shownOutput(content: string): string {
  if (content.trim() === '(Bash completed with no output)') return ''
  // Package runners echo the script they start as "$ ...".
  return content.split('\n').filter(line => !/^\$ |^EXIT=0$/.test(line)).join('\n').replace(/^\s*\n/, '').trimEnd()
}

export type SavedOutput = { path: string; text: string }

/** A large output is kept in a file, and the record holds only a part of it. */
export function savedOutputOf(content: string): SavedOutput | null {
  const match = /<persisted-output>\n[^\n]*\bsaved to: ([^\n]+)\n+(?:Preview \([^\n]*\):\n)?/.exec(content)
  if (!match) return null
  const from = match.index + match[0].length, close = content.lastIndexOf('</persisted-output>')
  const text = content.slice(from, close < from ? undefined : close).replace(/\n(?:\.\.\.\n)?$/, '')
  return { path: match[1]!.trim(), text: content.slice(0, match.index) + text }
}

export function toolErrorText(text: string): string {
  return text.replace(/^<tool_use_error>([\s\S]*)<\/tool_use_error>$/, '$1').trim()
}

export type FocusedSearchRow = { kind: 'file' | 'match' | 'context' | 'plain'; text: string; coloured: ReactNode | null }

const LOCATED = /^(?:(.+?\.\w+|[^\s:]+)([:-]))??(\d+)([:-])(.*)$/

/** Search output grouped under each file's name, in the order it was printed. */
export function focusedSearchRows(output: string, only: string | null): FocusedSearchRow[] {
  const rows: (FocusedSearchRow & { path: string | null })[] = []
  let current: string | null = null
  for (const line of output.replace(/\n$/, '').split('\n')) {
    if (line === '--') continue
    const match = LOCATED.exec(line)
    if (!match) { rows.push({ kind: 'plain', text: line, coloured: null, path: null }); continue }
    const path = match[1] ?? only
    if (match[1] && path !== current) rows.push({ kind: 'file', text: match[1], coloured: null, path: null })
    current = path
    rows.push({ kind: match[4] === ':' ? 'match' : 'context', text: match[5]!, coloured: null, path })
  }
  if (rows.length > MAX_HIGHLIGHTED_SOURCE_LINES || output.length > MAX_HIGHLIGHTED_SOURCE_CHARS) return rows
  for (let start = 0; start < rows.length;) {
    const { path } = rows[start]!
    let end = start + 1
    while (end < rows.length && rows[end]!.path === path) end++
    const coloured = path === null ? null : selectHighlightedSourceRows(rows.slice(start, end).map(row => row.text), readSourceLanguage(path))
    coloured?.forEach((node, index) => { rows[start + index]!.coloured = node })
    start = end
  }
  return rows
}

const MAX_MARKED_CHARS = 500
const patterns = new Map<string, RegExp | null>()

/** Where a searched pattern sits in a line, or null when it cannot be told. */
export function hitSegments(text: string, pattern: string): { value: string; changed: boolean }[] | null {
  if (!pattern || text.length > MAX_MARKED_CHARS) return null
  let expression = patterns.get(pattern)
  if (expression === undefined) {
    try { expression = new RegExp(pattern, 'gi') } catch { expression = null }
    if (patterns.size > 200) patterns.clear()
    patterns.set(pattern, expression)
  }
  if (!expression) return null
  const segments: { value: string; changed: boolean }[] = []
  let at = 0
  for (const match of text.matchAll(expression)) {
    if (!match[0]) return null
    if (match.index > at) segments.push({ value: text.slice(at, match.index), changed: false })
    segments.push({ value: match[0], changed: true })
    at = match.index + match[0].length
  }
  if (!segments.length) return null
  if (at < text.length) segments.push({ value: text.slice(at), changed: false })
  return segments
}
