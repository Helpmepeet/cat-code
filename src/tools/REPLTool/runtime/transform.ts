import { parse, tokenizer, type AnyNode, type Expression, type Identifier, type MemberExpression, type Pattern } from 'acorn'
import { analyze, type Scope } from 'eslint-scope'
import type { Program } from 'estree'
import { staleReads } from './staleReads'

const cellBindings = ['tools', 'output', 'console', 'sh', '$', '__cmSelect']
export const cellSyntax = { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true } as const

// A later cell referencing an unfinished binding waits for the writer.
// Use decoded tokens so "a" doesn't block a separate "await" or "data",
// and an escaped identifier still refers to its original notebook name.
export function reservationReferences(source: string): string {
  const names = Object.create(null) as Record<string, true>
  try {
    for (const token of tokenizer(source, cellSyntax)) {
      if (token.type.label === 'name' || token.type.label === 'string' || token.type.label === 'template') {
        if ('value' in token && typeof token.value === 'string') names[token.value] = true
      }
    }
    return JSON.stringify(names)
  } catch {
    // Let the normal cell parser produce its diagnostic after preceding writes.
    return 'null'
  }
}

// Native async assimilation must remain visible to the continuation fence.
function instrument(source: string, ast: ReturnType<typeof parse>) {
  const inserts = new Map<number, string[]>()
  const replaces = new Map<number, number>()
  const changedFunctions = new Set<number>()
  let revision = 0
  let asyncAssignments = false
  function add(at: number, text: string) {
    revision++
    inserts.set(at, [...(inserts.get(at) ?? []), text])
  }
  function wrap(expression: { start: number; end: number }, helper: string) {
    // The original operand may touch a keyword (return{}, await[], of[]).
    add(expression.start, ` ${helper}((`)
    add(expression.end, '))')
  }
  type Labels = { start: number; names: string[] }
  function walk(value: unknown, scope: 'cell' | 'sync' | 'async' = 'cell', labels?: Labels, aliases?: Map<string, string>): void {
    if (!value || typeof value !== 'object') return
    const node = value as Record<string, any>
    const before = revision
    // Scope resolution happens after lowering. Include possible notebook
    // writes and typeof guards here, even when nested in another function.
    if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression' ||
      node.type === 'ForOfStatement' || node.type === 'ForInStatement' ||
      (node.type === 'UnaryExpression' && node.operator === 'typeof')) revision++
    if (node.type === 'WithStatement') throw new Error('Dynamic scope is not supported by the continuation-fenced runtime')
    if (node.type === 'Identifier' && (node.name.startsWith('__cm') || node.name === '__cellBindings')) throw new Error('Reserved runtime identifier')
    let closeLoop = ''
    if (node.type === 'ForOfStatement' && node.await) {
      const controller = `__cmIteration${node.start}`
      const threw = `__cmIterationThrew${node.start}`
      add(labels?.start ?? node.start, `{const ${controller}=__cmForAwait();let ${threw}=false;try{`)
      wrap(node.right, `${controller}.iterable`)
      asyncAssignments ||= node.left.type === 'ArrayPattern' || node.left.type === 'ObjectPattern'
      closeLoop = `}catch(__cmIterationError){${threw}=true;throw __cmIterationError}finally{`
        + `const __cmClosing=${controller}.close();if(__cmClosing){try{await __cmAdopt(__cmClosing)}`
        + `catch(__cmCloseError){if(!${threw})throw __cmCloseError}}}}`
      if (labels && labels.names.length > 1) {
        // QuickJS accepts continue only via the innermost label in a chain.
        aliases = new Map(aliases)
        const canonical = labels.names.at(-1)!
        for (const name of labels.names.slice(0, -1)) aliases.set(name, canonical)
      }
    }
    const isFunction = ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)
    if (isFunction) {
      scope = node.async ? 'async' : 'sync'
      aliases = undefined
    }
    if (node.type === 'ContinueStatement' && node.label) {
      const canonical = aliases?.get(node.label.name)
      if (canonical) {
        add(node.label.start, canonical)
        replaces.set(node.label.start, node.label.end)
      }
    }
    const expression = node.type === 'AwaitExpression' ? node.argument
      : node.type === 'ReturnStatement' && scope === 'async' ? node.argument
        : node.type === 'ArrowFunctionExpression' && node.async && node.body.type !== 'BlockStatement' ? node.body : undefined
    if (expression) {
      // An async function exposes a separate native promise to its caller.
      // Track the inner await until that outer promise can make progress.
      wrap(expression, scope === 'async' ? '__cmAsyncAwait' : '__cmAdopt')
    }
    if (node.type === 'ReturnStatement' && scope === 'cell' && node.argument) {
      wrap(node.argument, '__cmSelect')
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'start' || key === 'end') continue
      if (Array.isArray(child)) child.forEach(item => walk(item, scope, undefined, aliases))
      else if (child && typeof child === 'object') {
        const chain = node.type === 'LabeledStatement' && key === 'body'
          ? { start: labels?.start ?? node.start, names: [...(labels?.names ?? []), node.label.name] }
          : undefined
        walk(child, scope, chain, aliases)
      }
    }
    if (closeLoop) add(node.end, closeLoop)
    if (isFunction && revision !== before) changedFunctions.add(node.start)
  }
  walk(ast)
  for (const [at, texts] of [...inserts].sort((a, b) => b[0] - a[0])) source = source.slice(0, at) + texts.join('') + source.slice(replaces.get(at) ?? at)
  return { source, asyncAssignments, changedFunctions }
}

