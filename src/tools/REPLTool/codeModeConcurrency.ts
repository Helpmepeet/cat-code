import { extname } from 'node:path'
import { parse, type AnyNode } from 'acorn'
import { analyze } from 'eslint-scope'
import type { Program } from 'estree'
import { findToolByName, type Tool, type ToolUseContext } from '../../Tool.js'
import { splitCommandWithOperators } from '../../utils/bash/commands.js'
import { tryParseShellCommand } from '../../utils/bash/shellQuote.js'
import { hasScriptReadHooks } from '../../utils/hooks.js'
import { isPDFExtension } from '../../utils/pdfUtils.js'
import { getSessionEnvVars } from '../../utils/sessionEnvVars.js'
import { BashTool, type BashToolInput } from '../BashTool/BashTool.js'
import { bashCommandIsSafe_DEPRECATED } from '../BashTool/bashSecurity.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'
import type { ShellHelper } from './codeModeShell.js'

const notebookSyntax = { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true } as const

// The worker reserves entered writes. A later assignment can still target
// the same binding before the earlier cell has reached its assignment.
// Fence source-visible conflicts, not entire Scripts with assignments.
export function deferredNotebookWriteNames(source: string): ReadonlySet<string> {
  const writes = new Set<string>()
  // The transform persists top-level declarations; other resolved lexical
  // bindings (including a block that shadows a notebook name) stay local.
  let tree: ReturnType<typeof parse>
  let notebook: ReadonlySet<object>
  try {
    tree = parse(source, { ...notebookSyntax, ranges: true })
    const ast = tree as Program
    const topLevel = new Set<object>(ast.body)
    const scopes = analyze(ast, { ecmaVersion: 2024, optimistic: true })
    const global = scopes.globalScope!
    const persistent = new Set(global.variables.filter(variable => variable.defs.some(def =>
      topLevel.has(def.node) || (def.parent && topLevel.has(def.parent)))))
    notebook = new Set([
      ...global.through.map(ref => ref.identifier),
      ...scopes.scopes.flatMap(scope => scope.references.filter(ref => ref.resolved && persistent.has(ref.resolved))
        .map(ref => ref.identifier)),
    ])
  } catch { return writes } // The worker still owns parsing and entered writes.
  const add = (target: AnyNode): void => {
    switch (target.type) {
      case 'Identifier':
        if (notebook.has(target)) writes.add(target.name)
        break
      case 'MemberExpression':
        if (target.object.type === 'Identifier' && target.object.name === 'globalThis' && notebook.has(target.object)) {
          const key = target.property
          if (!target.computed && key.type === 'Identifier') writes.add(key.name)
          else if (key.type === 'Literal' && typeof key.value === 'string') writes.add(key.value)
          else if (key.type === 'TemplateLiteral' && !key.expressions.length) {
            const name = key.quasis[0]?.value.cooked
            if (name != null) writes.add(name)
          }
        } else if (target.object.type === 'Identifier' || target.object.type === 'MemberExpression') add(target.object)
        break
      case 'ArrayPattern':
        for (const item of target.elements) if (item) add(item)
        break
      case 'ObjectPattern':
        for (const item of target.properties) add(item.type === 'RestElement' ? item.argument : item.value)
        break
      case 'AssignmentPattern': add(target.left); break
      case 'RestElement': add(target.argument); break
    }
  }
  let canHaveSuspended = false
  for (const statement of tree.body) {
    const direct = statement.type === 'ExpressionStatement' ? statement.expression : undefined
    const targets: [node: AnyNode, target: AnyNode][] = []
    const stack: AnyNode[] = [statement]
    while (stack.length) {
      const node = stack.pop()!
      if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) canHaveSuspended = true
      if (node.type === 'AssignmentExpression') targets.push([node, node.left])
      else if (node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete')) targets.push([node, node.argument])
      else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left.type !== 'VariableDeclaration') targets.push([node, node.left])
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const child of value) if (child?.type) stack.push(child)
        } else if (value?.type) stack.push(value)
      }
    }
    // Direct assignments in the synchronous top-level prefix completed
    // before any managed wait. Nested writes can still run after a wait.
    for (const [node, target] of targets) if (node !== direct || canHaveSuspended) add(target)
  }
  return writes
}

const filesystemReaders = new Set(['cat', 'grep', 'head', 'ls', 'nl', 'pwd', 'rg', 'sed', 'stat', 'tail', 'wc'])
// Git writes keep their exclusive turn. The ordinary read-only check below
// still rejects options such as --output on these subcommands.
const gitReaders = new Set(['status', 'diff', 'log', 'show'])
const nonTextFileExtensions = new Set(['.gif', '.ipynb', '.jpeg', '.jpg', '.png', '.webp'])
const readOperators = new Set([';', '|', '&&', '||'])
const readEnvironment = /^(?:LANG|LANGUAGE|LC_(?:ALL|COLLATE|CTYPE|MESSAGES|MONETARY|NUMERIC|TIME)|TERM|NO_COLOR|CLICOLOR(?:_FORCE)?)$/

