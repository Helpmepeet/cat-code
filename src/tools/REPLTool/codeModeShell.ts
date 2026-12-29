import { RuntimeRequestError, type JsonValue } from './runtime/protocol.js'
import { getMaxBashTimeoutMs } from '../../utils/timeouts.js'

export type ShellHelper = {
  dollar: boolean
  scopedCwd: boolean
  readFull: boolean
  readLane?: { wrappedCommand: string; command: string; envKeys: string[] }
}

function shellText(text: unknown, label: string): string {
  if (typeof text !== 'string' || !text.isWellFormed()) throw new RuntimeRequestError(`${label} must be a well-formed Unicode string.`)
  if (text.includes('\0')) throw new RuntimeRequestError(`Remove NUL characters from ${label}.`)
  return text
}

function quoteArgument(argument: string): string {
  return `'${argument.replaceAll("'", "'\\''")}'`
}

// Bash and zsh own these numeric, array, or computed parameters. Exporting
// a quoted value can still coerce it or evaluate it as shell arithmetic.
const nonLiteralShellParameters = new Set([
  'BASH_ALIASES', 'BASH_ARGC', 'BASH_ARGV', 'BASH_CMDS', 'BASH_LINENO',
  'ARGC', 'BASH_REMATCH', 'BASH_SOURCE', 'BASHPID', 'EGID', 'EPOCHREALTIME',
  'EPOCHSECONDS', 'EUID', 'FUNCNAME', 'GID', 'HISTCMD',
  'LINENO', 'OPTIND', 'PIPESTATUS', 'PPID', 'TTYIDLE', 'ZSH_SUBSHELL',
  'RANDOM', 'SECONDS', 'SHLVL', 'SRANDOM', 'TRY_BLOCK_ERROR',
  'TRY_BLOCK_INTERRUPT', 'UID', 'argv', 'cdpath', 'fignore', 'fpath', 'mailpath',
  'manpath', 'module_path', 'path', 'pipestatus', 'psvar', 'signals', 'status',
])

// These settings have useful literal values on both shells. zsh treats
// even quoted input as an expression, so admit only canonical decimal text.
const decimalParameters = new Set([
  'COLUMNS', 'LINES', 'HISTSIZE', 'SAVEHIST', 'KEYTIMEOUT', 'LISTMAX', 'MAILCHECK', 'FUNCNEST',
])

/** Keep the whole invocation visible to the existing Bash permission, hook,
 * instruction and audit pipeline, including any per-invocation settings. */
export function codeModeShellInput(payload: Record<string, JsonValue>): {
  helper: ShellHelper
  input: { command: string; timeout?: number }
} {
  const { cwd, env, timeout } = payload
  const dollar = payload.dollar === true
  const command = dollar && payload.command !== undefined
    ? shellText(payload.command, 'The shell command')
    : buildCodeModeShellCommand(payload)
  if (!command.trim()) throw new RuntimeRequestError('Provide a nonempty shell command.')
  const setup: string[] = []
  if (cwd !== undefined) {
    const dir = shellText(cwd, 'The working directory')
    if (!dir) throw new RuntimeRequestError('Provide a nonempty working directory.')
    // Force a literal path, even with a CDPATH or a directory named "-".
    setup.push('cd -- ' + quoteArgument(dir.startsWith('/') ? dir : './' + dir) + ' || exit $?')
  }
  if (env !== undefined) {
    if (!env || Array.isArray(env) || typeof env !== 'object') throw new RuntimeRequestError('.env() expects an object of string values.')
    const exports = Object.entries(env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new RuntimeRequestError('Use a valid shell variable name in .env().')
      if (nonLiteralShellParameters.has(key)) {
        throw new RuntimeRequestError(`Use a different name in .env(). The shell controls how ${key} is assigned.`)
      }
      const literal = shellText(value, `The value of ${key}`)
      if (decimalParameters.has(key) && !/^(?:0|[1-9][0-9]{0,8})$/.test(literal)) {
        throw new RuntimeRequestError(`Use plain decimal digits for ${key} in .env(). The shell evaluates this setting as arithmetic.`)
      }
      return key + '=' + quoteArgument(literal)
    })
    if (exports.length) {
      const names = Object.keys(env).join(' ')
      // A shell startup file can mark a variable numeric, array, or nameref.
      // Clear a nameref itself on shells with -n before unsetting the value.
      // Stop on readonly parameters instead of following or coercing them.
      setup.push(`if \\unset -n -- 2>/dev/null; then \\unset -n -- ${names} || exit $?; fi`)
      setup.push(`\\unset -v -- ${names} || exit $?`)
      setup.push('export ' + exports.join(' ') + ' || exit $?')
    }
  }
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0)) {
    throw new RuntimeRequestError('.timeout() expects a positive integer in milliseconds.')
  }
  const wrappedCommand = [...setup, command].join('\n')
  return {
    input: {
      command: wrappedCommand,
      ...(dollar || typeof timeout === 'number'
        ? { timeout: Math.min(typeof timeout === 'number' ? timeout : 600_000, getMaxBashTimeoutMs()) } : {}),
    },
    helper: {
      dollar, scopedCwd: cwd !== undefined, readFull: dollar && payload.readFull === true,
      ...(setup.length ? { readLane: { wrappedCommand, command, envKeys: env ? Object.keys(env) : [] } } : {}),
    },
  }
}