// Stage the yielded value in a local before assigning the original pattern.
// This enters notebook writes only after next/value settle, and reuses the
// assignment lowering for partial destructuring and native iterator closing.
function lowerAsyncAssignments(source: string, ast: AnyNode): string {
  type Edit = { start: number; end: number; text: string }
  function render(start: number, end: number, edits: Edit[]): string {
    const parts: string[] = []
    let at = start
    for (const edit of edits.sort((a, b) => a.start - b.start)) {
      parts.push(source.slice(at, edit.start), edit.text)
      at = edit.end
    }
    return parts.join('') + source.slice(at, end)
  }
  function visit(node: AnyNode, edits: Edit[]): void {
    const pattern = node.type === 'ForOfStatement' && node.await &&
      (node.left.type === 'ArrayPattern' || node.left.type === 'ObjectPattern')
    const children: Edit[] = pattern ? [] : edits
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item, children)
      } else if (child?.type) visit(child, children)
    }
    if (!pattern) return
    const { left, body } = node
    const temp = `__cmAsyncItem${node.start}`
    const inPattern = (edit: Edit) => edit.start >= left.start && edit.end <= left.end
    const moved = children.filter(inPattern)
    const remaining = children.filter(edit => !inPattern(edit))
    const start = { start: left.start, end: left.end, text: `const ${temp} ` }
    const assign = { start: body.start, end: body.start, text: `{(${render(left.start, left.end, moved)}=${temp});` }
    const end = { start: body.end, end: body.end, text: '}' }
    edits.push({ start: node.start, end: node.end, text: render(node.start, node.end, [start, assign, ...remaining, end]) })
  }
  const edits: Edit[] = []
  visit(ast, edits)
  return render(0, source.length, edits)
}

