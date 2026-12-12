import { parse, type Expression, type Identifier, type Pattern } from 'acorn'

const cellBindings = ['tools', 'output', 'console', 'sh', '__cmSelect']

// Every native async assimilation point must adopt through a tracked promise.
// Dynamic compilation and implicit async iteration are disabled in this profile.
function instrument(source: string): string {
  const ast = parse(source, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true })
  const inserts = new Map<number, string[]>()
  function add(at: number, text: string) { inserts.set(at, [...(inserts.get(at) ?? []), text]) }
  function walk(value: unknown, asyncBody = false): void {
    if (!value || typeof value !== 'object') return
    const node = value as Record<string, any>
    if (node.type === 'WithStatement') throw new Error('Dynamic scope is not supported by the continuation-fenced runtime')
    if (node.type === 'Identifier' && (node.name.startsWith('__cm') || node.name === '__cellBindings')) throw new Error('Reserved runtime identifier')
    if ((node.type === 'ForOfStatement' && node.await) || (node.async && node.generator)) throw new Error('Async iteration is not supported by the continuation-fenced runtime')
    const isFunction = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)
    const inAsync = isFunction ? Boolean(node.async) : asyncBody
    const expression = node.type === 'AwaitExpression' ? node.argument
      : node.type === 'ReturnStatement' && inAsync ? node.argument
        : node.type === 'ArrowFunctionExpression' && node.async && node.body.type !== 'BlockStatement' ? node.body : undefined
    if (expression) { add(expression.start, '__cmAdopt(('); add(expression.end, '))') }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'start' || key === 'end') continue
      if (Array.isArray(child)) child.forEach(item => walk(item, inAsync))
      else if (child && typeof child === 'object') walk(child, inAsync)
    }
  }
  walk(ast)
  for (const [at, texts] of [...inserts].sort((a, b) => b[0] - a[0])) source = source.slice(0, at) + texts.join('') + source.slice(at)
  return source
}

