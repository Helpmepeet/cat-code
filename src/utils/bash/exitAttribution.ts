/**
 * Runtime proof for exit-code semantics.
 *
 * A command-specific exit rule (grep exit 1 = no matches) is only sound when
 * that command actually produced the final exit status. In
 * `cd /missing && grep x f`, cd fails, grep never runs, and the text alone
 * cannot tell that apart from `true && grep x f` reaching grep. So when the
 * final command has such a rule, a marker is inserted in front of it; the
 * marker writes a per-run token and the live option state to a side file, and
 * the engine trusts the rule only when that file proves the command started.
 *
 * The marker `: "$(...)" "$_"` is one builtin that always exits 0, prints
 * nothing, keeps `$_` (its last argument is the old `$_`), and writes from a
 * subshell so no variable, trap, or option of the user's shell changes. It
 * sits directly in front of the final command, or after the `&&` that guards
 * it. Expansions in the command can still run shell code after the marker,
 * before the final program starts, so substitutions are refused. It is still
 * one more command, so it is skipped where the command reads status the marker
 * would reset (`$?`, `PIPESTATUS`) or where tracing or traps observe it.
 *
 * Proving the command started is not enough if the name runs user code: a
 * `diff` function returning 1 is not diff reporting differences. So the
 * marker also records how the shell resolves the name at that moment (bash
 * `type -at`, zsh `whence -wa`, plus any alias or function definition), and
 * the rule applies only when that resolves to a builtin or a program on PATH,
 * directly or through a wrapper provably running the same program. That holds
 * whatever defined the name. Separately, any name the snapshot defines as user
 * code disables the marker up front, which keeps user code from running
 * unseen before it.
 *
 * Every refusal here means "no attribution": the caller falls back to
 * non-zero-is-error, which can only over-report failure, never hide one.
 */

import { randomBytes } from 'crypto'
import { closeSync, constants, fstatSync, openSync, readSync, unlinkSync } from 'fs'
import { join } from 'path'
import { getParserModule, type TsNode } from './bashParser.js'
import { quote } from './shellQuote.js'

/** What the shell proved about the command whose exit rule would apply. */
export type CommandAttribution = {
  semanticCommand: string
  semanticCommandStarted: boolean
  pipelineHasMultipleCommands: boolean
  pipefailEnabled: boolean
}

export type VerifiedTerminalSearch = {
  readonly name: 'rg' | 'grep'
  readonly start: number
  readonly piped: boolean
}

/** The compiler supplies the terminal stage, including its position in a
 * pipeline or conditional list. Record status only after that stage runs. */
export function planVerifiedSearchExit(
  command: string,
  terminal: VerifiedTerminalSearch,
  tmpDir: string,
) {
  const token = randomBytes(16).toString('hex')
  const evidenceFilePath = join(tmpDir, `cat-verified-search-${token}`)
  const prefix = command.slice(0, terminal.start)
  const search = command.slice(terminal.start)
  const evidence = quote([evidenceFilePath])
  const status = '__cat_search_status'
  const instrumentedCommand = `${prefix}( ${search}; ${status}=$?; ` +
    `if [ "$${status}" -eq 1 ]; then (umask 077; set -C; builtin printf '%s' ${token} >${evidence}) 2>/dev/null; fi; ` +
    `exit "$${status}" )`
  return { instrumentedCommand, evidenceFilePath, token, terminal }
}