// Notebook declarations deliberately live on the global object. Nested lexical scopes
// remain ordinary JavaScript. Replacements preserve newlines for guest stack traces.
// Top-level let/const are mutable notebook bindings, not native lexical declarations.
// Bridge objects carry no admission. Only the drained runtime generation has an
// active host owner; unresolved continuations prevent another cell's admission.
// No guest program is replayed.
export function transform(source: string, hasBash = false, hasRead = false, hasEdit = false, hasWrite = false): string {
  const original = source
  const program = parse(source, { ...cellSyntax, ranges: true })
  const instrumented = instrument(source, program)
  source = instrumented.source
  const preflight = staleReads(program as Program, cellBindings)
  let ast = parse(source, cellSyntax)
  if (instrumented.asyncAssignments) {
    source = lowerAsyncAssignments(source, ast)
    ast = parse(source, cellSyntax)
  }
  const edits: { start: number; end: number; text: string }[] = []
  const hoisted = new Map<string, string>()
  const varBindings = new Set<string>()
  const declarations = new Set<string>()
  function declared(name: string, expression: string): string {
    if (!persistent(name)) return expression
    declarations.add(name)
    return `__cmWrites.done(${JSON.stringify(name)},(${expression}))`
  }
  // Top-level declarations survive across cells. Keep their original text
  // separate from the code that tracks writes and awaits when they execute.
  function remember(expression: string, node: AnyNode): string {
    if (!instrumented.changedFunctions.has(node.start)) return expression
    const text = JSON.stringify(original.slice(node.start, node.end))
      .replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
    return `__cmBindings.rememberSource((${expression}),${text})`
  }
  let strict = false
  let directiveEnd = 0
  const last = ast.body.findLast(node => node.type !== 'EmptyStatement')
  for (const [position, node] of ast.body.entries()) {
    const authored = program.body[position]
    if (node.type === 'ExpressionStatement') {
      const directive = node.directive !== undefined
      if (directive) {
        directiveEnd = node.end
        strict ||= node.directive === 'use strict'
      }
      const end = source[node.end - 1] === ';' ? node.end - 1 : node.end
      if (node !== last) continue
      const expression = source.slice(node.start, end)
      edits.push({ start: directive ? node.end : node.start, end: node.end, text: `;return __cmSelect((${expression}));` })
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
        let expression = initialized ? source.slice(d.start, d.end) + (d.init ? '' : ' = undefined') : 'void 0'
        const init = authored?.type === 'VariableDeclaration' ? authored.declarations[index]?.init : undefined
        if (d.id.type === 'Identifier' && init && d.init?.type === init.type &&
          (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')) {
          // Wrap the assignment, preserving native name inference on the RHS.
          expression = remember(expression, init)
        }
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
      const fn = source.slice(node.start, node.end)
      const value = authored?.type === 'FunctionDeclaration' ? remember(fn, authored) : fn
      edits.push({ start: node.start, end: node.end, text: `function ${factory}(){return ${value};}` })
    } else if (node.type === 'ClassDeclaration' && node.id) {
      const expression = `${notebookBinding(node.id.name)} = ${source.slice(node.start, node.end)}`
      edits.push({ start: node.start, end: node.end, text: declared(node.id.name, expression) + ';' })
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end)
  // A simple parameter permits a strict directive; initialize the bridge locals
  // and hoisted notebook declarations after the prologue, on the same line.
  const functions = [...hoisted].map(([name, factory]) => declared(name, `${notebookBinding(name)}=${factory}()`) + ';').join('')
  const check = preflight.length ? `__cmBindings.preflight(${JSON.stringify(preflight)});` : ''
  const preamble = `;var {${cellBindings.join(',')}}=__cmBindings;${check}var __cmWrites=__cmBindings.track(${JSON.stringify([...declarations])});try{`
    + initializeNotebookBindings(varBindings).map(expression => `${expression};`).join('')
    + functions
  source = source.slice(0, directiveEnd) + preamble + source.slice(directiveEnd)
  const wrapped = `(async function(__cmBindings){${source}\n}catch(__cmError){__cmWrites.fail();throw __cmError}})(__cellBindings(${hasBash},${hasRead},${hasEdit},${hasWrite}))`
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
    reads: new Set(refs.filter(ref => ref.isRead()).map(ref => ref.identifier)),
    globals: new Map(refs.filter(ref => ref.identifier.name === 'globalThis')
      .map(ref => [ref.identifier, ref.from.isStrict])),
  }
}

// Resolve writes after lowering. At this point persistent identifiers are free
// global references, and parameters, catch bindings and other locals are native.
function trackNotebookWrites(source: string): string {
  const ast = parse(source, { ecmaVersion: 'latest', ranges: true })
  const { writes, reads, globals } = notebookWriteReferences(ast as Program)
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
    if (node.type === 'UnaryExpression' && node.operator === 'typeof' && node.argument.type === 'Identifier' && reads.has(node.argument)) {
      insert(node.start, `__cmBindings.typeofName(${JSON.stringify(node.argument.name)},()=>`)
      close = ')'
    }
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
          insert(node.start, ' ' + enterAndAssign)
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
          insert(node.right.start, ` __cmWrites.iterations(${keys},[${names}],(`)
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
  // Guest declarations of sh or $ shadow the builtin for this cell.
  return name === 'sh' || name === '$' ? name : `globalThis[${JSON.stringify(name)}]`
}