// Notebook declarations deliberately live on the global object. Nested lexical scopes
// remain ordinary JavaScript. Replacements preserve newlines for guest stack traces.
// Top-level let/const are mutable notebook bindings, not native lexical declarations.
// Bridge objects carry no admission. Only the drained runtime generation has an
// active host owner; unresolved continuations prevent another cell's admission.
// No guest program is replayed.
export function transform(source: string, hasBash = false, hasRead = false, hasEdit = false): string {
  source = instrument(source)
  const ast = parse(source, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true })
  const edits: { start: number; end: number; text: string }[] = []
  const hoisted = new Map<string, string>()
  const varBindings = new Set<string>()
  const assignments: string[] = []
  function completed(name: string, expression: string): string {
    if (!persistent(name)) return expression
    return `__cmWrites.done(${assignments.push(name) - 1},(${expression}))`
  }
  function track(pattern: Pattern, expression: string, start: number): string {
    if (pattern.type === 'Identifier') return completed(pattern.name, expression)
    // The engine performs native destructuring (defaults, getters and iterator
    // closing included). Mark each individual destination only after it writes.
    const pieces: string[] = []
    let offset = 0
    for (const { node, shorthand, anonymousDefault } of bindingTargets(pattern)) {
      if (!persistent(node.name)) continue
      const id = assignments.push(node.name) - 1
      const key = shorthand ? `${source.slice(node.start, node.end)}:` : ''
      pieces.push(expression.slice(offset, node.start - start), `${key}__cmWrites.target(${id},__cmV=>${node.name}=__cmV).value`)
      offset = node.end - start
      if (anonymousDefault) {
        // Native destructuring names an anonymous default after its identifier.
        // A member target loses that inference; an object property supplies it.
        const name = JSON.stringify(node.name)
        pieces.push(expression.slice(offset, anonymousDefault.start - start),
          `({[${name}]:${source.slice(anonymousDefault.start, anonymousDefault.end)}})[${name}]`)
        offset = anonymousDefault.end - start
      }
    }
    return pieces.join('') + expression.slice(offset)
  }
  let strict = false
  let directiveEnd = 0
  const last = ast.body.at(-1)
  for (const node of ast.body) {
    if (node.type === 'ExpressionStatement') {
      const directive = node.directive !== undefined
      if (directive) {
        directiveEnd = node.end
        strict ||= node.directive === 'use strict'
      }
      const end = source[node.end - 1] === ';' ? node.end - 1 : node.end
      let expression = source.slice(node.start, end)
      if (node.expression.type === 'AssignmentExpression') {
        const assign = node.expression
        expression = source.slice(node.start, assign.start) + track(assign.left, source.slice(assign.start, assign.end), assign.start) + source.slice(assign.end, end)
      } else if (node !== last) continue
      const text = node === last ? `;__cmSelect((${expression}));` : `;${expression};`
      edits.push({ start: directive ? node.end : node.start, end: node.end, text })
    } else if (node.type === 'VariableDeclaration') {
      const text = ';' + source.slice(node.start, node.declarations[0]!.start).replace(/\S/g, ' ') + node.declarations.map((d, index) => {
        let setup = ''
        if (node.kind === 'var') {
          for (const { node } of bindingTargets(d.id)) varBindings.add(node.name)
        } else if (strict) {
          // Strict assignment cannot create an implicit global for a new notebook binding.
          setup = initializeNotebookBindings(bindingTargets(d.id).map(({ node }) => node.name)).map(expression => `${expression},`).join('')
        }
        const expression = node.kind === 'var' && !d.init ? 'void 0'
          : track(d.id, source.slice(d.start, d.end) + (d.init ? '' : ' = undefined'), d.start)
        const next = node.declarations[index + 1]
        const separator = source.slice(d.end, next?.start ?? node.end)
        return `(${setup}${expression})${separator}`
      }).join('') + (source[node.end - 1] === ';' ? '' : ';')
      edits.push({ start: node.start, end: node.end, text })
    } else if (node.type === 'FunctionDeclaration' && node.id) {
      // Native hoisting makes the factory callable at entry while keeping the
      // named function body on its original lines and its binding in the notebook.
      const factory = `__cmFunction${edits.length}`
      hoisted.set(node.id.name, factory)
      edits.push({ start: node.start, end: node.end, text: `function ${factory}(){return ${source.slice(node.start, node.end)};}` })
    } else if (node.type === 'ClassDeclaration' && node.id) {
      const expression = `${notebookBinding(node.id.name)} = ${source.slice(node.start, node.end)}`
      edits.push({ start: node.start, end: node.end, text: completed(node.id.name, expression) + ';' })
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end)
  // A simple parameter permits a strict directive; initialize the bridge locals
  // and hoisted notebook declarations after the prologue, on the same line.
  const functions = [...hoisted].map(([name, factory]) => completed(name, `${notebookBinding(name)}=${factory}()`) + ';').join('')
  const preamble = `;var {${cellBindings.join(',')}}=__cmBindings;var __cmWrites=__cmBindings.track(${JSON.stringify(assignments)});try{`
    + initializeNotebookBindings(varBindings).map(expression => `${expression};`).join('')
    + functions
  source = source.slice(0, directiveEnd) + preamble + source.slice(directiveEnd)
  return `(async function(__cmBindings){${source}\n}catch(__cmError){__cmWrites.fail();throw __cmError}})(__cellBindings(${hasBash},${hasRead},${hasEdit}))`
}

function persistent(name: string): boolean {
  return name !== 'arguments' && !cellBindings.includes(name)
}

type BindingTarget = { node: Identifier; shorthand: boolean; anonymousDefault?: Expression }
function bindingTargets(pattern: Pattern, shorthand = false): BindingTarget[] {
  switch (pattern.type) {
    case 'Identifier': return [{ node: pattern, shorthand }]
    case 'AssignmentPattern': {
      const value = pattern.right
      if (pattern.left.type === 'Identifier' && (value.type === 'ArrowFunctionExpression'
        || ((value.type === 'ClassExpression' || value.type === 'FunctionExpression') && !value.id))) {
        return [{ node: pattern.left, shorthand, anonymousDefault: value }]
      }
      return bindingTargets(pattern.left, shorthand)
    }
    case 'RestElement': return bindingTargets(pattern.argument)
    case 'ObjectPattern': return pattern.properties.flatMap(property => property.type === 'RestElement'
      ? bindingTargets(property.argument) : bindingTargets(property.value, property.shorthand))
    case 'ArrayPattern': return pattern.elements.flatMap(element => element ? bindingTargets(element) : [])
    default: return []
  }
}

function initializeNotebookBindings(names: Iterable<string>): string[] {
  return [...names].filter(persistent).map(name => {
    const key = JSON.stringify(name)
    return `(${key} in globalThis || (globalThis[${key}]=void 0))`
  })
}

function notebookBinding(name: string): string {
  // Guest declarations of sh shadow the builtin for this cell.
  return name === 'sh' ? 'sh' : `globalThis[${JSON.stringify(name)}]`
}