export function readVerifiedSearchExit(
  plan: ReturnType<typeof planVerifiedSearchExit>,
  status: number,
): CommandAttribution | undefined {
  try {
    if (status !== 1) return
    const fd = openSync(plan.evidenceFilePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size !== plan.token.length) return
      const bytes = Buffer.alloc(plan.token.length)
      if (readSync(fd, bytes) !== bytes.length || bytes.toString('ascii') !== plan.token) return
      return {
        semanticCommand: plan.terminal.name,
        semanticCommandStarted: true,
        pipelineHasMultipleCommands: plan.terminal.piped,
        pipefailEnabled: false,
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    // Without the receipt, preserve the shell's original failure.
  } finally {
    try { unlinkSync(plan.evidenceFilePath) } catch { /* The stage may never have run. */ }
  }
}

/** What the snapshot lets the marker rely on; null means never instrument. */
export type ExitMarkerShellState = {
  /**
   * Names that run user-defined code: snapshot functions and aliases, minus
   * aliases to the same command with literal arguments and functions whose
   * whole body is `command <same name> <literal args> "$@"`.
   */
  userDefinedCommands: ReadonlySet<string>
}

export type ExitAttributionPlan = {
  instrumentedCommand: string
  evidenceFilePath: string
  token: string
  semanticCommand: string
  pipelineHasMultipleCommands: boolean
  /** The command expands parameters, which `set -u` can turn into an error. */
  candidateExpandsParameters: boolean
}

type Located = {
  statement: TsNode
  /** The pipeline or command whose status is the statement's status. */
  operand: TsNode
  /**
   * direct: operand is the whole statement. and/or: operand is the right side
   * of `&&`/`||`, so the left side runs first and may never reach it.
   */
  relation: 'direct' | 'and' | 'or'
}

type Candidate = {
  name: string
  stages: number
  /** The last pipeline stage: the command whose status is the final one. */
  stage: TsNode
}

// Builtins that can change what the shell traces or traps, or run text the
// parser never saw. Their presence anywhere makes the marker's invisibility
// unprovable.
const OPAQUE_BUILTINS = new Set([
  'trap',
  'source',
  '.',
  'eval',
  'exec',
  'emulate',
  'builtin',
  'alias',
  'enable',
])

// Names the marker itself relies on. A user function with one of these names
// would run in place of the marker's builtin.
const MARKER_BUILTINS = new Set([':', 'set', 'command', 'builtin'])

const SAFE_SET_OPTIONS = new Set(['errexit', 'nounset', 'pipefail'])

/**
 * The marker contains no `'` or `!`, keeping its punctuation independent of
 * the user's command text when quoteShellCommand wraps both for eval.
 *
 * Evidence layout, one section per line group, each opened by `<token> <name>`:
 * the header `<token> <$->`, `set -o`, then `identity` (every resolution of
 * the name, in lookup order), `alias` and `function` (their definitions, if
 * any), and `end`. The random token keeps a definition's text from forging a
 * section boundary.
 */
export function buildExitMarker(
  evidenceFilePath: string,
  token: string,
  semanticCommand: string,
): string {
  const path = quote([evidenceFilePath])
  const name = quote([semanticCommand])
  const section = (label: string) => `command printf "%s ${label}\\n" ${token} >>${path}`
  // `(pattern)` form: inside $(...), bash 3.2 (macOS /bin/bash) ends the
  // substitution at a case pattern's unbalanced `)`. Each lookup ends in
  // `|| :` because a name with no alias or function makes it exit 1, and
  // POSIX-mode bash carries `set -e` into the substitution.
  const byShell = (bash: string, zsh: string) =>
    `case \${ZSH_VERSION-} in ("") ${bash} ;; (*) ${zsh} ;; esac >>${path} || :`
  return [
    `: "$( { command printf "%s %s\\n" ${token} "$-" >|${path}`,
    `set -o >>${path}`,
    section('identity'),
    byShell(`builtin type -at ${name}`, `builtin whence -wa ${name}`),
    section('alias'),
    `builtin alias ${name} >>${path} || :`,
    section('function'),
    byShell(`builtin declare -f ${name}`, `builtin functions ${name}`),
    `${section('end')}; } 2>/dev/null )" "$_"`,
  ].join('; ')
}

/**
 * Plan the marker for `command`, or null when the final command has no
 * special exit rule or its attribution cannot be proven safely.
 */
export function planExitAttribution(
  command: string,
  semanticCommands: ReadonlySet<string>,
  evidenceFilePath: string,
  shellState: ExitMarkerShellState,
): ExitAttributionPlan | null {
  const root = parse(command)
  if (!root || !isInstrumentableProgram(root, semanticCommands, shellState)) {
    return null
  }
  const located = locateFinalOperand(root)
  if (!located) return null
  const candidate = candidateOf(located.operand)
  if (
    !candidate ||
    !semanticCommands.has(candidate.name) ||
    shellState.userDefinedCommands.has(candidate.name.split(' ')[0]!)
  ) {
    return null
  }
  const redirects = [located.statement, located.operand, candidate.stage].flatMap(
    fileRedirectsOf,
  )
  if (canFailBeforeRunning(candidate.stage, redirects)) return null
  // Only `&&` and a direct statement leave nothing between the marker and the
  // command. After `||` the left side runs after the marker and can end the
  // shell (`exit 1 || grep x f`), so evidence would claim a start that never
  // happened.
  if (located.relation === 'or') return null
  if (readsStatusTheMarkerResets(located)) return null

  const token = randomBytes(16).toString('hex')
  const executable = candidate.name.split(' ')[0]!
  const marker = buildExitMarker(evidenceFilePath, token, executable)
  if (/['!]/.test(marker)) return null
  const followsAnd = located.relation === 'and'
  const insertAt = followsAnd
    ? located.operand.startIndex
    : located.statement.startIndex
  const insertion = followsAnd ? `${marker} && ` : `${marker}; `
  const bytes = Buffer.from(command, 'utf8')
  const instrumentedCommand =
    bytes.subarray(0, insertAt).toString('utf8') +
    insertion +
    bytes.subarray(insertAt).toString('utf8')

  if (!verifyInstrumentation(instrumentedCommand, located, marker)) return null

  return {
    instrumentedCommand,
    evidenceFilePath,
    token,
    semanticCommand: candidate.name,
    pipelineHasMultipleCommands: candidate.stages > 1,
    candidateExpandsParameters: [candidate.stage, ...redirects].some(expandsParameters),
  }
}

/**
 * Turn the side file into an attribution. A missing file means the marker
 * never ran. A wrong token, xtrace/verbose active when it ran, a missing
 * section, or a name that does not resolve to the real program means the
 * evidence is not trusted at all.
 */
export function readExitEvidence(
  contents: string | undefined,
  plan: Pick<
    ExitAttributionPlan,
    | 'token'
    | 'semanticCommand'
    | 'pipelineHasMultipleCommands'
    | 'candidateExpandsParameters'
  >,
): CommandAttribution | null {
  const base = {
    semanticCommand: plan.semanticCommand,
    pipelineHasMultipleCommands: plan.pipelineHasMultipleCommands,
  }
  if (contents === undefined) {
    return { ...base, semanticCommandStarted: false, pipefailEnabled: true }
  }
  const [header = '', ...lines] = contents.split('\n')
  const [token, flags = ''] = header.split(' ')
  if (token !== plan.token || /[xv]/.test(flags)) return null
  // Under `set -u` an unset parameter makes the shell fail the command before
  // it runs, with exit 1 in zsh: the same code as a no-match.
  if (flags.includes('u') && plan.candidateExpandsParameters) return null
  const sections = splitEvidenceSections(lines, plan.token)
  if (!sections) return null
  const executable = plan.semanticCommand.split(' ')[0]!
  if (!resolvesToProgram(executable, sections, executable === plan.semanticCommand)) return null
  return {
    ...base,
    semanticCommandStarted: true,
    // Unknown counts as enabled: only an explicit `off` line clears it.
    pipefailEnabled: !/^pipefail\s+off\s*$/m.test(sections.options),
  }
}

type EvidenceSections = {
  options: string
  identity: string[]
  alias: string
  function: string
}

function splitEvidenceSections(
  lines: string[],
  token: string,
): EvidenceSections | null {
  const at = (label: string) => lines.indexOf(`${token} ${label}`)
  const identity = at('identity')
  const alias = at('alias')
  const fn = at('function')
  const end = at('end')
  if (!(identity >= 0 && identity < alias && alias < fn && fn < end)) return null
  return {
    options: lines.slice(0, identity).join('\n'),
    identity: lines.slice(identity + 1, alias).filter(Boolean),
    alias: lines.slice(alias + 1, fn).join('\n'),
    function: lines.slice(fn + 1, end).join('\n'),
  }
}

/**
 * Walk the shell's own lookup order for the name: an alias, then a function,
 * then the builtin or file that finally runs. An alias or function passes only
 * when its recorded definition provably runs the same program; the walk must
 * end at a builtin or a file. bash prints one kind per line (`alias`,
 * `function`, `builtin`, `file`, `keyword`); zsh prints `name: kind` with
 * `command`/`hashed` for files and `reserved` for keywords.
 */
function resolvesToProgram(name: string, sections: EvidenceSections, allowWrappers: boolean): boolean {
  const kinds = sections.identity.map(line => {
    const kind = line.startsWith(`${name}: `) ? line.slice(name.length + 2) : line
    return kind === 'command' || kind === 'hashed' ? 'file' : kind.trim()
  })
  for (const kind of kinds) {
    if (kind === 'builtin' || kind === 'file') return true
    if (!allowWrappers) return false
    if (kind === 'alias') {
      const value = aliasValue(name, sections.alias)
      if (value === null || !isTransparentAlias(name, value)) return false
      continue
    }
    if (kind === 'function') {
      if (!isTransparentFunction(name, sections.function)) return false
      continue
    }
    return false
  }
  return false
}

/** bash prints `alias name='value'`, zsh prints `name='value'`. */
function aliasValue(name: string, printed: string): string | null {
  const line = printed.trim().replace(/^alias /, '')
  const prefixes = [`${name}=`, `'${name}'=`, `${quote([name])}=`]
  const prefix = prefixes.find(p => line.startsWith(p))
  if (prefix === undefined) return null
  const raw = line.slice(prefix.length)
  return raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")
    ? raw.slice(1, -1).replace(/'\\''/g, "'")
    : raw
}

/**
 * The snapshot runs before every command. Null when it could observe the
 * marker (tracing on, DEBUG/ZERR trap functions, a marker builtin redefined);
 * otherwise the names it gives user-defined meaning. Bash traps are not
 * captured by the snapshot, so they can only come from the command or the
 * session script, both checked separately.
 */
export function analyzeSnapshotForExitMarker(
  snapshotText: string | undefined,
): ExitMarkerShellState | null {
  if (snapshotText === undefined) return null
  if (
    /^setopt\s+(xtrace|verbose)\s*$/m.test(snapshotText) ||
    /^set -o (xtrace|verbose|functrace)\s*$/m.test(snapshotText) ||
    /^\s*trap\b/m.test(snapshotText)
  ) {
    return null
  }
  const functions = snapshotFunctions(snapshotText)
  const aliases = snapshotAliases(snapshotText)
  const names = [...functions.keys(), ...aliases.keys()]
  if (names.some(n => n.startsWith('TRAP') || MARKER_BUILTINS.has(n))) {
    return null
  }
  const userDefinedCommands = new Set<string>()
  for (const [name, definition] of functions) {
    if (!isTransparentFunction(name, definition)) userDefinedCommands.add(name)
  }
  for (const [name, value] of aliases) {
    if (!isTransparentAlias(name, value)) userDefinedCommands.add(name)
  }
  return { userDefinedCommands }
}

/**
 * The session environment script (CLAUDE_ENV_FILE and hook-written files) is
 * sourced before every command and is not in the snapshot. It is arbitrary
 * shell text, so instead of looking for dangerous words it must prove it only
 * sets variables: every statement is an assignment or an `export` of names or
 * assignments, with no command or process substitution anywhere.
 */
export function sessionEnvAllowsExitMarker(sessionEnvScript: string | null): boolean {
  if (!sessionEnvScript) return true
  const root = parse(sessionEnvScript)
  if (!root || root.type !== 'program') return false
  for (const node of walk(root)) {
    if (node.type === 'command_substitution' || node.type === 'process_substitution') {
      return false
    }
  }
  return root.children.every(isVariableSetup)
}

function isVariableSetup(node: TsNode): boolean {
  if (node.type === 'comment' || node.type === ';' || node.type === 'variable_assignment') {
    return true
  }
  if (node.type !== 'declaration_command') return false
  const [keyword, ...rest] = node.children
  return (
    keyword?.type === 'export' &&
    rest.every(c => c.type === 'variable_assignment' || c.type === 'variable_name')
  )
}

/**
 * The marker is a completed command, so reading `$?` (or zsh `$status`) right
 * after it sees 0, and `PIPESTATUS`/`pipestatus` describe the marker instead
 * of the user's previous pipeline. After `&&` the previous command already
 * succeeded, so `$?` is 0 either way; the pipeline arrays still differ.
 */
function readsStatusTheMarkerResets(located: Located): boolean {
  const text =
    located.relation === 'and' ? located.operand.text : located.statement.text
  if (/\b(PIPESTATUS|pipestatus)\b/.test(text)) return true
  return (
    located.relation === 'direct' && /\$\{?(\?|status\b)/.test(text)
  )
}

/**
 * Function name → definition text. zsh snapshots hold `typeset -f` output
 * (`name () {` ... `}` at column 0); bash snapshots hold one base64-encoded
 * `declare -f` definition per eval line. The generator's own rg/find/grep
 * shims are written as indented `function name {` text, so they never match:
 * they dispatch to the embedded tool with the same exit codes.
 */
function snapshotFunctions(snapshotText: string): Map<string, string> {
  const functions = new Map<string, string>()
  const collect = (text: string) => {
    for (const match of text.matchAll(/^(\S+) \(\) ?\n?\{[\s\S]*?^\}$/gm)) {
      functions.set(unquoteName(match[1]!), match[0])
    }
  }
  collect(snapshotText)
  for (const match of snapshotText.matchAll(
    /^eval "\$\(echo '([A-Za-z0-9+/=\s]+)' \| base64 -d\)"/gm,
  )) {
    collect(Buffer.from(match[1]!.replace(/\s/g, ''), 'base64').toString('utf8'))
  }
  return functions
}

/** Alias name → expansion, from the snapshot's `alias -- name=value` lines. */
function snapshotAliases(snapshotText: string): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const match of snapshotText.matchAll(/^alias -- ([^=\s]+)=(.*)$/gm)) {
    const raw = match[2]!
    const value =
      raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")
        ? raw.slice(1, -1).replace(/'\\''/g, "'")
        : raw
    aliases.set(unquoteName(match[1]!), value)
  }
  return aliases
}

/** zsh prints names with special characters quoted: `'[' () {`, `'['=false`. */
function unquoteName(name: string): string {
  return name.length >= 2 && name.startsWith("'") && name.endsWith("'")
    ? name.slice(1, -1).replace(/'\\''/g, "'")
    : name
}

// Argument shapes with no expansion or substitution: the word the shell runs
// is the word written.
const LITERAL_ARG_TYPES = new Set([
  'word',
  'concatenation',
  'raw_string',
  'string',
  'string_content',
  '"',
])

function isLiteralArg(node: TsNode): boolean {
  for (const inner of walk(node)) {
    if (!LITERAL_ARG_TYPES.has(inner.type)) return false
  }
  return true
}

/**
 * `alias grep='grep --color=auto'`: the same program with literal flags. A
 * value ending in a blank also alias-expands the next word, so any argument
 * could become more commands (`grep arg` with `arg='x f; false'`).
 */
function isTransparentAlias(name: string, value: string): boolean {
  if (/\s$/.test(value)) return false
  const root = parse(value)
  const [only] = root?.children ?? []
  if (root?.children.length !== 1 || only?.type !== 'command') return false
  const [nameNode, ...args] = only.children
  return (
    nameNode?.type === 'command_name' &&
    literalWord(nameNode) === name &&
    args.every(isLiteralArg)
  )
}

/** `diff () { command diff --color "$@" }`: the real program, same args. */
function isTransparentFunction(name: string, definition: string): boolean {
  const root = parse(definition)
  const fn = root?.children.length === 1 ? root.children[0] : undefined
  if (fn?.type !== 'function_definition') return false
  const body = fn.children.find(c => c.type === 'compound_statement')
  const inner = body?.children.filter(c => c.type !== '{' && c.type !== '}')
  const call = inner?.length === 1 ? inner[0] : undefined
  if (call?.type !== 'command') return false
  const [nameNode, target, ...rest] = call.children
  const forwarded = rest[rest.length - 1]
  return (
    nameNode?.type === 'command_name' &&
    literalWord(nameNode) === 'command' &&
    target?.type === 'word' &&
    target.text === name &&
    forwarded?.text === '"$@"' &&
    rest.slice(0, -1).every(isLiteralArg)
  )
}

function parse(command: string): TsNode | null {
  try {
    return getParserModule()?.parse(command) ?? null
  } catch {
    return null
  }
}

function* walk(node: TsNode): Generator<TsNode> {
  yield node
  for (const child of node.children) yield* walk(child)
}

function isInstrumentableProgram(
  root: TsNode,
  semanticCommands: ReadonlySet<string>,
  shellState: ExitMarkerShellState,
): boolean {
  if (root.type !== 'program') return false
  for (const node of walk(root)) {
    if (node.type === 'ERROR' || node.type === 'heredoc_redirect') return false
    // The marker's file is visible to substitutions evaluated after it (and
    // may even be in $TMPDIR). A substitution can find that file, then fail
    // before the final program runs or change its arguments based on it.
    if (node.type === 'command_substitution' || node.type === 'process_substitution') {
      return false
    }
    if (node.type === 'function_definition') {
      const name = node.children.find(c => c.type === 'word')?.text ?? ''
      if (
        name.startsWith('TRAP') ||
        MARKER_BUILTINS.has(name) ||
        (semanticCommands.has(name) || name === 'git' && semanticCommands.has('git diff'))
      ) {
        return false
      }
    }
    if (node.type === 'command' && !isSafeCommand(node, shellState)) {
      return false
    }
    // `[ ... ]` parses as test_command, not command, but runs whatever the
    // shell defines as `[`.
    if (
      node.type === 'test_command' &&
      node.children[0]?.type === '[' &&
      shellState.userDefinedCommands.has('[')
    ) {
      return false
    }
  }
  return true
}

function isSafeCommand(node: TsNode, shellState: ExitMarkerShellState): boolean {
  const nameNode = node.children.find(c => c.type === 'command_name')
  if (!nameNode) return true
  const name = literalWord(nameNode)
  if (name === null) return false
  if (OPAQUE_BUILTINS.has(name)) return false
  if (shellState.userDefinedCommands.has(name)) return false
  const args = node.children.filter(
    c => c !== nameNode && c.type !== 'variable_assignment',
  )
  if (name === 'set') return args.every(isSafeSetArg)
  if (name === 'setopt' || name === 'unsetopt') {
    return args.every(
      a =>
        a.type === 'word' &&
        SAFE_SET_OPTIONS.has(a.text.toLowerCase().replace(/_/g, '')),
    )
  }
  if (name === 'shopt') {
    return args.every(a => a.type === 'word' && a.text !== '-o')
  }
  return true
}

function isSafeSetArg(arg: TsNode): boolean {
  if (arg.type !== 'word') return false
  return /^[-+][eu]*o?$/.test(arg.text) || SAFE_SET_OPTIONS.has(arg.text)
}

function literalWord(nameNode: TsNode): string | null {
  const [only] = nameNode.children
  if (nameNode.children.length !== 1 || only?.type !== 'word') return null
  return only.text
}

function locateFinalOperand(root: TsNode): Located | null {
  const statements = root.children
  let index = statements.length - 1
  while (
    index >= 0 &&
    (statements[index]!.type === 'comment' || statements[index]!.type === ';')
  ) {
    index--
  }
  const statement = statements[index]
  if (!statement) return null

  const body = withoutFileRedirects(statement)
  if (!body) return null
  if (body.type !== 'list') {
    return { statement, operand: body, relation: 'direct' }
  }
  const [, operator, right] = body.children
  if (body.children.length !== 3 || !operator || !right) return null
  if (operator.type === '&&') return { statement, operand: right, relation: 'and' }
  if (operator.type === '||') return { statement, operand: right, relation: 'or' }
  return null
}

/**
 * The parser attaches trailing redirects to the whole list
 * (`a && b 2>/dev/null` parses as redirected_statement(list, redirect)),
 * while the shell applies them to the final command only. Either way the
 * marker goes before the final operand, so file redirects are transparent.
 */
function withoutFileRedirects(node: TsNode): TsNode | null {
  if (node.type !== 'redirected_statement') return node
  const [body, ...redirects] = node.children
  if (!body || !redirects.every(r => r.type === 'file_redirect')) return null
  return body
}

function candidateOf(operand: TsNode): Candidate | null {
  const body = withoutFileRedirects(operand)
  if (!body) return null
  if (body.type === 'pipeline') {
    const stages = body.children.filter(c => c.type !== '|' && c.type !== '|&')
    const last = stages[stages.length - 1]
    const name = last ? simpleCommandName(last) : null
    return name && last ? { name, stages: stages.length, stage: last } : null
  }
  const name = simpleCommandName(body)
  return name ? { name, stages: 1, stage: operand } : null
}

function fileRedirectsOf(node: TsNode): TsNode[] {
  return node.type === 'redirected_statement'
    ? node.children.filter(c => c.type === 'file_redirect')
    : []
}

/** Skips substitution bodies: a failure there stays in the subshell. */
function* walkOutsideSubstitutions(node: TsNode): Generator<TsNode> {
  yield node
  if (
    node.type === 'command_substitution' ||
    node.type === 'process_substitution' ||
    node.type === 'variable_assignment'
  ) {
    return
  }
  for (const child of node.children) yield* walkOutsideSubstitutions(child)
}

/**
 * The marker proves the shell reached the command, not that the command ran:
 * the shell can still fail it first, with exit 1, the same code a no-match
 * uses. That happens when a redirect cannot open its file, when zsh finds no
 * match for a glob or no such user for `~name`, when `${x?}` finds x unset,
 * and on arithmetic errors. Only redirects to /dev/null and duplications of
 * the standard descriptors are known not to fail.
 */
function canFailBeforeRunning(stage: TsNode, redirects: TsNode[]): boolean {
  if (!redirects.every(isHarmlessRedirect)) return true
  const body = withoutFileRedirects(stage)
  if (!body) return true
  for (const node of walkOutsideSubstitutions(body)) {
    if (node.type === 'command_name') continue
    if (node.type === 'arithmetic_expansion') return true
    if (node.type === 'expansion' && node.children.some(c => c.type === '?' || c.type === ':?')) {
      return true
    }
    if (node.type === 'word' && (/[*?[\]]/.test(node.text) || /^~[^/]/.test(node.text))) {
      return true
    }
  }
  return false
}

function isHarmlessRedirect(redirect: TsNode): boolean {
  const target = redirect.children[redirect.children.length - 1]
  const operator = redirect.children.find(c =>
    ['>', '>>', '&>', '&>>', '>|', '<', '>&', '<&'].includes(c.type),
  )
  if (!operator || !target || target === operator) return false
  if (operator.type === '>&' || operator.type === '<&') {
    return /^[012]$/.test(target.text)
  }
  return target.type === 'word' && target.text === '/dev/null'
}

function expandsParameters(node: TsNode): boolean {
  for (const inner of walkOutsideSubstitutions(node)) {
    if (inner.type === 'simple_expansion' || inner.type === 'expansion') return true
  }
  return false
}

function simpleCommandName(node: TsNode): string | null {
  const body = withoutFileRedirects(node)
  if (!body) return null
  if (body.type === 'test_command') {
    return body.children[0]?.type === '[' ? '[' : null
  }
  if (body.type !== 'command') return null
  const nameNode = body.children.find(c => c.type === 'command_name')
  if (!nameNode) return null
  const name = literalWord(nameNode)
  if (name !== 'git') return name
  const args = body.children.slice(body.children.indexOf(nameNode) + 1)
  const subcommand = args[0]
  if (subcommand?.type !== 'word') return name
  if (subcommand.text === 'grep') return 'git grep'
  if (subcommand.text === 'diff') {
    const separator = args.findIndex(arg => arg.type === 'word' && arg.text === '--')
    const options = args.slice(1, separator === -1 ? args.length : separator)
    if (options.some(arg => arg.type === 'word' && ['--exit-code', '--quiet', '--no-index'].includes(arg.text))) {
      return 'git diff'
    }
  }
  return name
}

/**
 * Re-parse and require the original statement unchanged with the marker
 * exactly where it was meant to go. Guards against any offset the parser got
 * wrong turning the insertion into different shell syntax.
 */
function verifyInstrumentation(
  instrumented: string,
  original: Located,
  marker: string,
): boolean {
  const root = parse(instrumented)
  if (!root || root.type !== 'program') return false
  const located = locateFinalOperand(root)
  if (!located || located.operand.text !== original.operand.text) return false

  if (original.relation === 'and') {
    if (located.relation !== 'and') return false
    const list = withoutFileRedirects(located.statement)
    const left = list?.children[0]
    const leftRight =
      left?.type === 'list' ? left.children[2] : undefined
    return (
      leftRight?.type === 'command' &&
      leftRight.text === marker &&
      left?.children[1]?.type === '&&'
    )
  }

  if (located.statement.text !== original.statement.text) return false
  const statements = root.children.filter(
    c => c.type !== ';' && c.type !== 'comment',
  )
  const before = statements[statements.indexOf(located.statement) - 1]
  return before?.type === 'command' && before.text === marker
}