function canOverlapBash(input: unknown, shellHelper?: ShellHelper): boolean {
  const parsed = BashTool.inputSchema.safeParse(input)
  if (!parsed.success) return false
  const { command, run_in_background, dangerouslyDisableSandbox, work_lifetime }: BashToolInput = parsed.data
  if (run_in_background || dangerouslyDisableSandbox || work_lifetime === 'service' ||
      process.env.CLAUDE_CODE_SHELL_PREFIX) return false

  // The helper builds an isolated cd/export preamble. Use the original reader
  // only when the validated input still contains that exact generated command.
  const scoped = shellHelper?.readLane
  if (scoped && (scoped.wrappedCommand !== command || !scoped.envKeys.every(key => readEnvironment.test(key)))) return false
  const reader = scoped?.command ?? command
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(reader) ||
      bashCommandIsSafe_DEPRECATED(reader).behavior !== 'passthrough') return false

  // Require a list of plain reader invocations. The operator-aware splitter
  // preserves quotes for validation; match it against the parsed tokens to
  // reject normalization ambiguities and any other shell syntax.
  const words = tryParseShellCommand(reader, name => '$' + name)
  if (!words.success || !words.tokens.length) return false
  const parts = splitCommandWithOperators(reader)
  let cursor = 0
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) {
      const operator = words.tokens[cursor++]
      if (!readOperators.has(part) || !operator || typeof operator === 'string' || !('op' in operator) || operator.op !== part) return false
      if (index === parts.length - 1 && part !== ';') return false
      continue
    }
    const executable = /^[ \t]*([a-z]+)(?=[ \t]|$)/.exec(part)?.[1]
    if (!executable || (executable !== 'git' && !filesystemReaders.has(executable))) return false
    const args = tryParseShellCommand(part, name => '$' + name)
    if (!args.success || !args.tokens.every(word => typeof word === 'string' && words.tokens[cursor++] === word)) return false
    if (executable === 'git' && !gitReaders.has(String(args.tokens[1]))) return false
    if (executable === 'rg' && (process.env.RIPGREP_CONFIG_PATH || getSessionEnvVars().get('RIPGREP_CONFIG_PATH') ||
        args.tokens.some(word => typeof word === 'string' && (/^-[A-Za-z]*z/.test(word) || word === '--search-zip')))) return false

    // The documented fixed-string search uses -0 to delimit filenames;
    // --files lists filenames without searching them. These standalone modes
    // are read-only but missing from the ordinary Bash flag allowlist.
    // Execution and authorization still receive the original command.
    const laneCommand = executable === 'rg'
      ? part.replace(/^([ \t]*rg)[ \t]+--files(?=[ \t]|$)/, '$1')
        .replace(/^([ \t]*rg[ \t]+-l)[ \t]+-0(?=[ \t]+-F[ \t])/, '$1')
      : part
    if (!BashTool.isConcurrencySafe({ ...parsed.data, command: laneCommand })) return false
  }
  return parts.length > 0 && cursor === words.tokens.length
}

export function isIndependentNativeFileRead(tool: Tool, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  if (tool === FileReadTool) {
    const { file_path, pages } = input as { file_path?: unknown; pages?: unknown }
    // Text Read uses an invocation-local cache in Script. Notebook and media
    // results have separate state and delivery paths.
    if (typeof file_path === 'string' && file_path.length > 0 && pages === undefined) {
      const extension = extname(file_path).toLowerCase()
      return !nonTextFileExtensions.has(extension) && !isPDFExtension(extension)
    }
  } else if (tool === GlobTool || tool === GrepTool) {
    const { pattern, path } = input as { pattern?: unknown; path?: unknown }
    // A Glob pattern can choose its own root. A scoped Grep can walk the
    // workspace to suggest an alternate location for a missing target.
    return typeof pattern === 'string' &&
      (tool === GlobTool ? !/[/\\:]/.test(pattern) : path === undefined || path === '' || path === '.')
  }
  return false
}

/** This is only a lane decision. The normal tool pipeline still validates and
 * authorizes the input, discovers instructions, and checks live authority. */
export function canOverlapCodeModeRead(
  context: Pick<ToolUseContext, 'agentId' | 'getAppState' | 'nestedMemoryAttachmentTriggers' | 'codeModeShellHelper'> & {
    options: Pick<ToolUseContext['options'], 'tools'>
  },
  name: string,
  input: unknown,
  shellHelper: ShellHelper | false | undefined = context.codeModeShellHelper,
): boolean {
  const tool = findToolByName(context.options.tools, name)
  if (!tool || context.nestedMemoryAttachmentTriggers?.size) return false
  return (tool === BashTool ? canOverlapBash(input, shellHelper || undefined) : isIndependentNativeFileRead(tool, input)) &&
    !hasScriptReadHooks(context, tool.name)
}
