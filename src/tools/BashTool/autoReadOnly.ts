import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ToolPermissionContext, ToolUseContext } from '../../Tool.js'
import type { VerifiedTerminalSearch } from '../../utils/bash/exitAttribution.js'
import { bundledRipgrepPath, verifiedBundledRipgrepPath } from '../../utils/bundledRipgrep.js'
import { getCwd } from '../../utils/cwd.js'
import { getSessionEnvVars } from '../../utils/sessionEnvVars.js'
import { CHARACTER_LOCALE_KEYS, canVerifyDesktopShellLocale, characterLocale, desktopShellLocaleOverrides } from '../../utils/shell/characterLocale.js'
import { getPathsForPermissionCheck } from '../../utils/fsOperations.js'
import { findGitRoot } from '../../utils/git.js'
import type { ContextualAutoAttempt } from '../../utils/permissions/contextualAuthorization.js'
import { checkReadPermissionForTool, pathInAllowedWorkingPath } from '../../utils/permissions/filesystem.js'
import type { PermissionDecision, PermissionDecisionReason, PermissionResult } from '../../utils/permissions/PermissionResult.js'
import { VERIFIED_SHELL_READ_ENV, type VerifiedShellRead } from '../../utils/Shell.js'
import { GIT_READ_ONLY_COMMANDS } from '../../utils/shell/readOnlyCommandValidation.js'
import { whichSync } from '../../utils/which.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import type { BashToolInput } from './BashTool.js'
import { touchesCredentialPath } from './pathValidation.js'
import { checkReadOnlyConstraints } from './readOnlyValidation.js'
import { sedCommandIsAllowedByAllowlist } from './sedValidation.js'

type Word = { raw: string; value: string; quoted: boolean }
type Segment = { raw: string; words: Word[]; separator?: string }

// This is a closed grammar for the extra Auto permission, not a general shell
// tokenizer. In particular, a word cannot mix quoting with unquoted syntax.
// The sole exception is a long option with a wholly quoted value.
const TOKEN = /[ \t]+|\|\||&&|[;|\n]|(?:--[a-z-]+=)?(?:'[^']*'|"[^"$`\\!]*")|[A-Za-z0-9_./,:+=%@{}-]+/gy
const SEPARATOR = /^(?:\|\|?|&&|;|\n)$/

