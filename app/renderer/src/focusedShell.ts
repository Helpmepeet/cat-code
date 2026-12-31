/**
 * What a recorded shell command did, for its line in Focus. Pure data, no JSX.
 *
 *   shellLooks(command, output)     the files read and searches made, or null when it did real work
 *   shortShellCommand(command)      the command without the folder change and output plumbing
 *   shellVerdict(command, result)   what the record proves about the outcome
 *   shellTokens(command)            words to colour
 *
 * A display heuristic, not a shell parser. Syntax it does not follow counts as
 * real work, so nothing is reworded on a guess, and a result it cannot prove
 * gets no mark.
 */

type Statement = { stages: string[][]; next: ';' | '&&' | '||' | null }
export type ShellLook = {
  verb: 'Read' | 'Searched' | 'Listed'
  target: string
  /** Files and folders searched. */
  where: readonly string[]
  /** The lines read, as "10–40". */
  range: string | null
  /** This part's own output, in the shape the read and search bodies expect. */
  output: string | null
}

const MAX_COMMAND_CHARS = 20_000

/** Statements of a plain command line, or null for loops, substitutions, heredocs and file output. */
function statementsOf(command: string): Statement[] | null {
  if (command.length > MAX_COMMAND_CHARS) return null
  const statements: Statement[] = []
  let stages: string[][] = [[]], word = '', inWord = false
  const endWord = () => { if (inWord) stages.at(-1)!.push(word); word = ''; inWord = false }
  const endStatement = (next: Statement['next']) => {
    endWord()
    if (stages.some(stage => stage.length)) statements.push({ stages, next })
    else if (statements.length && next) statements.at(-1)!.next = next
    stages = [[]]
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (c === '\\') {
      if (command[i + 1] === '\n') { i++; continue }
      word += command[++i] ?? ''; inWord = true
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) return null
      word += command.slice(i + 1, end); inWord = true; i = end
    } else if (c === '"') {
      inWord = true
      for (i++; command[i] !== '"'; i++) {
        if (i >= command.length || command[i] === `\`` || command[i] === '$' && command[i + 1] === '(') return null
        if (command[i] === '\\' && /["\\$`]/.test(command[i + 1] ?? '')) i++
        word += command[i]
      }
    } else if (c === '#' && !inWord) {
      const end = command.indexOf('\n', i)
      i = end < 0 ? command.length : end - 1
    } else if (c === ' ' || c === '\t') endWord()
    else if (c === '\n' || c === ';') endStatement(';')
    else if (c === '&' && command[i + 1] === '&') { endStatement('&&'); i++ }
    else if (c === '|' && command[i + 1] === '|') { endStatement('||'); i++ }
    else if (c === '|') { endWord(); stages.push([]) }
    else if (c === '>') {
      // Only discarded or merged output leaves the command a plain read.
      if (/^\d?$/.test(word)) { word = ''; inWord = false } else endWord()
      const target = /^>?\s*(&\d|\/dev\/null)(?=[\s;|&)]|$)/.exec(command.slice(i + 1))
      if (!target) return null
      i += target[0].length
    } else if (c === '<' || c === '(' || c === ')' || c === '&' || c === `\`` || c === '$' && command[i + 1] === '(') return null
    else { word += c; inWord = true }
  }
  endStatement(null)
  return statements.some(({ stages: [first] }) => /^(?:for|while|until|if|case|function|\{|\[\[)$/.test(first![0] ?? '')) ? null : statements
}

const GLUE = new Set(['cd', 'echo', 'printf', 'true', ':', 'pwd', 'set', 'export', 'exit'])
const FILTERS = new Set(['head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'jq', 'sed', 'awk', 'rg', 'grep', 'cat', 'column', 'nl', 'paste', 'fold'])
const READERS = new Set(['cat', 'head', 'tail', 'nl', 'wc', 'stat', 'file', 'sed', 'jq', 'awk', 'less', 'bat'])
const LISTERS = new Set(['ls', 'find', 'fd', 'tree'])
const SEARCH_VALUES = /^(?:-[gtTmABCMdjrf]|--(?:glob|iglob|type|type-not|max-count|after-context|before-context|context|max-columns|max-depth|threads|replace|sort|color|include|exclude|exclude-dir))$/
const READ_VALUES = /^-[ncdbs]$/

/** The program a stage runs, past leading assignments; an assignment alone runs nothing. */
const program = (stage: readonly string[]) => {
  const word = stage.find(word => !/^\w+=/.test(word))
  return word === undefined ? 'true' : word.replace(/^.*\//, '')
}
const writes = (stage: readonly string[]) => program(stage) === 'sed' && stage.some(word => /^(?:-[a-zA-Z]*i|--in-place)/.test(word)) ||
  program(stage) === 'find' && stage.some(word => /^-(?:delete|exec|execdir|ok|fprint)/.test(word))

function isLook(statement: Statement): boolean {
  const [first, ...rest] = statement.stages
  const bin = program(first!)
  return (READERS.has(bin) || LISTERS.has(bin) || bin === 'rg' || bin === 'grep' || bin === 'ag') &&
    !statement.stages.some(writes) && rest.every(stage => FILTERS.has(program(stage)))
}

/** Lines sed prints from a script made only of ranges, such as "10,40p;80p". */
function sedRanges(script: string): [number, number][] | null {
  if (!/^\s*\d+(?:,\d+)?p(?:\s*;\s*\d+(?:,\d+)?p)*\s*;?\s*$/.test(script)) return null
  return [...script.matchAll(/(\d+)(?:,(\d+))?p/g)].map(match => [Number(match[1]), Number(match[2] ?? match[1])])
}

type Part = Omit<ShellLook, 'output'> & { ranges: [number, number][] | null }

function lookParts(statement: Statement): Part[] {
  const [first, second] = statement.stages
  const bin = program(first!), args = first!.slice(1)
  if (LISTERS.has(bin) || bin === 'rg' && args.includes('--files')) {
    const target = args.filter((word, i) => !word.startsWith('-') && !/^-(?:name|iname|path|type|maxdepth|mindepth|mtime|newer|size|g)$/.test(args[i - 1] ?? ''))
    return [{ verb: 'Listed', target: target.join(' ') || 'this folder', where: [], range: null, ranges: null }]
  }
  if (bin === 'rg' || bin === 'grep' || bin === 'ag') {
    let pattern: string | null = null
    const where: string[] = []
    for (let i = 0; i < args.length; i++) {
      const word = args[i]!
      if (word === '-e' || word === '--regexp') pattern ??= args[++i] ?? ''
      else if (SEARCH_VALUES.test(word)) i++
      else if (word.startsWith('-') && word.length > 1) continue
      else if (pattern === null) pattern = word
      else where.push(word)
    }
    return [{ verb: 'Searched', target: pattern ?? '', where, range: null, ranges: null }]
  }
  const files: string[] = []
  let script: string | null = null
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!
    if (bin === 'sed' || bin === 'awk' || bin === 'jq') {
      if (word === '-e' || word === '-f') script ??= args[++i] ?? ''
      else if (word.startsWith('-') && word.length > 1) continue
      else if (script === null) script = word
      else files.push(word)
    } else if (READ_VALUES.test(word)) i++
    else if (!word.startsWith('-')) files.push(word)
  }
  // "nl file | sed -n '10,40p'" reads the range the filter keeps.
  const ranges = files.length !== 1 ? null : bin === 'sed' && args.includes('-n') && script && !second ? sedRanges(script)
    : (bin === 'nl' || bin === 'cat') && statement.stages.length === 2 && program(second!) === 'sed' && second!.includes('-n')
      ? sedRanges(second!.find((word, i) => i > 0 && !word.startsWith('-')) ?? '') : null
  return files.map(file => ({ verb: 'Read', target: file, where: [], ranges,
    range: ranges?.map(([from, to]) => from === to ? String(from) : from + '–' + to).join(', ') ?? null }))
}

const numbered = (lines: readonly string[], from: number) => lines.map((line, index) => (from + index) + '\t' + line)

/** The part of the output that belongs to each look, only when the lengths or locators settle it. */
function splitOutput(statements: readonly Statement[], looks: readonly (readonly Part[])[], output: string): (string | null)[] {
  const flat = looks.flat()
  const all = output.replace(/\n$/, '').split('\n')
  if (flat.length === 1 && statements.length === 1) {
    const { ranges } = flat[0]!
    // "nl" already printed its own numbers.
    if (!ranges || program(statements[0]!.stages[0]!) === 'nl') return [output]
    if (ranges.length === 1 && all.length <= ranges[0]![1] - ranges[0]![0] + 1) return [numbered(all, ranges[0]![0]).join('\n')]
  }
  const lengths = statements.map((statement, index): number | null => {
    const parts = looks[index]!
    if (!parts.length) {
      const [bin, ...words] = statement.stages[0]!
      return bin === 'cd' || bin === 'true' || bin === ':' ? 0 : bin === 'echo' && words[0] !== '-n' ? words.join(' ').split('\n').length : null
    }
    return parts.length === 1 && parts[0]!.ranges ? parts[0]!.ranges!.reduce((sum, [from, to]) => sum + to - from + 1, 0) : null
  })
  const open = lengths.flatMap((length, index) => length === null ? [index] : [])
  const rest = all.length - lengths.reduce<number>((sum, length) => sum + (length ?? 0), 0)
  const none = flat.map(() => null)
  if (rest < 0 || open.length > 1 || !open.length && rest !== 0) return none
  const own: (string | null)[] = []
  let at = 0
  for (const [index, parts] of looks.entries()) {
    const lines = all.slice(at, at + (lengths[index] ?? rest))
    at += lines.length
    if (lengths[index] === null) {
      // An open part is trusted only when every line carries a match locator.
      if (parts[0]?.verb !== 'Searched' || !lines.length || !lines.every(line => line === '--' || /^(?:[^\s:]+[:-])?\d+[:-]/.test(line))) return none
      own.push(lines.join('\n'))
      continue
    }
    for (const part of parts) {
      let offset = 0
      const chunks = part.ranges!.map(([from, to]) => numbered(lines.slice(offset, offset += to - from + 1), from))
      own.push(chunks.flat().join('\n'))
    }
  }
  return own
}

/** Reads, searches and listings, or null when any part of the command did real work. */
export function shellLooks(command: string, output: string | null): readonly ShellLook[] | null {
  // "git grep" is a search like any other.
  const statements = statementsOf(command)?.map(statement => ({ ...statement,
    stages: statement.stages.map(stage => stage[0] === 'git' && stage[1] === 'grep' ? stage.slice(1) : stage) }))
  if (!statements?.length) return null
  const looks = statements.map(statement => GLUE.has(program(statement.stages[0]!)) && statement.stages.length === 1 ? []
    : isLook(statement) ? lookParts(statement) : null)
  if (looks.some(parts => parts === null)) return null
  const parts = looks as Part[][]
  const flat = parts.flat()
  if (!flat.length || flat.some(part => !part.target)) return null
  const own = output === null ? flat.map(() => null) : splitOutput(statements, parts, output)
  return flat.map(({ ranges: _ranges, ...look }, index) => ({ ...look, output: own[index] ?? null }))
}

/** The command as a person would type it. The full text stays one click away. */
export function shortShellCommand(command: string): string {
  return command.trim()
    .replace(/^cd (?:-- )?(?:'[^']*'|"[^"]*"|\S+)(?:\s*\|\| exit \$\?)?\s*(?:\n|&&|;)\s*/, '')
    .replace(/;\s*echo (?:"?EXIT=?:? ?\$\??"?|EXIT=\$\?)\s*(?=;|$)/g, '')
    .replace(/ > \/(?:private\/)?tmp\/\S+ 2>&1/g, '')
    .replace(/ 2>&1/g, '')
    .replace(/ \| (?:tail|head) -?(?:n ?)?\d+(?=\s*(?:$|;|\)|\n|&&))/g, '')
    .replace(/^\(([^()]*)\)$/, '$1')
    .trim() || command.trim()
}

const QUIET_WORK = new Set([...GLUE, ...READERS, ...LISTERS, 'rg', 'grep', 'ag'])
const isGitRead = (stage: readonly string[]) => program(stage) === 'git' &&
  /^(?:status|log|diff|show|branch|rev-parse|ls-files|blame)$/.test(stage.slice(1).find(word => !word.startsWith('-')) ?? '')

/** Whether the exit status recorded for a command can hide a failure of the part that did the work. */
export function shellStatusIsMasked(command: string, output: string): boolean {
  const statements = statementsOf(command)
  if (!statements) return true
  if (statements.some(({ stages }) => stages[0]!.includes('pipefail'))) return false
  return statements.some(({ stages, next }, index) => {
    const work = stages[0]!
    if (QUIET_WORK.has(program(work)) || isGitRead(work)) return false
    if (stages.length > 1) return true
    if (next === null || next === '&&') return false
    // "cmd; echo EXIT=$?" prints the status the shell then discards.
    const after = statements[index + 1]
    return !(after && program(after.stages[0]!) === 'echo' && after.stages[0]!.some(word => /\$\?/.test(word)) && /(?:^|\n)\w*=?\s?0(?:\n|$)/.test(output))
  })
}

export type ShellVerdict = { tone: 'good' | 'bad' | null; text: string | null }

/** Test totals from the runners' own summary lines. */
function testCounts(output: string): { passed: number; failed: number; total: number } | null {
  let passed = 0, failed = 0, skipped = 0, seen = false
  const add = (count: string | undefined, kind: 'pass' | 'fail' | 'skip') => {
    if (count === undefined) return
    seen = true
    if (kind === 'pass') passed += Number(count)
    else if (kind === 'fail') failed += Number(count)
    else skipped += Number(count)
  }
  // Bun: " 12 pass". Node: "ℹ pass 12" or "# pass 12".
  for (const match of output.matchAll(/^[ \t]*(?:(\d+) (pass|fail|skip)|[ℹ#] (pass|fail|skipped) (\d+))[ \t]*$/gm)) {
    add(match[1] ?? match[4], (match[2] ?? match[3]) === 'skipped' ? 'skip' : (match[2] ?? match[3]) as 'pass')
  }
  // Pytest, Vitest, Jest and Cargo print one summary line.
  if (!seen) for (const match of output.matchAll(/^(?:=+ .*\bin [\d.]+s.*=+|[ \t]*Tests:?[ \t].*|test result: .*)$/gm)) {
    add(/(\d+) failed/.exec(match[0])?.[1], 'fail')
    add(/(\d+) passed/.exec(match[0])?.[1], 'pass')
    add(/(\d+) (?:skipped|ignored)/.exec(match[0])?.[1], 'skip')
  }
  return seen ? { passed, failed, total: passed + failed + skipped } : null
}

/** Only what the record proves: a hidden exit status without other evidence says nothing. */
export function shellVerdict(command: string, result: { isError: boolean; content: string }): ShellVerdict {
  const masked = shellStatusIsMasked(command, result.content)
  const counts = /^\s*git\b/.test(shortShellCommand(command)) ? null : testCounts(result.content)
  if (counts?.failed && (result.isError || masked)) return { tone: 'bad', text: counts.failed.toLocaleString('en-US') + ' of ' + counts.total.toLocaleString('en-US') + ' failed' }
  if (result.isError || masked && /^\(fail\) |exited with code [1-9]|\berror TS\d+:/m.test(result.content)) return { tone: 'bad', text: 'Failed' }
  if (counts?.passed) return { tone: 'good', text: counts.passed.toLocaleString('en-US') + ' passed' }
  return { tone: masked ? null : 'good', text: null }
}

export type ShellToken = { kind: 'program' | 'flag' | 'string' | 'operator' | 'path' | 'variable' | 'number' | null; text: string }

const TOKEN = /"(?:\\[\s\S]|[^"\\])*"?|'[^']*'?|\s+|\|\||&&|\d?>>?(?:&\d)?|[|;()<&]+|[^\s|;()<>&"']+/g
const tokensByCommand = new Map<string, readonly ShellToken[]>()

export function shellTokens(command: string): readonly ShellToken[] {
  const cached = tokensByCommand.get(command)
  if (cached) return cached
  let start = true
  const tokens = (command.match(TOKEN) ?? []).map((text): ShellToken => {
    if (/^\s+$/.test(text)) { if (text.includes('\n')) start = true; return { kind: null, text } }
    if (/^(?:\d?>|[|;()<&])/.test(text)) { start = /[|;(&]/.test(text) && !text.includes('>'); return { kind: 'operator', text } }
    if (/^["']/.test(text)) { start = false; return { kind: 'string', text } }
    if (/^(?:for|do|done|in|if|then|else|fi|while)$/.test(text)) { start = /^(?:do|then|else)$/.test(text); return { kind: 'operator', text } }
    if (start) {
      if (/^\w+=/.test(text)) return { kind: 'variable', text }
      start = false
      return { kind: 'program', text }
    }
    return { kind: /^-/.test(text) ? 'flag' : /^\$/.test(text) ? 'variable' : /\/|\.\w{1,5}$/.test(text) ? 'path' : /^\d+$/.test(text) ? 'number' : null, text }
  })
  if (tokensByCommand.size >= 500) tokensByCommand.delete(tokensByCommand.keys().next().value!)
  tokensByCommand.set(command, tokens)
  return tokens
}
