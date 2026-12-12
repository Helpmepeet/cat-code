import type { AnyNode, Identifier } from 'acorn'
import { analyze } from 'eslint-scope'
import type { Program } from 'estree'

type Checkpoint = string | null | ['write' | 'global' | 'tool' | 'shortcut', string]

// Scan the unconditional prefix in evaluation order. Bridge checkpoints let
// the worker verify that the guest has left the relevant intrinsics intact.
export function staleReads(ast: Program, bindings: string[]): Checkpoint[] {
  const manager = analyze(ast, { ecmaVersion: 2024, optimistic: true })
  const global = manager.globalScope!
  const topLevel = new Set<object>(ast.body)
  const notebook = new Set(global.through.map(ref => ref.identifier))
  for (const ref of global.references) {
    if (ref.resolved?.defs.some(def => def.type === 'Variable' && topLevel.has(def.parent))) notebook.add(ref.identifier)
  }
  const hoisted = ast.body.flatMap(node => node.type === 'FunctionDeclaration' && node.id ? [node.id.name] : [])
  const names: Checkpoint[] = hoisted.map(name => ['write', name])
  const repaired = new Set(hoisted)
  const locals = new Set(['arguments', ...bindings])
  // A sloppy block function can bind a name for the whole cell via Annex B.
  // Omit those names here and let actual accesses follow native resolution.
  function omitBlockFunctions(node: AnyNode): void {
    if (node.type === 'FunctionDeclaration') {
      if (node.id) repaired.add(node.id.name)
      return
    }
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'ClassExpression' || node.type === 'ClassDeclaration') return
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) omitBlockFunctions(item)
      } else if (child?.type) omitBlockFunctions(child)
    }
  }
  omitBlockFunctions(ast as AnyNode)

  const read = (node: Identifier): boolean => {
    if (!locals.has(node.name) && !repaired.has(node.name) && notebook.has(node)) names.push(node.name)
    return true
  }
  const literal = (node: AnyNode): boolean => {
    if (node.type === 'Literal') return node.value === null || ['string', 'number', 'boolean'].includes(typeof node.value)
    if (node.type === 'ArrayExpression') return node.elements.every(item => !item || literal(item))
    if (node.type === 'ObjectExpression') return node.properties.every(property => property.type === 'Property' &&
      property.kind === 'init' && !property.computed && !isPrototypeKey(property.key) && literal(property.value))
    return false
  }
  const isPrototypeKey = (key: AnyNode) => key.type === 'Identifier' ? key.name === '__proto__' : key.type === 'Literal' && key.value === '__proto__'
  const builtin = (node: AnyNode, name: string) => node.type === 'Identifier' && node.name === name && notebook.has(node) && !repaired.has(name)
  function bridge(node: AnyNode): Checkpoint | undefined {
    if (node.type !== 'CallExpression' || node.optional) return undefined
    const callee = node.callee
    if (builtin(callee, 'output') || builtin(callee, 'write')) return null
    if (callee.type === 'MemberExpression' && !callee.optional && !callee.computed &&
      builtin(callee.object, 'tools') && callee.property.type === 'Identifier') return ['tool', callee.property.name]
    return undefined
  }

  function visit(node: AnyNode): boolean {
    switch (node.type) {
      case 'Identifier': return read(node)
      case 'Literal':
      case 'EmptyStatement':
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': return true
      case 'ExpressionStatement': return visit(node.expression)
      case 'BlockStatement': return node.body.every(visit)
      case 'SequenceExpression': return node.expressions.every(visit)
      case 'TemplateLiteral': return node.expressions.every(value => { visit(value); return false })
      case 'ArrayExpression': return node.elements.every(item => !item || visit(item))
      case 'ObjectExpression': return node.properties.every(property => property.type === 'Property' && !property.computed &&
        (property.kind !== 'init' || visit(property.value)))
      case 'AwaitExpression': return visit(node.argument) && bridge(node.argument) !== undefined
      case 'CallExpression': {
        if (node.optional) return false
        const call = bridge(node)
        if (call !== undefined) {
          if (builtin(node.callee, 'write')) names.push(['shortcut', 'write'])
          if (!node.arguments.every(visit) || !node.arguments.every(literal)) return false
          names.push(call)
          return true
        }
        if (node.callee.type === 'Identifier' && read(node.callee)) node.arguments.every(visit)
        else visit(node.callee)
        return false
      }
      case 'AssignmentExpression':
        if (node.left.type !== 'Identifier') return false
        if (node.operator !== '=') { read(node.left); return false }
        if (!visit(node.right)) return false
        if (!notebook.has(node.left) || locals.has(node.left.name)) return false
        names.push(['write', node.left.name])
        repaired.add(node.left.name)
        return true
      case 'VariableDeclaration':
        for (const entry of node.declarations) {
          if (entry.init && !visit(entry.init)) return false
          if (entry.id.type !== 'Identifier') return false
          if (!topLevel.has(node)) continue
          if (locals.has(entry.id.name)) return false
          if (entry.init || node.kind !== 'var') {
            names.push(['write', entry.id.name])
            repaired.add(entry.id.name)
          }
        }
        return true
      case 'MemberExpression': {
        if (!visit(node.object)) return false
        if (!node.optional && builtin(node.object, 'globalThis')) {
          const property = !node.computed && node.property.type === 'Identifier' ? node.property.name
            : node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string' ? node.property.value : undefined
          if (property !== undefined && !repaired.has(property)) names.push(['global', property])
        }
        return false
      }
      case 'UnaryExpression':
        if (node.operator === 'typeof') return node.argument.type === 'Identifier' && !notebook.has(node.argument)
        if (node.operator !== 'delete') visit(node.argument)
        return false
      case 'LogicalExpression':
      case 'BinaryExpression':
        if (visit(node.left) && node.type === 'BinaryExpression') visit(node.right)
        return false
      case 'IfStatement':
      case 'ConditionalExpression': visit(node.test); return false
      case 'ReturnStatement':
      case 'ThrowStatement': if (node.argument) visit(node.argument); return false
      default: return false
    }
  }
  for (const node of ast.body) if (!visit(node as AnyNode)) break
  return names
}