function splitLiteralCommands(command: string): Segment[] | undefined {
  if (command.length > 10_000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(command)) return
  const segments: Segment[] = []
  const tokens = new RegExp(TOKEN)
  let words: Word[] = []
  let start = 0
  let index = 0
  let needsWord = false
  let continuation = false

  while (index < command.length) {
    const token = tokens.exec(command)?.[0]
    if (!token) return
    if (SEPARATOR.test(token)) {
      if (words.length) {
        segments.push({ raw: command.slice(start, index).trim(), words, separator: token })
        if (segments.length >= 50) return
        words = []
        continuation = token === '|' || token === '||' || token === '&&'
      } else if (token !== '\n') {
        return
      }
      start = tokens.lastIndex
      needsWord = false
    } else if (/^[ \t]/.test(token)) {
      needsWord = false
    } else {
      if (needsWord) return
      const quote = token.search(/['"]/)
      words.push({
        raw: token,
        value: quote < 0 ? token : token.slice(0, quote) + token.slice(quote + 1, -1),
        quoted: quote >= 0,
      })
      needsWord = true
      continuation = false
    }
    index = tokens.lastIndex
  }
  if (continuation) return
  if (words.length) segments.push({ raw: command.slice(start).trim(), words })
  return segments.length ? segments : undefined
}

// A disabled brace expansion can leave the original word in argv. Check it
// alongside every expanded path. A variant can never become an option.
const BRACE_LIST = /^([A-Za-z0-9_./+-]*)\{([A-Za-z0-9_./+-]+(?:,[A-Za-z0-9_./+-]+)+)\}([A-Za-z0-9_./+-]*)$/
const PATH_WORD = /^[A-Za-z0-9_.$ /+@,{}-]+$/

function literalPaths(word: Word): string[] | undefined {
  if (!word.quoted && /[{}]/.test(word.value)) {
    const match = BRACE_LIST.exec(word.value)
    if (!match) return
    const [, prefix, choices, suffix] = match
    return [word.value, ...choices!.split(',').map(choice => prefix + choice + suffix)]
  }
  return [word.value]
}

type ReadOperands = { paths: Word[]; rgSelection?: string[]; git?: string; newForm?: boolean }

function splitFlags(words: Word[], flags: RegExp) {
  let index = 0
  while (index < words.length) {
    const word = words[index]!.value
    if (!flags.test(word)) break
    index++
  }
  const terminated = words[index]?.value === '--'
  return words.slice(terminated ? index + 1 : index)
}

const SIMPLE_READ_FLAGS: ReadonlyMap<string, RegExp> = new Map([
  ['cat', /^-[benstuv]+$/],
  ['head', /^-\d+$/],
  ['tail', /^-\d+$/],
  ['wc', /^-[clmw]+$/],
  ['ls', /^-[aAdFhlpst1]+$/],
  ['nl', /^-(?:ba|bt)$/],
])

const RIPGREP_FLAGS = /^(?:-[inFwlHSoqv]+|-[ABCm]\d+|--(?:fixed-strings|ignore-case|line-number|no-heading))$/
const RG_SELECTION_FLAGS = /^(?:-\.|-u{1,3}|--(?:hidden|no-hidden|unrestricted|(?:no-)?ignore(?:-parent|-vcs|-global|-dot|-exclude|-files)?))$/
const RG_GLOB = /^[!A-Za-z0-9_./*?{}\[\],+-]+$/
const GREP_FLAGS = /^(?:-[inEFGwlHoqv]+|-[ABCm]\d+|--(?:fixed-strings|ignore-case|line-number))$/

function searchOperands(name: 'rg' | 'grep', words: Word[], fromPipe: boolean): ReadOperands | undefined {
  const flags = name === 'rg' ? RIPGREP_FLAGS : GREP_FLAGS
  const operands: Word[] = []
  const selection: string[] = []
  let options = true
  let files = false
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!
    if (options && word.value === '--') {
      options = false
      continue
    }
    if (options && flags.test(word.value)) continue
    if (name === 'rg' && options && word.value === '--files') {
      files = true
      continue
    }
    if (name === 'rg' && options && RG_SELECTION_FLAGS.test(word.value)) {
      selection.push(word.value)
      continue
    }
    if (name === 'rg' && options && (word.value === '-g' || word.value === '--glob')) {
      const glob = words[++index]
      if (!glob?.quoted || !RG_GLOB.test(glob.value)) return
      selection.push(word.value, glob.value)
      continue
    }
    if (name === 'rg' && options && word.quoted && word.value.startsWith('--glob=')) {
      if (!RG_GLOB.test(word.value.slice('--glob='.length))) return
      selection.push(word.value)
      continue
    }
    operands.push(word)
    // System grep's option order differs across platforms. Restrict flags to
    // the prefix. ripgrep defines the same option semantics after operands.
    if (name === 'grep') options = false
  }
  if (!files) {
    const pattern = operands.shift()
    if (!pattern || pattern.value.startsWith('-') || (!pattern.quoted && /[{}]/.test(pattern.value))) return
  }
  if (files && !operands.length) operands.push({ raw: '.', value: '.', quoted: false })
  // An operand-free content search must read from a pipeline.
  if (name === 'rg' && !operands.length && !fromPipe) return
  return { paths: operands, rgSelection: name === 'rg' ? selection : undefined, newForm: name === 'rg' }
}

const GIT_READS = new Set(['status', 'log', 'show', 'grep', 'diff', 'ls-files'])
const GIT_DISALLOWED_FLAGS = new Set([
  '--recurse-submodules', '--ignore-submodules', '--submodule', '--untracked', '--no-index',
  '--exclude-from', '--exclude-per-directory', '-X', '-O', '--show-signature',
])

function gitOperands(words: Word[], source: string): ReadOperands | undefined {
  const git = words[0]?.value
  if (!git || words[0]?.quoted || !GIT_READS.has(git) ||
    checkReadOnlyConstraints({ command: source }, false).behavior !== 'allow') return
  const { safeFlags } = GIT_READ_ONLY_COMMANDS[`git ${git}`]!
  const paths: Word[] = []
  let patternSeen = git !== 'grep'
  for (let index = 1; index < words.length; index++) {
    const word = words[index]!
    if (word.value === '--') {
      paths.push(...words.slice(index + 1))
      break
    }
    if (!word.value.startsWith('-')) {
      if (!patternSeen) {
        patternSeen = true
        continue
      }
      // An object expression with a path still names a protected operand.
      const objectPath = /^(?:[A-Za-z0-9_./~^+-]+):(.+)$/.exec(word.value)?.[1]
      paths.push(objectPath === undefined ? word : { ...word, value: objectPath })
      continue
    }
    const equals = word.value.indexOf('=')
    const flag = equals < 0 ? word.value : word.value.slice(0, equals)
    if (GIT_DISALLOWED_FLAGS.has(flag)) return
    const kind = safeFlags[flag]
    if (kind === 'none') continue
    if (!kind) {
      // The ordinary validator already checked this bundle or numeric shorthand.
      if (equals >= 0) return
      continue
    }
    // Long options with optional values have different arity with and without
    // '='. Admit inline values and the short options we can account for.
    if (equals < 0 && !['-A', '-B', '-C', '-e', '-G', '-n', '-S'].includes(flag)) return
    const value = equals < 0 ? words[++index]?.value : word.value.slice(equals + 1)
    if (value === undefined || value.startsWith('-')) return
    if ((flag === '--format' || flag === '--pretty') && /%G/.test(value)) return
    if (git === 'grep' && flag === '-e') patternSeen = true
  }
  return { paths, git }
}

function readOperands(name: string, words: Word[], source: string, fromPipe: boolean): ReadOperands | undefined {
  const simpleFlags = SIMPLE_READ_FLAGS.get(name)
  if (simpleFlags) {
    const paths = splitFlags(words, simpleFlags)
    return { paths: name === 'ls' && !paths.length ? [{ raw: '.', value: '.', quoted: false }] : paths }
  }
  const values = words.map(word => word.value)
  switch (name) {
    case 'printf': {
      const [format] = words
      if (words.length === 1 && format &&
        (format.quoted || !/[{}]/.test(format.value)) &&
        !format.value.startsWith('-') && /^(?:[^%\\]|\\n)*$/.test(format.value)) return { paths: [], newForm: true }
      return
    }
    case 'echo':
      if (checkReadOnlyConstraints({ command: source }, false).behavior === 'allow') return { paths: [] }
      return
    case 'cut':
      if (/^-[cfb]\d+(?:[,-]\d+)*$/.test(values[0] ?? '')) return { paths: words.slice(1) }
      return
    case 'sed':
      if (values[0] === '-n' && /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?p)(?:;(?:\d+|\$)(?:,(?:\d+|\$))?p)*$/.test(values[1] ?? '') &&
        sedCommandIsAllowedByAllowlist(source)) return { paths: words.slice(2) }
      return
    case 'rg':
    case 'grep':
      return searchOperands(name, words, fromPipe)
    case 'git':
      if (values.length === 1 && (values[0] === '--version' || values[0] === 'version')) return { paths: [], newForm: true }
      return gitOperands(words, source)
    case 'bun':
      if (values.length === 1 && values[0] === '--version') return { paths: [], newForm: true }
      return
    case 'file': {
      // Exclude alternate magic, file lists, decompression, special files,
      // dereferencing overrides and timestamp preservation.
      const paths = splitFlags(words, /^(?:-[bi0nkr]+|--(?:brief|mime|mime-type|mime-encoding|print0|no-buffer|keep-going|raw|no-dereference))$/)
      if (paths.length) return { paths, newForm: true }
    }
  }
}

// These are literals after shell quote removal. Using the ordinary Bash glob
// base-directory check here would miss a denied or symlinked expansion.
function isLiteralPath(path: string): boolean {
  return PATH_WORD.test(path) && path === path.trim() && !path.startsWith('-') &&
    !path.includes('//') && !path.split('/').includes('..')
}

function checkOperand(file: string, policy: ToolPermissionContext): PermissionResult | undefined {
  const pathsToCheck = getPathsForPermissionCheck(file)
  const decision = checkReadPermissionForTool(FileReadTool, { file_path: file }, policy, pathsToCheck)
  if (decision.behavior === 'deny' || (decision.behavior === 'ask' && decision.decisionReason?.type === 'rule')) return decision
  if (decision.behavior === 'allow' && pathInAllowedWorkingPath(file, policy, pathsToCheck) &&
    !touchesCredentialPath(file, getCwd(), false, undefined, pathsToCheck) &&
    !pathsToCheck.some(path => /(?:^|\/)\.env(?:[./]|$)/i.test(path))) return decision
}

const SYSTEM_READ_BIN = /^\/(?:usr\/)?bin\/(cat|head|tail|wc|ls|nl|echo|cut|sed|grep|printf|git|file)$/
const READ_BINS = new Set([...SIMPLE_READ_FLAGS.keys(), 'printf', 'echo', 'cut', 'sed', 'grep', 'git', 'file'])
const AUTO_READ_REASON = 'Auto Mode verified a read-only Bash command'
const quoteLiteral = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"

type AutoReadProof = { decision: PermissionResult; execution?: VerifiedShellRead }
type BlockingRuleMatcher = (command: string, policy: ToolPermissionContext) => boolean
const executions = new WeakMap<ToolUseContext, VerifiedShellRead>()
const approvals = new WeakMap<PermissionDecisionReason, {
  owner: Pick<ToolUseContext, 'toolUseId' | 'abortController' | 'contextualAutoAttempt'>
  command: string
  execution: VerifiedShellRead
  matchesBlockingRule: BlockingRuleMatcher
}>()

const sourceBun = (() => {
  if (typeof Bun === 'undefined' || Bun.main.startsWith('/$bunfs/')) return
  try {
    const path = realpathSync(process.execPath)
    return { path, stat: lstatSync(path, { bigint: true }) }
  } catch { /* An unavailable interpreter cannot be used for the proof. */ }
})()