const valueHelp = 'Pass a string, a finite number, or a nonempty array of those values to sh.'
const assignment = /^[A-Za-z_]\w*\+?=/
const wordBoundary = /^[ \t\n;|&<>]/
const horizontalBlank = /^[ \t]/
const fileRedirection = /^(?:<|<>|>>?|>\||&>>?)$/
// These words can change where the shell expects a command or other syntax.
// Ordinary executables and builtins may interpret their arguments independently.
const shCommandSyntax = new Set([
  '!', 'always', 'builtin', 'case', 'command', 'coproc', 'do', 'done', 'elif', 'else',
  'end', 'esac', 'exec', 'fi', 'for', 'foreach', 'function', 'if', 'in', 'nocorrect',
  'noglob', 'repeat', 'select', 'then', 'time', 'until', 'while',
])

const commandPrefixes = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'command', 'exec', 'time', 'builtin'])
const declarationCommands = new Set(['declare', 'typeset', 'integer', 'local', 'export', 'readonly'])

function rawLiteral(text: string): string {
  return text.replace(/(\\+)(`|\$\{)/g, (match, slashes: string, suffix: string) =>
    slashes.length % 2 ? slashes.slice(0, -1) + suffix : match)
}

/** Recognize a bounded subset of shared Bash/zsh word syntax, not the command's
 * effects. The ordinary Bash pipeline still validates and authorizes the result. */
export function buildCodeModeShellCommand(request: Record<string, JsonValue>): string {
  const { literals, values: inputs } = request
  const dollar = request.dollar === true
  const tag = dollar ? '$' : 'sh'
  function unsupported(syntax: string): never {
    throw new RuntimeRequestError(`${tag} cannot verify argument positions with ${syntax}. Put the interpolated command in a separate, simple ${tag} call.`)
  }
  if (!Array.isArray(literals) || !literals.every(part => typeof part === 'string') ||
      !Array.isArray(inputs) || literals.length !== inputs.length + 1) {
    throw new RuntimeRequestError(dollar ? 'Use a $ shell template or $(command, timeoutMs?).' : `Use sh as a tagged template. ${valueHelp}`)
  }
  // An explicit raw splice is shell source. Join it to the template *before*
  // checking interpolation positions so it cannot open an unnoticed quote.
  const values: JsonValue[] = []
  const parts = [rawLiteral(shellText(literals[0], `the ${tag} command`))]
  for (const [i, value] of inputs.entries()) {
    const suffix = rawLiteral(shellText(literals[i + 1], `the ${tag} command`))
    if (dollar && value && typeof value === 'object' && !Array.isArray(value) &&
        Object.hasOwn(value, 'raw') && Object.keys(value).length === 1) {
      parts[parts.length - 1] += shellText(value.raw, 'The raw shell fragment') + suffix
    } else if (dollar && Array.isArray(value) && !value.length) {
      parts[parts.length - 1] += suffix
    } else {
      values.push(value)
      parts.push(suffix)
    }
  }
  if (!values.length) return parts[0]!

  const namedParameter = dollar
    ? /\$(?:[A-Za-z_]\w*|[\d?@*#$!-]|\{(?:[A-Za-z_]\w*(?::-[A-Za-z0-9_./-]*)?|\d+|[?@*#$!-])\})/y
    : /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/y
  const braceList = dollar
    ? /\{(?:[A-Za-z0-9_./-]*,)+[A-Za-z0-9_./-]*\}/y
    : /\{[A-Za-z0-9_./-]+(?:,[A-Za-z0-9_./-]+)+\}/y
  const globClass = /\[[A-Za-z0-9_!-]+\]/y
  const numericGlob = /<[0-9]*-[0-9]*>/y
  let quote = ''
  let word = ''
  let commandName = ''
  let optionsEnded = false
  let redirect = ''
  let comment = false
  let result = ''
  let cases = 0
  // A group starts a new command; a substitution resumes the containing word.
  const groups: (null | { word: string; commandName: string; redirect: string; kind: string })[] = []
  let subshellClosed = false
  function finishWord() {
    if (!word) return
    if (redirect) redirect = ''
    else if (subshellClosed) unsupported('a word after a subshell')
    else if (!commandName && !assignment.test(word)) {
      if (!dollar && shCommandSyntax.has(word)) unsupported(`shell control flow or command modifiers (${word})`)
      if (dollar && commandPrefixes.has(word)) {
        word = ''
        return
      }
      if (dollar && word === 'case') {
        if (groups.length) unsupported('a nested case pattern')
        cases++
      }
      if (dollar && word === 'esac' && cases) cases--
      if (!dollar && !/^[A-Za-z_./][A-Za-z0-9_./-]*$/.test(word)) {
        throw new RuntimeRequestError(`Write the ${tag} command name as a plain, unquoted name or path before using interpolated arguments.`)
      }
      commandName = word
    } else if (commandName && word === '--') optionsEnded = true
    word = ''
  }

  function endCommand() {
    finishWord()
    if (redirect) missingRedirectTarget()
    commandName = ''
    optionsEnded = false
    subshellClosed = false
  }

  function missingRedirectTarget(): never {
    throw new RuntimeRequestError(dollar
      ? 'Give each $ redirection a target.'
      : 'Give each sh redirection a literal target.')
  }

  for (const [index, part] of parts.entries()) {
    for (let offset = 0; offset < part.length; offset++) {
      const char = part[offset]!
      const next = part[offset + 1]
      if (comment && char !== '\n') continue
      if (comment) comment = false
      if (char === '\\' && quote !== "'") {
        const escaped = part[++offset]
        if (!escaped) throw new RuntimeRequestError(index < values.length
          ? `A backslash touches a ${tag} interpolation. Remove it and put the value in a separate argument.`
          : `Remove the trailing backslash from the ${tag} command.`)
        if (escaped === '\r') unsupported('a backslash followed by a carriage return')
        // Within an ordinary word, the continuation leaves the word open.
        // Near operators or expansions it can change how the shell lexes them.
        if (escaped === '\n') {
          const blankBefore = !quote && !word && horizontalBlank.test(part[offset - 2] ?? '')
          const blankAfter = horizontalBlank.test(part[offset + 1] ?? '')
          if (!blankBefore && !blankAfter && (redirect || !word || word.includes('$'))) {
            throw new RuntimeRequestError(`This ${tag} line continuation may join shell tokens. Put the joined text on one line.`)
          }
        } else word += char + escaped
      } else if (dollar && !quote && next === '(' && (char === '$' || char === '<' || char === '>')) {
        if (part[offset + 2] === '(') unsupported('shell arithmetic')
        if (subshellClosed) unsupported('a word after a subshell')
        groups.push({ word, commandName, redirect, kind: char === '$' ? 'command' : 'process' })
        word = redirect = ''
        commandName = ''
        offset++
      } else if (char === '$' && quote !== "'") {
        namedParameter.lastIndex = offset
        const parameter = namedParameter.exec(part)?.[0]
        // In zsh these characters can start a subscript or modifier, even in
        // double quotes. Their contents need not obey the outer quote rules.
        if (!parameter || (!parameter.endsWith('}') && /^(?:\[|:)/.test(part[offset + parameter.length] ?? ''))) {
          unsupported(dollar ? 'a substitution or complex shell expansion' : 'a substitution or expansion other than a simple named shell variable')
        }
        word += parameter
        offset += parameter.length - 1
      } else if (char === '`' && quote !== "'") {
        unsupported('backtick command substitution')
      } else if (quote) {
        if (char === quote) quote = ''
        else if (quote === '"' && char === '!') unsupported('an unescaped ! inside double quotes')
        word += char
      } else if (char === '"' || char === "'") {
        quote = char
        word += char
      } else if (char === ' ' || char === '\t') {
        finishWord()
      } else if (char === '#' && !word) {
        comment = true
      } else if (char === '<' || char === '>' || (char === '&' && next === '>')) {
        if (char === '<' && next === '<') {
          // A here-document changes the meaning of quotes in the following lines.
          // Only leave it to the shell once all insertions have been checked.
          if (dollar && index === values.length && !redirect && !groups.length) return result + part
          if (!dollar || part[offset + 2] !== '<' || !part.slice(offset + 3).trimStart()) unsupported('a heredoc or here-string')
          finishWord()
          offset += 2
          continue
        }
        numericGlob.lastIndex = offset
        if (char === '<' && numericGlob.test(part)) unsupported('a zsh numeric glob')
        if (redirect && !word) missingRedirectTarget()
        // Digits immediately before the operator are a file descriptor.
        if (!redirect && /^\d+$/.test(word)) word = ''
        finishWord()
        const start = offset
        if (next && (next === '&' || (char === '<' && next === '>') || (char !== '<' && next === '>') || (char === '>' && next === '|'))) offset++
        if (dollar && char === '&' && part[offset + 1] === '>') offset++
        redirect = part.slice(start, offset + 1)
        if (part[offset + 1] === '!') unsupported('a redirection immediately followed by !')
      } else if (char === '\n' || char === ';' || char === '|' || char === '&') {
        // Nothing following this unquoted operator can change how the last
        // value was quoted. Leave independent literal syntax to the shell.
        if (index === values.length && !groups.length) {
          if (subshellClosed) finishWord()
          if (dollar && redirect && !word) missingRedirectTarget()
          return result + part
        }
        if (dollar && cases && char === ';' && next === ';') {
          offset++
          endCommand()
          continue
        }
        if ((char === ';' && (next === ';' || next === '&')) || (char === '|' && next === '&') ||
            (char === '&' && (next === '!' || next === '|'))) unsupported('this shell control operator')
        if ((char === '|' || char === '&') && next === char) offset++
        endCommand()
      } else if (dollar && char === '(') {
        // A subshell starts a command. Never enter a parenthesized word.
        if (next === '(') unsupported('shell arithmetic')
        if (next === ')' || next === '|' || word || commandName || redirect || subshellClosed) {
          unsupported('parenthesis syntax such as arrays or process substitution')
        }
        groups.push(null)
      } else if (dollar && char === ')') {
        if (cases && !groups.length) {
          endCommand()
          continue
        }
        const outer = groups.pop()
        if (outer === undefined) unsupported('an unmatched closing parenthesis')
        endCommand()
        if (outer) {
          word = outer.word + '$()'
          commandName = outer.commandName
          redirect = outer.redirect
        } else subshellClosed = true
      } else if (dollar && char === '{' && next === '}') {
        word += '{}'
        offset++
      } else if (char === '{') {
        braceList.lastIndex = offset
        const expansion = braceList.exec(part)?.[0]
        if (!expansion) unsupported('brace syntax other than a compact comma list such as {a,b}')
        word += expansion
        offset += expansion.length - 1
      } else if (dollar && char === '[' && word && !/^[A-Za-z_]\w*$/.test(word)) {
        globClass.lastIndex = offset
        const glob = globClass.exec(part)?.[0]
        if (!glob) unsupported('a complex bracket expression')
        word += glob
        offset += glob.length - 1
      } else if (dollar && (char === '[' || char === ']') && !word && (!next || wordBoundary.test(next))) {
        word = char
      } else if (char === '!' && !word && (!next || wordBoundary.test(next))) {
        word = char
      } else {
        if (char === '(' || char === ')') unsupported('parenthesis syntax such as grouping, arrays, or process substitution')
        if (char === '[' || char === ']') unsupported('bracket syntax such as tests, globs, or subscripts')
        if (!(dollar && char === '^') && !/[A-Za-z0-9_./%:@+,=*?~\-]/.test(char)) {
          throw new RuntimeRequestError(`${tag} cannot verify argument positions with unquoted ${JSON.stringify(char)}. Quote the literal word if you mean it as text. Keep interpolated arguments outside quotes.`)
        }
        word += char
      }
    }
    result += part
    if (index === values.length) break
    const nextPart = parts[index + 1]!
    if (comment) throw new RuntimeRequestError(`The ${tag} value is inside a comment. Move it to a command argument.`)
    if (quote) throw new RuntimeRequestError(`Put the ${tag} value outside quotes. ${tag} quotes each interpolated argument for you.`)
    if (redirect && !dollar) throw new RuntimeRequestError('The sh value cannot be a redirection target. Write the target in the shell text or pass the value to a command that takes a path argument.')
    if (subshellClosed && !redirect) unsupported('an argument after a subshell')
    if (!redirect && assignment.test(word)) {
      if (!dollar) throw new RuntimeRequestError('The sh value cannot be joined to an assignment. Pass it as a separate argument to a literal command instead.')
      const name = word.split(/[+=]/, 1)[0]!
      // Declarations can assign arithmetic or reference attributes even to new names.
      if (declarationCommands.has(commandName)) unsupported('a shell declaration assignment')
      if (!commandName && (nonLiteralShellParameters.has(name) || decimalParameters.has(name))) {
        throw new RuntimeRequestError(`The shell controls how ${name} is assigned. Use .env() with an ordinary variable name.`)
      }
    }
    const endsArgument = nextPart
      ? wordBoundary.test(nextPart) || /^\\\n[ \t]/.test(nextPart) || (groups.length > 0 && nextPart.startsWith(')'))
      : index + 1 === values.length
    const value = values[index]
    if (redirect) {
      if (!fileRedirection.test(redirect)) {
        throw new RuntimeRequestError('Write the file descriptor in the shell text, or use a file redirection such as <, >, or >> with a path.')
      }
      if (word || !endsArgument) {
        throw new RuntimeRequestError('Put the $ redirection target in a separate word. Build the full path in JavaScript.')
      }
      if (Array.isArray(value)) throw new RuntimeRequestError('Pass one path as the $ redirection target.')
      if (value === '') throw new RuntimeRequestError('Pass a nonempty path as the $ redirection target.')
    }
    const joined = dollar && !redirect && !Array.isArray(value) &&
      /^(?:[A-Za-z0-9_./%:@+,=~^\-]|'')*$/.test(word) &&
      (endsArgument || !nextPart || /^[A-Za-z0-9_./%:@+,=\-*?^]/.test(nextPart))
    if (!joined && (word || !endsArgument)) {
      throw new RuntimeRequestError(`Use a separate argument for this ${tag} value. Check that it is not joined to other text or another value. Build the full argument in JavaScript or use a glob-aware tool for dynamic patterns.`)
    }
    const group = groups.at(-1)
    if (group && !commandName && !redirect) unsupported(`a ${group.kind} substitution command name`)
    if (!dollar && !commandName && !subshellClosed) throw new RuntimeRequestError(`The ${tag} value must follow a literal command name. It cannot supply the command name.`)
    const args = Array.isArray(value) ? value : [value]
    if (!args.length) throw new RuntimeRequestError(`The sh argument array is empty. Handle the empty case before running the command. ${valueHelp}`)
    result += args.map(item => {
      if (typeof item !== 'string' && !(dollar && typeof item === 'boolean') &&
          (typeof item !== 'number' || !Number.isFinite(item))) {
        throw new RuntimeRequestError(dollar ? 'Use a shell argument, an array of arguments, or {raw: shellText}. null and undefined are not arguments.' : valueHelp)
      }
      const argument = shellText(String(item), `the ${tag} argument`)
      if (!dollar && !optionsEnded && argument.startsWith('-')) {
        throw new RuntimeRequestError('Place a standalone -- before sh arguments starting with -, or use a path starting with ./ where applicable.')
      }
      return quoteArgument(argument)
    }).join(' ')
    // A prefix assignment doesn't consume the command position, even in a chain.
    word = !commandName && assignment.test(word) ? word + "''" : "''"
  }
  if (quote) throw new RuntimeRequestError(`Close the unterminated quote in the ${tag} command.`)
  if (groups.length) throw new RuntimeRequestError('Close the subshell group with a closing parenthesis.')
  finishWord()
  if (redirect) missingRedirectTarget()
  return result
}
