import { extname } from 'node:path'
import { findToolByName, type Tool, type ToolUseContext } from '../../Tool.js'
import { tryParseShellCommand } from '../../utils/bash/shellQuote.js'
import { hasScriptReadHooks } from '../../utils/hooks.js'
import { isPDFExtension } from '../../utils/pdfUtils.js'
import { getSessionEnvVars } from '../../utils/sessionEnvVars.js'
import { BashTool, type BashToolInput } from '../BashTool/BashTool.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { GlobTool } from '../GlobTool/GlobTool.js'
import { GrepTool } from '../GrepTool/GrepTool.js'

const filesystemReaders = new Set(['cat', 'head', 'ls', 'nl', 'pwd', 'rg', 'stat', 'tail', 'wc'])
const nonTextFileExtensions = new Set(['.gif', '.ipynb', '.jpeg', '.jpg', '.png', '.webp'])

function canOverlapBash(input: unknown): boolean {
  const parsed = BashTool.inputSchema.safeParse(input)
  if (!parsed.success) return false
  const { command, run_in_background, dangerouslyDisableSandbox, work_lifetime }: BashToolInput = parsed.data
  if (run_in_background || dangerouslyDisableSandbox || work_lifetime === 'service' ||
      process.env.CLAUDE_CODE_SHELL_PREFIX || /[\x00-\x08\x0a-\x1f\x7f]/.test(command)) return false

  // Admit a single simple invocation of a filesystem reader. Bash's broader
  // permission classifier also accepts compounds and tools such as compilers.
  const executable = /^[ \t]*([a-z]+)(?=[ \t]|$)/.exec(command)?.[1]
  if (!executable || !filesystemReaders.has(executable)) return false
  const words = tryParseShellCommand(command, name => '$' + name)
  if (!words.success || !words.tokens.every(word => typeof word === 'string')) return false
  if (executable === 'rg' && (process.env.RIPGREP_CONFIG_PATH || getSessionEnvVars().get('RIPGREP_CONFIG_PATH') ||
      words.tokens.some(word => typeof word === 'string' && (/^-[A-Za-z]*z/.test(word) || word === '--search-zip')))) return false

  // The documented fixed-string search uses -0 to delimit filenames. Ignore
  // this output-only flag in the lane check. Authorization and execution
  // both receive the original command.
  const laneCommand = executable === 'rg'
    ? command.replace(/^([ \t]*rg[ \t]+-l)[ \t]+-0(?=[ \t]+-F[ \t])/, '$1')
    : command
  return BashTool.isConcurrencySafe(laneCommand === command ? parsed.data : { ...parsed.data, command: laneCommand })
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
  context: Pick<ToolUseContext, 'agentId' | 'getAppState' | 'nestedMemoryAttachmentTriggers'> & {
    options: Pick<ToolUseContext['options'], 'tools'>
  },
  name: string,
  input: unknown,
): boolean {
  const tool = findToolByName(context.options.tools, name)
  if (!tool || context.nestedMemoryAttachmentTriggers?.size) return false
  return (tool === BashTool ? canOverlapBash(input) : isIndependentNativeFileRead(tool, input)) &&
    !hasScriptReadHooks(context, tool.name)
}