function readExecutable(name: string, policy: ToolPermissionContext): string | undefined {
  try {
    const path = name === 'rg' ? verifiedBundledRipgrepPath(
      pathInAllowedWorkingPath(realpathSync(bundledRipgrepPath()), policy),
    )
      : name === 'bun' ? sourceBunExecutable()
      : READ_BINS.has(name) ? `/${process.platform === 'darwin' && ['cat', 'echo', 'ls'].includes(name) ? 'bin' : 'usr/bin'}/${name}` : undefined
    if (!path) return
    const resolved = realpathSync(path)
    if (!pathInAllowedWorkingPath(resolved, policy) && lstatSync(resolved).isFile()) return resolved
  } catch { /* Unavailable executables require the ordinary permission path. */ }
}

function sourceBunExecutable(): string | undefined {
  // In source runs the interpreter is already trusted. A compiled app embeds
  // Bun but does not control which independently installed `bun` the shell uses.
  if (!sourceBun) return
  const found = whichSync('bun')
  if (!found || realpathSync(found) !== sourceBun.path) return
  const current = lstatSync(sourceBun.path, { bigint: true })
  const { dev, ino, ctimeNs } = sourceBun.stat
  if (current.dev === dev && current.ino === ino && current.ctimeNs === ctimeNs) return sourceBun.path
}

