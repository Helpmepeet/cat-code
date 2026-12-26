import { extname } from 'node:path'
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

const filesystemReaders = new Set(['cat', 'grep', 'head', 'ls', 'nl', 'pwd', 'rg', 'sed', 'stat', 'tail', 'wc'])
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
    if (!executable || !filesystemReaders.has(executable)) return false
    const args = tryParseShellCommand(part, name => '$' + name)
    if (!args.success || !args.tokens.every(word => typeof word === 'string' && words.tokens[cursor++] === word)) return false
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
