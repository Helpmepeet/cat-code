import { codeModeInput, type CodeModeCall } from './codeMode.js'
import { deriveToolFamily } from './transcriptProjector.js'

export type CodeModeCommandKind = 'bash' | 'edit' | 'git' | 'read' | 'search' | 'test' | 'web'
export type CodeModeCommandPairKey =
  | `bash+${'edit' | 'git' | 'read' | 'search' | 'test' | 'web'}`
  | `edit+${'git' | 'read' | 'search' | 'test' | 'web'}`
  | `git+${'read' | 'search' | 'test' | 'web'}`
  | `read+${'search' | 'test' | 'web'}`
  | `search+${'test' | 'web'}`
  | 'test+web'

export type CodeModeCommandIconIntent = Readonly<{
  key: CodeModeCommandKind | CodeModeCommandPairKey | 'script' | 'pipeline'
  kinds: readonly CodeModeCommandKind[]
}>

const SCRIPT_ICON: CodeModeCommandIconIntent = { key: 'script', kinds: [] }
const PIPE_FILTERS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'jq'])
const SHELL_GLUE = new Set(['cd', 'echo', 'true', 'env'])
const PACKAGE_RUNNERS = new Set(['bun', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'swift'])

/** Heredoc bodies and comments are text the shell never runs. */
export function withoutShellText(command: string): string {
  return command
    .replace(/(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=[\s)"]|$)/g, '$3')
    .replace(/"(?:\\[\s\S]|[^"\\])*"|'[^']*'|(^|\s)#[^\n]*/g, (token, before?: string) => before === undefined ? token : before)
}

/** The words of the program a wrapper starts: `env A=1 bun test`, `timeout 60 bun test`. */
function unwrapped(words: readonly string[]): readonly string[] {
  if (words[0] !== 'env' && words[0] !== 'timeout') return words
  const start = words.findIndex((word, index) => index > 0 && !word.startsWith('-'))
  return start < 0 ? words : words.slice(words[0] === 'timeout' ? start + 1 : start)
}

function shellKind(bin: string, args: readonly string[]): CodeModeCommandKind | undefined {
  if (SHELL_GLUE.has(bin)) return undefined
  switch (bin) {
    case 'git': case 'gh': return 'git'
    case 'rg': case 'grep': case 'fd': case 'find': case 'ag': return 'search'
    case 'cat': case 'head': case 'tail': case 'jq': case 'wc': case 'stat': return 'read'
    case 'sed': return args.includes('-i') ? 'edit' : 'read'
    case 'curl': case 'wget': return 'web'
    case 'pytest': case 'vitest': case 'jest': return 'test'
    case 'node': if (args.some(word => /^--test(?:$|[-=])/.test(word))) return 'test'; break
    case 'python': case 'python3': if (/^(?:unittest|pytest)$/.test(args[args.indexOf('-m') + 1] ?? '')) return 'test'; break
  }
  if (PACKAGE_RUNNERS.has(bin)) {
    const task = args.find(word => !word.startsWith('-') && word !== 'app' && word !== 'run')
    if (task && (/^test(?::|$)/.test(task) || task === 'vitest' || task === 'jest')) return 'test'
  }
  return 'bash'
}

/** A display heuristic for recorded shell commands, not a shell parser. */
function addShellKinds(command: string, kinds: Set<CodeModeCommandKind>): void {
  // Quoted or escaped separators belong to arguments, not to the pipeline.
  const unquoted = withoutShellText(command).replace(/\\\r?\n|\\[^\r\n]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/g,
    token => token === '\\\n' || token === '\\\r\n' ? '' : '""')
  for (const statement of unquoted.split(/\|\||&&|[;\n]/)) {
    let hasPrimary = false
    for (const stage of statement.split('|')) {
      const [executable, ...args] = unwrapped(stage.trim().split(/\s+/).filter(word => !/^[A-Za-z_]\w*=/.test(word)))
      if (!executable) continue
      const bin = executable.slice(executable.lastIndexOf('/') + 1)
      if (hasPrimary && PIPE_FILTERS.has(bin)) continue
      const kind = shellKind(bin, args)
      if (kind) {
        kinds.add(kind)
        hasPrimary = true
      }
    }
  }
}

export function commandIconForKinds(kinds: readonly CodeModeCommandKind[]): CodeModeCommandIconIntent {
  switch (kinds.length) {
    case 0: return SCRIPT_ICON
    case 1: return { key: kinds[0]!, kinds }
    case 2: return { key: [...kinds].sort().join('+') as CodeModeCommandPairKey, kinds }
    default: return { key: 'pipeline', kinds }
  }
}

/** Classify recorded children only; Script source is not execution evidence. */
export function classifyCodeModeCommandIcon(calls: readonly CodeModeCall[]): CodeModeCommandIconIntent {
  const distinct = new Set<CodeModeCommandKind>()
  for (const call of calls) {
    switch (deriveToolFamily(call.name)) {
      case 'bash': {
        const command = codeModeInput(call).command
        if (typeof command === 'string' && !call.inputOmission) addShellKinds(command, distinct)
        break
      }
      case 'edit': case 'write': case 'notebook': distinct.add('edit'); break
      case 'grep': distinct.add('search'); break
      case 'read': distinct.add('read'); break
      case 'web': case 'mcp': case 'computer': distinct.add('web'); break
      default: distinct.add(call.name === 'ToolSearch' ? 'search' : 'bash'); break
    }
  }
  return commandIconForKinds([...distinct])
}