const SAFE_LOCAL_GIT_KEY = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|safecrlf|eol|quotepath|trustctime|checkstat)|remote\..+\.(?:url|fetch|pushurl)|branch\..+\.(?:remote|merge|pushremote|rebase)|user\.(?:name|email))$/i

function gitWorkspace(binary: string, cwd: string, policy: ToolPermissionContext, env: Readonly<NodeJS.ProcessEnv>): string | undefined {
  const root = findGitRoot(cwd)
  if (!root || !pathInAllowedWorkingPath(root, policy)) return
  const path = join(root, '.git')
  const config = join(path, 'config')
  try {
    if (checkOperand(config, policy)?.behavior !== 'allow') return
    if (!lstatSync(path).isDirectory() || !lstatSync(join(path, 'objects')).isDirectory()) return
    const stat = lstatSync(config)
    if (!stat.isFile() || stat.size > 64 * 1024) return
    if (['commondir', 'config.worktree', 'objects/info/alternates', 'objects/info/http-alternates']
      .some(name => lstatSync(join(path, name), { throwIfNoEntry: false }))) return
    const result = spawnSync(binary, ['config', '--file', config, '--no-includes', '--null', '--list'], {
      cwd: '/', env, encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 500,
    })
    if (result.error || result.status !== 0 || !result.stdout.endsWith('\0')) return
    for (const entry of result.stdout.slice(0, -1).split('\0')) {
      const [rawKey, value] = entry.split('\n', 2)
      const key = rawKey?.toLowerCase()
      if (!key || !SAFE_LOCAL_GIT_KEY.test(key)) return
      if (key === 'core.repositoryformatversion' && value !== '0') return
      if (key === 'core.bare' && value !== 'false') return
    }
    return root
  } catch { /* Unverified repository layout or configuration requires ordinary review. */ }
}

