import { parse, tokenizer, type AnyNode, type Expression, type Identifier, type MemberExpression, type Pattern } from 'acorn'
import { analyze, type Scope } from 'eslint-scope'
import type { Program } from 'estree'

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
  const declarations = new Set<string>()
  function declared(name: string, expression: string): string {
    if (!persistent(name)) return expression
    declarations.add(name)
    return `__cmWrites.done(${JSON.stringify(name)},(${expression}))`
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
      if (node !== last) continue
      const expression = source.slice(node.start, end)
      edits.push({ start: directive ? node.end : node.start, end: node.end, text: `;__cmSelect((${expression}));` })
    } else if (node.type === 'VariableDeclaration') {
      const text = ';' + source.slice(node.start, node.declarations[0]!.start).replace(/\S/g, ' ') + node.declarations.map((d, index) => {
        let setup = ''
        if (node.kind === 'var') {
          for (const { node } of bindingTargets(d.id)) varBindings.add(node.name)
        } else if (strict) {
          // Strict assignment cannot create an implicit global for a new notebook binding.
          setup = initializeNotebookBindings(bindingTargets(d.id).map(({ node }) => node.name)).map(expression => `${expression},`).join('')
        }
        const initialized = node.kind !== 'var' || Boolean(d.init)
        if (initialized) {
          for (const { node } of bindingTargets(d.id)) if (persistent(node.name)) declarations.add(node.name)
        }
        const expression = initialized ? source.slice(d.start, d.end) + (d.init ? '' : ' = undefined') : 'void 0'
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
      edits.push({ start: node.start, end: node.end, text: declared(node.id.name, expression) + ';' })
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end)
  // A simple parameter permits a strict directive; initialize the bridge locals
  // and hoisted notebook declarations after the prologue, on the same line.
  const functions = [...hoisted].map(([name, factory]) => declared(name, `${notebookBinding(name)}=${factory}()`) + ';').join('')
  const preamble = `;var {${cellBindings.join(',')}}=__cmBindings;var __cmWrites=__cmBindings.track(${JSON.stringify([...declarations])});try{`
    + initializeNotebookBindings(varBindings).map(expression => `${expression};`).join('')
    + functions
  source = source.slice(0, directiveEnd) + preamble + source.slice(directiveEnd)
  const wrapped = `(async function(__cmBindings){${source}\n}catch(__cmError){__cmWrites.fail();throw __cmError}})(__cellBindings(${hasBash},${hasRead},${hasEdit}))`
  return trackNotebookWrites(wrapped)
}

// eslint-scope models standard lexical declarations. In sloppy functions the
// engine also hoists eligible Annex B block functions into the function body.
function notebookWriteReferences(ast: Program) {
  const manager = analyze(ast, { ecmaVersion: 2024, optimistic: true })
  const blockFunctions = new Map<Scope, Set<string>>()
  for (const block of manager.scopes) {
    if (block.isStrict || (block.type !== 'block' && block.type !== 'switch')) continue
    for (const variable of block.variables) {
      if (!variable.defs.some(def => def.type === 'FunctionName' && !def.node.async && !def.node.generator)) continue
      let owner = block.upper!
      while (owner !== block.variableScope) {
        // A simple catch parameter permits the legacy hoist. Other intervening
        // lexical declarations prevent it.
        const simpleCatch = owner.block.type === 'CatchClause' && owner.block.param?.type === 'Identifier'
        if (owner.set.has(variable.name) && !simpleCatch) break
        owner = owner.upper!
      }
      if (owner !== block.variableScope) continue
      const names = blockFunctions.get(owner) ?? new Set<string>()
      names.add(variable.name)
      blockFunctions.set(owner, names)
    }
  }
  const refs = manager.globalScope!.through.filter(ref => {
    for (let scope: Scope | null = ref.from; scope; scope = scope.upper) {
      const fn = scope.block
      if (blockFunctions.get(scope)?.has(ref.identifier.name) && 'body' in fn
        && !Array.isArray(fn.body) && fn.body?.range && ref.identifier.range![0] >= fn.body.range[0]) return false
    }
    return true
  })
  return {
    writes: new Set(refs.filter(ref => ref.isWrite()).map(ref => ref.identifier)),
    globals: new Map(refs.filter(ref => ref.identifier.name === 'globalThis')
      .map(ref => [ref.identifier, ref.from.isStrict])),
  }
}

// Resolve writes after lowering. At this point persistent identifiers are free
// global references, and parameters, catch bindings and other locals are native.
function trackNotebookWrites(source: string): string {
  const ast = parse(source, { ecmaVersion: 'latest', ranges: true })
  const { writes, globals } = notebookWriteReferences(ast as Program)
  const edits: { at: number; end?: number; text: string }[] = []
  const insert = (at: number, text: string) => { edits.push({ at, text }) }

  function operatorBetween(start: number, end: number, operator: string): number {
    const between = source.slice(start, end)
    for (const token of tokenizer(between, { ecmaVersion: 'latest' })) {
      if (between.slice(token.start, token.end) === operator) return start + token.start
    }
    throw new Error('Missing assignment operator')
  }

  function visit(node: AnyNode) {
    let close = ''
    const afterChildren: typeof edits = []
    const loop = node.type === 'ForOfStatement' || node.type === 'ForInStatement'
    if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression' || (loop && node.left.type !== 'VariableDeclaration')) {
      const left = node.type === 'UpdateExpression' ? node.argument : node.left
      const targets = bindingTargets(left as Pattern).filter(({ node }) => writes.has(node))
      const operator = node.type === 'UpdateExpression' ? node.operator : node.type === 'AssignmentExpression' ? node.operator : '='
      for (const member of memberTargets(left)) {
        if (member.object.type !== 'Identifier' || !globals.has(member.object)) continue
        const strict = globals.get(member.object)
        insert(member.start, '__cmWrites.member(')
        if (member.computed) {
          const at = operatorBetween(member.object.end, member.property.start, '[')
          edits.push({ at, end: at + 1, text: ',(' })
          afterChildren.push({ at: member.end - 1, end: member.end, text: `),${JSON.stringify(operator)},${strict}).value` })
        } else if (member.property.type === 'Identifier') {
          const at = operatorBetween(member.object.end, member.property.start, '.')
          edits.push({ at, end: at + 1, text: ',' })
          edits.push({ at: member.property.start, end: member.property.end,
            text: `${JSON.stringify(member.property.name)},${JSON.stringify(operator)},${strict}).value` })
        }
      }
      if (!loop && left.type === 'Identifier' && targets.length) {
        const name = JSON.stringify(left.name)
        const enterAndAssign = `__cmWrites.done(__cmWrites.enter(${name}),(`
        if (node.type === 'AssignmentExpression' && ['&&=', '||=', '??='].includes(node.operator)) {
          // Keep the native short circuit. Only an evaluated RHS enters a write.
          // Locate the operator past comments or parentheses around the identifier.
          const at = operatorBetween(left.end, node.right.start, node.operator) + node.operator.length - 1
          insert(at, ' ' + enterAndAssign + left.name)
        } else {
          insert(node.start, enterAndAssign)
        }
        close = '))'
      } else if (targets.length) {
        // Native destructuring controls evaluation, including getters, default
        // values and iterator closing. Each setter acknowledges just its write.
        const names = targets.map(({ node }) => JSON.stringify(node.name)).join(',')
        if (loop && left.type !== 'Identifier') {
          // A pattern is entered per iteration. Creating the iterator or hitting
          // its end does not start a write. Keep the pattern at its source line.
          const keys = node.type === 'ForInStatement'
          if (keys) {
            const at = operatorBetween(left.end, node.right.start, 'in')
            edits.push({ at, end: at + 2, text: 'of' })
          }
          insert(node.right.start, `__cmWrites.iterations(${keys},[${names}],(`)
          afterChildren.push({ at: node.right.end, text: '))' })
        } else if (!loop) {
          insert(node.start, `(__cmWrites.enter(${names}),`)
          close = ')'
        }
        for (const { node: id, shorthand, anonymousDefault } of targets) {
          const key = JSON.stringify(id.name)
          insert(id.start, `${shorthand ? key + ':' : ''}__cmWrites.target(${key},__cmV=>`)
          insert(id.end, '=__cmV).value')
          if (anonymousDefault) {
            insert(anonymousDefault.start, `({[${key}]:`)
            // Parent wrappers must close after any edits inside the initializer.
            afterChildren.push({ at: anonymousDefault.end, text: `})[${key}]` })
          }
        }
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item)
      } else if (child?.type) visit(child)
    }
    edits.push(...afterChildren)
    if (close) insert(node.end, close)
  }
  visit(ast)
  let at = 0
  const pieces: string[] = []
  for (const edit of edits.sort((a, b) => a.at - b.at)) {
    pieces.push(source.slice(at, edit.at), edit.text)
    at = edit.end ?? edit.at
  }
  return pieces.join('') + source.slice(at)
}

function persistent(name: string): boolean {
  return name !== 'arguments' && !cellBindings.includes(name)
}

function memberTargets(pattern: AnyNode): MemberExpression[] {
  switch (pattern.type) {
    case 'MemberExpression': return [pattern]
    case 'AssignmentPattern': return memberTargets(pattern.left)
    case 'RestElement': return memberTargets(pattern.argument)
    case 'ObjectPattern': return pattern.properties.flatMap(property =>
      memberTargets(property.type === 'RestElement' ? property : property.value))
    case 'ArrayPattern': return pattern.elements.flatMap(element => element ? memberTargets(element) : [])
    default: return []
  }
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
