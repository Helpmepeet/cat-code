import { parse, type AnyNode } from 'acorn'
import { cellSyntax } from './transform'

const LINE_CHARS = 200
const MAX_CALLS = 12

function calledNames(source: string, line: number): string[] {
  const start = source.split('\n', line - 1).reduce((at, text) => at + text.length + 1, 0)
  const next = source.indexOf('\n', start)
  const stop = next < 0 ? source.length : next
  const found: [at: number, name: string][] = []
  const visit = (node: AnyNode): void => {
    if (node.type === 'CallExpression') {
      const callee = node.callee
      const [name, end] = callee.type === 'Identifier' ? [callee.name, callee.end]
        : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier'
          ? [(callee.object.type === 'Identifier' ? callee.object.name : '') + '.' + callee.property.name, callee.end] : []
      if (name && end! > start && end! <= stop) found.push([end!, name])
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) { for (const item of child) if (item?.type) visit(item) }
      else if (child?.type) visit(child)
    }
  }
  visit(parse(source, cellSyntax))
  return [...new Set(found.sort((a, b) => a[0] - b[0]).map(([, name]) => name))]
}

/** The engine reports a line but no column, and "not a function" names nothing.
 * Quote the line, or list what a long line calls. */
export function failureLine(source: string, line: number, message: string): string {
  const text = source.split('\n')[line - 1]?.trim()
  if (!text) return ''
  if (text.length <= LINE_CHARS) return `\nLine ${line}: ${text}`
  const names = message.startsWith('not a function') ? calledNames(source, line) : []
  if (!names.length) return source.includes('\n') ? `\nLine ${line}` : ''
  const more = names.length - MAX_CALLS
  return `\nLine ${line} calls: ${names.slice(0, MAX_CALLS).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** Point at the character that stopped the parser. */
export function syntaxErrorLine(source: string): string {
  try { parse(source, cellSyntax) } catch (error) {
    const loc = (error as { loc?: { line: number; column: number } }).loc
    const text = loc && source.split('\n')[loc.line - 1]
    if (!loc || !text?.trim()) return ''
    const before = text.slice(Math.max(0, loc.column - 80), loc.column).trimStart().replaceAll('\t', ' ')
    return `\n${before}${text.slice(loc.column, loc.column + 60).trimEnd()}\n${' '.repeat(before.length)}^`
  }
  return ''
}