function listSearchFiles(binary: string, args: string[], cwd: string, timeout: number, env: Readonly<NodeJS.ProcessEnv>): string[] | undefined {
  if (timeout <= 0) return
  // Use the same binary and ignore flags as execution. The pattern and all
  // content-search options stay out of this metadata-only invocation.
  const result = spawnSync(binary, ['--no-config', '--files', '--null', ...args], {
    cwd, env, maxBuffer: 1024 * 1024, timeout, stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error || result.stderr.length || (result.status !== 0 && result.status !== 1)) return
  const output = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout)
  if (!output) return []
  if (!output.endsWith('\0')) return
  return output.slice(0, -1).split('\0')
}

function resolveVerifiedReadEnv(): Readonly<NodeJS.ProcessEnv> | undefined {
  if (process.platform !== 'darwin') return VERIFIED_SHELL_READ_ENV
  const session = getSessionEnvVars()
  const explicit: NodeJS.ProcessEnv = {}
  for (const key of CHARACTER_LOCALE_KEYS) {
    if (session.has(key)) explicit[key] = session.get(key)
  }
  if (!canVerifyDesktopShellLocale(explicit)) return
  const localeEnv = { ...process.env, ...desktopShellLocaleOverrides(process.env, explicit) }
  const locale = characterLocale(localeEnv)
  if (!locale || locale === 'C' || locale === 'POSIX') return VERIFIED_SHELL_READ_ENV
  // Only a system locale name may cross into the isolated environment.
  // Darwin accepts bare UTF-8 for LC_CTYPE, but not as the whole locale.
  if (locale === 'UTF-8' && (localeEnv.LC_ALL || !localeEnv.LC_CTYPE)) return
  if (/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/.test(locale) &&
      existsSync(join('/usr/share/locale', locale, 'LC_CTYPE'))) {
    return Object.freeze({ ...VERIFIED_SHELL_READ_ENV, LC_CTYPE: locale })
  }
}

