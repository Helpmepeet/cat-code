import { basename, isAbsolute, resolve } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { parse } from 'shell-quote'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import { getNestedMemoryAttachmentsForFile, createAttachmentMessage } from '../../utils/attachments.js'
import { getCwd } from '../../utils/cwd.js'
import { expandPath } from '../../utils/path.js'
import { getPreparedFileMutation, getPreparedFileMutationSet, getPreparedFileRead } from '../../utils/fileAuthorization.js'
import { splitCommand_DEPRECATED } from '../../utils/bash/commands.js'
import { extractHeredocs } from '../../utils/bash/heredoc.js'
import { getParserModule, type TsNode } from '../../utils/bash/bashParser.js'
import { RIPGREP_READ_ONLY_COMMANDS } from '../../utils/shell/readOnlyCommandValidation.js'
import { isNormalizedCdCommand } from '../BashTool/bashPermissions.js'
import { getPatchMutationPaths } from '../FilePatchTool/parser.js'
import { logError } from '../../utils/log.js'

function addTarget(paths: Set<string>, path: string): void {
  if (paths.size < 256) paths.add(path)
}

// A standalone cat can copy its literal stdin to a static file. Keep that
// redirection and following commands visible along with ambiguous heredocs.
function withoutLiteralStdin(command: string): string {
  const { heredocs } = extractHeredocs(command)
  if (heredocs.size !== 1) return command
  const doc = heredocs.values().next().value!
  const before = command.slice(0, doc.operatorStartIndex).replace(/^[ \t\n]*/, '')
  const after = command.slice(doc.operatorEndIndex, doc.contentStartIndex)
  const header = `${before} ${after}`
  if (!/^cat(?:[ \t]*>>?[ \t]*(?:[A-Za-z0-9_./-]+|'[^'\r\n]+'|"[^"\\$`!\r\n]+"))?[ \t]*$/.test(header)) return command
  const operator = command.slice(doc.operatorStartIndex, doc.operatorEndIndex)
  const quoted = /^<<-?[ \t]*(['"])[A-Za-z_]\w*\1$/.test(operator)
  const plain = /^<<-?[ \t]*[A-Za-z_]\w*$/.test(operator)
  if (!quoted && (!plain || /[$`\\]/.test(command.slice(doc.contentStartIndex, doc.contentEndIndex)))) return command
  const rest = command.slice(doc.contentEndIndex)
  if (rest && !rest.startsWith('\n')) return command
  return rest ? `${header};${rest}` : header
}

// Match the literal setup emitted by the shell helper on the final executable
// command. Rewritten or dynamic directory changes fall back to the ordinary
// scan. A generated cd stops the command on failure and avoids CDPATH lookup.
const quotedSetupWord = String.raw`'[^'\0]*'(?:\\''[^'\0]*')*`
const setupEnd = String.raw` \|\| exit \$\?\n`
const shellCwdSetup = new RegExp(`^cd -- (${quotedSetupWord})${setupEnd}`)
const envName = '[A-Za-z_][A-Za-z0-9_]*'
const shellEnvReset = String.raw`if \\unset -n -- 2>/dev/null; then \\unset -n -- (${envName}(?: ${envName})*) \|\| exit \$\?; fi\n\\unset -v -- \1${setupEnd}`
const shellEnvSetup = new RegExp(`^(?:${shellEnvReset})?export(?: ${envName}=${quotedSetupWord})+${setupEnd}`)

async function shellHelperInstructionTargets(command: string, base: string, paths: Set<string>): Promise<void> {
  const cwd = shellCwdSetup.exec(command)
  let scope: string | undefined = base
  if (cwd) {
    const dir = cwd[1]!.slice(1, -1).replaceAll("'\\''", "'")
    if (!isAbsolute(dir) && !dir.startsWith('./')) {
      literalShellPaths(command, base, paths)
      return
    }
    const directory = resolve(base, dir)
    addTarget(paths, directory)
    scope = await realpath(directory).then(async path =>
      (await stat(path)).isDirectory() ? path : undefined,
    ).catch(() => undefined)
    command = command.slice(cwd[0].length)
  }
  // Literal environment values do not themselves name filesystem operands.
  command = command.replace(shellEnvSetup, '')
  literalShellPaths(command, scope, paths)
}

function literalShellPaths(command: string, base: string | undefined, paths: Set<string>, depth = 0, checkDirectoryChanges = true): void {
  if (depth > 3) return
  const legacyCommand = withoutLiteralStdin(command)
  const root = getParserModule()?.parse(command)
  if (!root) return
  if (base !== undefined && checkDirectoryChanges) {
    const commands = splitCommand_DEPRECATED(legacyCommand)
    const newlineCommands = legacyCommand.includes('\n') ? outerShellCommands(root) : []
    if ((commands.length > 1 && commands.some(isNormalizedCdCommand)) ||
        (newlineCommands.length > 1 && newlineCommands.some(part => splitCommand_DEPRECATED(part).some(isNormalizedCdCommand)))) {
      // Don't guess the cwd of later commands. A leading literal cd operand
      // is relative to the starting cwd; absolute targets need no cwd at all.
      const directory = leadingLiteralCd(root)
      if (directory !== undefined) addTarget(paths, resolve(base, directory))
      base = undefined
    }
  }
  const { commands, literalSearches, literalStdin, backtickBodies } = parsedShellPaths(root, base === undefined)
  let legacyInput: string | undefined
  if (base !== undefined) {
    legacyInput = legacyCommand === command ? replaceShellSpans(command, literalStdin) : legacyCommand
    scanLiteralShellPaths(legacyInput, base, paths, depth, checkDirectoryChanges)
  }
  // Scan executable nodes at any depth, including substitutions in words and
  // assignments. This pass only discovers paths. Directory changes inside a
  // substitution must not be counted as outer compound directory changes.
  for (const part of commands) {
    if (part !== legacyInput) scanLiteralShellPaths(part, base, paths, depth, false)
  }
  for (const search of literalSearches) {
    for (const path of search) addShellTarget(paths, base, path)
  }
  for (const body of backtickBodies) literalShellPaths(body, base, paths, depth + 1, false)
}

function outerShellCommands(root: TsNode): string[] {
  const commands: string[] = []
  const nodes: TsNode[] = [root]
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.type === 'command' || node.type === 'redirected_statement') {
      if (node.children.some(child => child.type === 'heredoc_redirect')) {
        // Inspect the command and file redirects without treating the payload
        // of a heredoc as argv. The original scan still runs in full.
        const header = node.children.filter(child => child.type === 'command' || child.type === 'file_redirect')
        if (header.length) commands.push(header.map(child => child.text).join(' '))
      } else commands.push(node.text)
    } else if (node.type === 'program' || node.type === 'list' || node.type === 'pipeline') {
      for (let index = node.children.length - 1; index >= 0; index--) nodes.push(node.children[index]!)
    }
  }
  return commands
}

function isLiteralShellWord(node: TsNode): boolean {
  switch (node.type) {
    case 'command_name':
    case 'concatenation':
      return node.children.length > 0 && node.children.every(isLiteralShellWord)
    case 'word':
    case 'number':
      return !node.text.startsWith('~') && /^(?:[^\\$`*?[\]{}!\r\n\0]|\\[^\r\n\0])+$/.test(node.text)
    case 'raw_string':
      return /^'[^'\0]*'$/.test(node.text)
    case 'string':
      return /^"(?:[^"\\$`!\0]|\\["\\$`])*"$/.test(node.text)
    default:
      return false
  }
}

function leadingLiteralCd(root: TsNode): string | undefined {
  let command = root.children.find(node => node.type !== 'comment')
  while (command?.type === 'list' || command?.type === 'redirected_statement') {
    command = command.children[0]
  }
  if (command?.type !== 'command' || !command.children.every(isLiteralShellWord)) return
  const [name, first, second, ...rest] = parse(command.text)
  if (name !== 'cd' || rest.length || (first !== '--' && second !== undefined)) return
  const operand = first === '--' ? second : first
  if (typeof operand === 'string' && operand && operand !== '-' &&
      (first === '--' || !operand.startsWith('-'))) return operand
}

type ShellReplacement = { node: TsNode; replacement: string }

// Mask expansions so their fragments aren't mistaken for argv. Executable
// children of expansions are still visited by the AST walk.
function maskDynamicWords(node: TsNode, words: TsNode[]): string {
  const replacements = words.filter(child => !isLiteralShellWord(child)).map(child => ({
    node: child,
    replacement: child.type === 'variable_assignment' ? 'UNKNOWN=$' : '$',
  }))
  return replaceShellSpans(node.text, replacements, node.startIndex)
}

function parsedShellPaths(root: TsNode, absoluteOnly: boolean) {
  const commands = new Set<string>()
  const literalSearches: string[][] = []
  const literalStdin: ShellReplacement[] = []
  const backtickBodies = new Set<string>()
  const word = (node: TsNode) => !absoluteOnly || isLiteralShellWord(node) ? node.text : '$'
  const nodes = [root]
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.type === 'comment' || node.type === 'raw_string') continue
    if (node.type === 'command') {
      commands.add(absoluteOnly ? maskDynamicWords(node, node.children) : node.text)
      if (/^rg[ \t]/.test(node.text) && node.children.every(isLiteralShellWord)) {
        const [, ...args] = parse(node.text)
        if (args.every(arg => typeof arg === 'string')) literalSearches.push(getLiteralRipgrepTargets(args))
      }
    }
    const [first, second, third] = node.children
    // Supply a command name so the existing scanner checks standalone redirects.
    if (node.type === 'file_redirect') {
      const operands = node.children.slice(first?.type === 'file_descriptor' ? 2 : 1)
      commands.add(`true ${absoluteOnly ? maskDynamicWords(node, operands) : node.text}`)
    }
    // Shell file tests have path operands. String and arithmetic tests do not.
    if (node.type === 'unary_expression' && first?.type === 'test_operator' && second &&
        /^-[abcdefghkLNOprSsuwxG]$/.test(first.text)) commands.add(`stat -- ${word(second)}`)
    if (node.type === 'binary_expression' && first && second?.type === 'test_operator' && third &&
        ['-ef', '-nt', '-ot'].includes(second.text)) commands.add(`stat -- ${word(first)} ${word(third)}`)
    if (node.type === 'command_substitution' && first?.text === '`' && node.children.at(-1)?.text === '`') {
      // Old-style substitutions remove these escapes before parsing their
      // body, so escaped inner backticks are executable in that body.
      const raw = node.text.slice(1, -1)
      const decoded = raw.replace(/\\([`$\\])/g, '$1')
      if (decoded !== raw) backtickBodies.add(decoded)
    }
    if (!absoluteOnly && node.type === 'redirected_statement' && node.children.some(child => child.type === 'heredoc_redirect')) {
      const replacement = withoutLiteralStdin(node.text)
      if (replacement !== node.text) literalStdin.push({ node, replacement })
    }
    // A quoted heredoc body has no executable children. An unquoted body can
    // contain substitutions, and only those children are visited as commands.
    for (let index = node.children.length - 1; index >= 0; index--) nodes.push(node.children[index]!)
  }
  return { commands, literalSearches, literalStdin, backtickBodies }
}

function replaceShellSpans(command: string, replacements: ShellReplacement[], start = 0): string {
  if (!replacements.length) return command
  const input = Buffer.from(command)
  const parts: string[] = []
  let cursor = 0
  for (const { node, replacement } of replacements) {
    const from = node.startIndex - start
    const to = node.endIndex - start
    if (from < cursor || input.toString('utf8', from, to) !== node.text) continue
    parts.push(input.toString('utf8', cursor, from), replacement)
    cursor = to
  }
  parts.push(input.toString('utf8', cursor))
  return parts.join('')
}

function addShellTarget(paths: Set<string>, base: string | undefined, path: string): void {
  if (base !== undefined || isAbsolute(path)) addTarget(paths, resolve(base ?? '', path))
}

function getLiteralRipgrepTargets(args: string[]): string[] {
  const { safeFlags } = RIPGREP_READ_ONLY_COMMANDS.rg!
  const positional: string[] = []
  const patternFiles: string[] = []
  let explicitPattern = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--') {
      positional.push(...args.slice(index + 1))
      break
    }
    // The NUL filename delimiter consumes no argument.
    if (arg === '-0') continue
    if (!arg.startsWith('-') || arg === '-') {
      positional.push(arg)
      continue
    }
    const equals = arg.indexOf('=')
    const flag = equals < 0 ? arg : arg.slice(0, equals)
    if (flag === '--help' || flag === '--version' || flag === '--type-list') return []
    const kind = safeFlags[flag]
    if (kind === 'none') continue
    if (!kind) {
      // A group of boolean short flags, such as -lF, has no operand.
      if (/^-[A-Za-z]+$/.test(arg) && [...arg.slice(1)].every(letter => safeFlags[`-${letter}`] === 'none')) continue
      if (/^-[ABCmd]\d+$/.test(arg)) continue
      return []
    }
    const value = equals < 0 ? args[++index] : arg.slice(equals + 1)
    if (value === undefined) return []
    if (flag === '-e' || flag === '--regexp' || flag === '-f') explicitPattern = true
    if (flag === '-f') patternFiles.push(value)
  }
  return [...patternFiles, ...positional.slice(explicitPattern ? 0 : 1)].filter(path => path && path !== '-')
}

function scanLiteralShellPaths(command: string, base: string | undefined, paths: Set<string>, depth: number, checkDirectoryChanges: boolean): void {
  let executable = ''
  let argument = 0
  let redirected = false
  let shellSource = false
  let optionsEnded = false
  for (const token of parse(command, name => '$' + name)) {
    if (typeof token !== 'string') {
      if ('op' in token && ['>', '>>', '<', '>|'].includes(token.op)) redirected = true
      else if ('op' in token && [';', '&&', '||', '|', '&', '\n'].includes(token.op)) { executable = ''; argument = 0; optionsEnded = false }
      continue
    }
    if (!executable) {
      if (/^[A-Za-z_]\w*=/.test(token)) continue
      if (token.includes('/') || token.startsWith('.')) addShellTarget(paths, base, token)
      executable = basename(token)
      continue
    }
    if (shellSource) { literalShellPaths(token, base, paths, depth + 1, checkDirectoryChanges); shellSource = false; continue }
    if (['sh', 'bash', 'zsh'].includes(executable) && token === '-c') { shellSource = true; continue }
    if (!redirected && token === '--') { optionsEnded = true; continue }
    if (!token || (!redirected && !optionsEnded && token.startsWith('-')) ||
        (base !== undefined && /[\n$*?{}]/.test(token))) continue
    argument++
    const filesystemArgument = ['cd', 'cat', 'head', 'tail', 'ls', 'nl', 'stat', 'wc', 'find', 'touch', 'rm', 'mv', 'cp', 'mkdir', 'rmdir', 'chmod', 'chown'].includes(executable)
    const patternArgument = ['grep', 'rg', 'sed', 'awk'].includes(executable) && argument === 1
    const pathArgument = !['printf', 'echo'].includes(executable) && !patternArgument && (token.includes('/') || token.startsWith('.'))
    if (redirected || filesystemArgument || pathArgument) addShellTarget(paths, base, token)
    redirected = false
  }
}

/** Uses ordinary managed-session, allowed-path, conditional-rule and dedup policy. */
export async function discoverCodeModeInstructions(context: ToolUseContext, name: string, input: unknown, qualifiedPath?: string): Promise<Message[]> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  if (!qualifiedPath && !['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'PowerShell', 'apply_patch', 'NotebookEdit', 'LSP'].includes(name)) return []
  const args = input as Record<string, unknown>
  const paths = new Set<string>()
  const base = typeof args.cwd === 'string' ? expandPath(args.cwd) : getCwd()
  const read = getPreparedFileRead(context, name, args)
  const mutation = getPreparedFileMutation(context, name, args)
  const mutationSet = getPreparedFileMutationSet(context, name, args)
  const preparedPaths = [read, read?.alternate?.capability ? read.alternate : undefined, mutation, ...(mutationSet?.byPath.values() ?? [])]
  for (const file of preparedPaths) {
    if (!file) continue
    addTarget(paths, file.originalPath)
    addTarget(paths, file.canonicalPath)
    if (file.actualPath) addTarget(paths, file.actualPath)
  }
  if (qualifiedPath) addTarget(paths, expandPath(qualifiedPath, base))
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'cwd']) {
    if (typeof args[key] === 'string') addTarget(paths, key === 'cwd' ? base : expandPath(args[key], base))
  }
  if (['Glob', 'Grep', 'Bash', 'PowerShell'].includes(name)) addTarget(paths, resolve(base, '__code_mode_instruction_preflight__'))
  if (name === 'Bash' && typeof args.command === 'string') {
    // Literal shell arguments are known before execution. Expansions and computed
    // destinations are not interpreted as authority or guessed filesystem targets.
    try {
      if (context.codeModeUntrimmedBashOutput) await shellHelperInstructionTargets(args.command, base, paths)
      else literalShellPaths(args.command, base, paths)
    } catch (error) { logError(error) }
  }
  if (name === 'apply_patch' && !mutationSet) for (const path of getPatchMutationPaths(input)) addTarget(paths, expandPath(path, base))
  context.loadedNestedMemoryPaths ??= new Set()
  const messages: Message[] = []
  for (const path of paths) {
    if (process.platform === 'win32' && (path.startsWith('\\\\') || path.startsWith('//'))) continue
    const attachments = await getNestedMemoryAttachmentsForFile(path, context, context.getAppState())
    messages.push(...attachments.map(createAttachmentMessage))
    const directory = await stat(path).then(value => value.isDirectory(), () => false)
    if (directory) {
      const nested = await getNestedMemoryAttachmentsForFile(resolve(path, '__code_mode_instruction_preflight__'), context, context.getAppState())
      messages.push(...nested.map(createAttachmentMessage))
    }
  }
  return messages
}