export function proveAutoReadOnly(
  command: string,
  policy: ToolPermissionContext,
  matchesBlockingRule: BlockingRuleMatcher,
  context?: ToolUseContext,
): AutoReadProof | undefined {
  // A configured wrapper can change the execution host or impose restrictions.
  if (process.env.CLAUDE_CODE_SHELL_PREFIX) return
  const hasBlockingRule = (candidate: string) => matchesBlockingRule(candidate, policy)
  const segments = splitLiteralCommands(command)
  if (!segments || hasBlockingRule(command)) return
  const env = resolveVerifiedReadEnv()
  if (!env) return
  const cwd = getCwd()
  const operands = new Set<string>()
  const searches: { binary: string; selection: string[]; paths: string[] }[] = []
  const compiled: string[] = []
  let terminalSearch: VerifiedTerminalSearch | undefined
  let gitRoot: string | undefined
  let hasNewForm = false
  for (const [index, { raw, words, separator }] of segments.entries()) {
    const [executable, ...args] = words
    if (!executable || executable.quoted) return
    const name = SYSTEM_READ_BIN.exec(executable.value)?.[1] ?? executable.value
    const normalized = name + raw.slice(executable.raw.length)
    if (hasBlockingRule(raw) || (raw !== normalized && hasBlockingRule(normalized))) return
    const read = readOperands(name, args, normalized, segments[index - 1]?.separator === '|')
    const binary = read && readExecutable(name, policy)
    if (!read || !binary || (executable.value.startsWith('/') && executable.value !== binary)) return
    if (index === segments.length - 1 && (name === 'rg' || name === 'grep')) {
      terminalSearch = {
        name,
        start: compiled.reduce((length, part) => length + part.length + 1, 0),
        piped: segments[index - 1]?.separator === '|',
      }
    }
    if (read.git) {
      gitRoot ??= gitWorkspace(binary, cwd, policy, env)
      if (!gitRoot) return
      operands.add(gitRoot)
    }
    const braces = new Map<Word, string[]>()
    for (const word of read.paths) {
      const paths = literalPaths(word)
      if (!paths?.every(isLiteralPath)) return
      for (const path of paths) operands.add(path)
      if (paths.length > 1) braces.set(word, paths.slice(1))
    }
    if (read.rgSelection && read.paths.length) {
      const paths = read.paths.flatMap(word => braces.get(word) ?? [word.value])
      searches.push({ binary, selection: read.rgSelection, paths })
    }
    const newForm = read.newForm || name !== executable.value || braces.size > 0 ||
      args.some(word => word.quoted && word.value.includes('$'))
    if (!newForm && checkReadOnlyConstraints({ command: normalized }, false).behavior !== 'allow') return
    hasNewForm ||= newForm
    const effectiveArgs = args.flatMap(word => braces.get(word) ?? [word.value])
    let preparedArgs = effectiveArgs
    if (read.git && gitRoot) {
      const [subcommand, ...gitArgs] = effectiveArgs
      const options = read.git === 'grep' ? ['--no-textconv']
        : read.git === 'ls-files' ? []
        : read.git === 'status' ? ['--ignore-submodules=all']
        : ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all']
      preparedArgs = ['--no-pager', '--no-optional-locks', '--literal-pathspecs', `--git-dir=${join(gitRoot, '.git')}`,
        `--work-tree=${gitRoot}`, '-c', 'submodule.recurse=false', subcommand!, ...options, ...gitArgs]
    } else if (name === 'rg') {
      preparedArgs = ['--no-config', ...effectiveArgs]
    }
    if (hasBlockingRule([name, ...effectiveArgs].join(' ')) ||
      hasBlockingRule([name, ...preparedArgs].join(' ')) ||
      hasBlockingRule([binary, ...preparedArgs].join(' ')) ||
      (name === 'rg' && hasBlockingRule([bundledRipgrepPath(), ...preparedArgs].join(' ')))) return
    const argv = [binary, ...preparedArgs]
    compiled.push(argv.map(quoteLiteral).join(' '))
    if (separator && index + 1 < segments.length) compiled.push(separator === '\n' ? ';' : separator)
  }
  if (!hasNewForm || operands.size > 128) return

  let blocked: PermissionResult | undefined
  let unproven = false
  const checked = new Set<string>()
  const regularFiles = new Set<string>()
  function examine(file: string) {
    if (checked.has(file)) return
    checked.add(file)
    const result = checkOperand(file, policy)
    if (!result) { unproven = true; return }
    if (result.behavior === 'deny' || (!blocked && result.behavior === 'ask')) blocked = result
    if (result.behavior !== 'allow') return
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isFile()) regularFiles.add(file)
    if (stat && !stat.isFile() && !stat.isDirectory()) unproven = true
  }
  try {
    for (const path of operands) examine(resolve(cwd, path))
    const scanDeadline = Date.now() + 750
    for (const { binary, selection, paths } of searches) {
      if (unproven || blocked?.behavior === 'deny') break
      // Explicit regular-file operands have already passed their read checks.
      // Enumeration is only needed when a search can visit additional paths.
      if (paths.every(path => regularFiles.has(resolve(cwd, path)))) continue
      const files = listSearchFiles(binary, [...selection, '--', ...paths], cwd, scanDeadline - Date.now(), env)
      if (!files || files.length > 4_096) { unproven = true; break }
      for (const path of files) {
        if (checked.size >= 4_096) { unproven = true; break }
        examine(resolve(cwd, path))
      }
    }
  } catch {
    unproven = true
  }
  if (blocked) return { decision: blocked }
  if (unproven) return
  const execution = { command: compiled.join(' '), cwd, env, terminalSearch }
  const decisionReason = { type: 'other' as const, reason: AUTO_READ_REASON }
  if (context?.toolUseId) {
    const { toolUseId, abortController, contextualAutoAttempt } = context
    approvals.set(decisionReason, { owner: { toolUseId, abortController, contextualAutoAttempt },
      command, execution, matchesBlockingRule })
  }
  return { decision: { behavior: 'allow', decisionReason }, execution }
}

export function bindAutoReadExecution(
  decision: PermissionDecision, input: BashToolInput, context: ToolUseContext, attempt?: ContextualAutoAttempt,
): void {
  if (decision.decisionReason?.type !== 'other' || decision.decisionReason.reason !== AUTO_READ_REASON) return
  const approved = approvals.get(decision.decisionReason)
  approvals.delete(decision.decisionReason)
  const policy = context.getAppState().toolPermissionContext
  if (!approved || approved.owner.toolUseId !== context.toolUseId ||
    approved.owner.abortController !== context.abortController ||
    approved.owner.contextualAutoAttempt !== attempt ||
    approved.command !== input.command || approved.execution.cwd !== getCwd() || context.inlineCommand ||
    context.abortController.signal.aborted ||
    policy.mode !== 'auto' || input.run_in_background ||
    input.dangerouslyDisableSandbox || input.work_lifetime === 'service') {
    throw new Error('The verified read no longer matches the current shell input or workspace. Retry the command.')
  }
  const proof = proveAutoReadOnly(input.command, policy, approved.matchesBlockingRule)
  if (proof?.execution?.command !== approved.execution.command ||
      proof.execution.env.LC_CTYPE !== approved.execution.env.LC_CTYPE) {
    throw new Error('The verified read no longer matches the current shell input or workspace. Retry the command.')
  }
  executions.set(context, approved.execution)
}

export function consumeAutoReadExecution(context: ToolUseContext): VerifiedShellRead | undefined {
  const execution = executions.get(context)
  executions.delete(context)
  return execution
}
