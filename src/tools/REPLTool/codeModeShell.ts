import { RuntimeRequestError, type JsonValue } from './runtime/protocol.js'

const valueHelp = 'Pass a string, a finite number, or a nonempty array of those values to sh.'
const assignment = /^[A-Za-z_]\w*\+?=/
const wordBoundary = /^[ \t\n;|&<>]/
const horizontalBlank = /^[ \t]/
// These words can change where the shell expects a command or other syntax.
// Ordinary executables and builtins may interpret their arguments independently.
const commandSyntax = new Set([
  '!', 'always', 'builtin', 'case', 'command', 'coproc', 'do', 'done', 'elif', 'else',
  'end', 'esac', 'exec', 'fi', 'for', 'foreach', 'function', 'if', 'in', 'nocorrect',
  'noglob', 'repeat', 'select', 'then', 'time', 'until', 'while',
])

function rawLiteral(text: string): string {
  return text.replace(/(\\+)(`|\$\{)/g, (match, slashes: string, suffix: string) =>
    slashes.length % 2 ? slashes.slice(0, -1) + suffix : match)
}

function unsupported(syntax: string): never {
  throw new RuntimeRequestError(`sh cannot verify argument positions with ${syntax}. Put the interpolated command in a separate, simple sh call.`)
}

/** Recognize a bounded subset of shared Bash/zsh word syntax, not the command's
 * effects. The ordinary Bash pipeline still validates and authorizes the result. */
export function buildCodeModeShellCommand(request: Record<string, JsonValue>): string {
  const { literals, values } = request
  if (!Array.isArray(literals) || !literals.every(part => typeof part === 'string') ||
      !Array.isArray(values) || literals.length !== values.length + 1) {
    throw new RuntimeRequestError(`Use sh as a tagged template. ${valueHelp}`)
  }
  const parts = literals.map(rawLiteral)
  if (parts.some(part => part.includes('\0'))) throw new RuntimeRequestError('Remove NUL characters from the sh command.')
  if (!values.length) return parts[0]!

  const namedParameter = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/y
  const braceList = /\{[A-Za-z0-9_./-]+(?:,[A-Za-z0-9_./-]+)+\}/y
  const numericGlob = /<[0-9]*-[0-9]*>/y
  let quote = ''
  let word = ''
  let commandSeen = false
  let optionsEnded = false
  let redirect = false
  let comment = false
  let result = ''
  function finishWord() {
    if (!word) return
    if (redirect) redirect = false
    else if (!commandSeen && !assignment.test(word)) {
      if (commandSyntax.has(word)) unsupported(`shell control flow or command modifiers (${word})`)
      if (!/^[A-Za-z_./][A-Za-z0-9_./-]*$/.test(word)) {
        throw new RuntimeRequestError('Write the sh command name as a plain, unquoted name or path before using interpolated arguments.')
      }
      commandSeen = true
    } else if (commandSeen && word === '--') optionsEnded = true
    word = ''
  }

  function endCommand() {
    finishWord()
    if (redirect) throw new RuntimeRequestError('Give each sh redirection a literal target.')
    commandSeen = false
    optionsEnded = false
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
          ? 'A backslash touches an sh interpolation. Remove it and put the value in a separate argument.'
          : 'Remove the trailing backslash from the sh command.')
        if (escaped === '\r') unsupported('a backslash followed by a carriage return')
        // Within an ordinary word, the continuation leaves the word open.
        // Near operators or expansions it can change how the shell lexes them.
        if (escaped === '\n') {
          const blankBefore = !quote && !word && horizontalBlank.test(part[offset - 2] ?? '')
          const blankAfter = horizontalBlank.test(part[offset + 1] ?? '')
          if (!blankBefore && !blankAfter && (redirect || !word || word.includes('$'))) {
            throw new RuntimeRequestError('This sh line continuation may join shell tokens. Put the joined text on one line.')
          }
        } else word += char + escaped
      } else if (char === '$' && quote !== "'") {
        namedParameter.lastIndex = offset
        const parameter = namedParameter.exec(part)?.[0]
        // In zsh these characters can start a subscript or modifier, even in
        // double quotes. Their contents need not obey the outer quote rules.
        if (!parameter || (!parameter.endsWith('}') && /^(?:\[|:)/.test(part[offset + parameter.length] ?? ''))) {
          unsupported('a substitution or expansion other than a simple named shell variable')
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
        if (char === '<' && next === '<') unsupported('a heredoc or here-string')
        numericGlob.lastIndex = offset
        if (char === '<' && numericGlob.test(part)) unsupported('a zsh numeric glob')
        if (redirect && !word) throw new RuntimeRequestError('Give each sh redirection a literal target.')
        // Digits immediately before the operator are a file descriptor.
        if (!redirect && /^\d+$/.test(word)) word = ''
        finishWord()
        redirect = true
        if (next && (next === '&' || (char === '<' && next === '>') || (char !== '<' && next === '>') || (char === '>' && next === '|'))) offset++
        if (part[offset + 1] === '!') unsupported('a redirection immediately followed by !')
      } else if (char === '\n' || char === ';' || char === '|' || char === '&') {
        if ((char === ';' && (next === ';' || next === '&')) || (char === '|' && next === '&') ||
            (char === '&' && (next === '!' || next === '|'))) unsupported('this shell control operator')
        if ((char === '|' || char === '&') && next === char) offset++
        endCommand()
      } else if (char === '{') {
        braceList.lastIndex = offset
        const expansion = braceList.exec(part)?.[0]
        if (!expansion) unsupported('brace syntax other than a compact comma list such as {a,b}')
        word += expansion
        offset += expansion.length - 1
      } else if (char === '!' && !word && (!next || wordBoundary.test(next))) {
        word = char
      } else {
        if (char === '(' || char === ')') unsupported('parenthesis syntax such as grouping, arrays, or process substitution')
        if (char === '[' || char === ']') unsupported('bracket syntax such as tests, globs, or subscripts')
        if (!/[A-Za-z0-9_./%:@+,=*?~\-]/.test(char)) unsupported('unrecognized unquoted shell text')
        word += char
      }
    }
    result += part
    if (index === values.length) break
    const nextPart = parts[index + 1]!
    if (comment) throw new RuntimeRequestError('The sh value is inside a comment. Move it to a command argument.')
    if (quote) throw new RuntimeRequestError('Put the sh value outside quotes. sh quotes each interpolated argument for you.')
    if (redirect) throw new RuntimeRequestError('The sh value cannot be a redirection target. Write the target in the shell text or pass the value to a command that takes a path argument.')
    if (assignment.test(word)) throw new RuntimeRequestError('The sh value cannot be joined to an assignment. Pass it as a separate argument to a literal command instead.')
    const endsArgument = nextPart
      ? wordBoundary.test(nextPart) || /^\\\n[ \t]/.test(nextPart)
      : index + 1 === values.length
    if (word || !endsArgument) {
      throw new RuntimeRequestError('The sh value must be a separate argument, not joined to other text or another value. Build the full argument in JavaScript, or use a glob-aware tool for dynamic patterns.')
    }
    if (!commandSeen) throw new RuntimeRequestError('The sh value must follow a literal command name. It cannot supply the command name.')
    const value = values[index]
    const args = Array.isArray(value) ? value : [value]
    if (!args.length) throw new RuntimeRequestError(`The sh argument array is empty. Handle the empty case before running the command. ${valueHelp}`)
    result += args.map(item => {
      if (typeof item !== 'string' && (typeof item !== 'number' || !Number.isFinite(item))) throw new RuntimeRequestError(valueHelp)
      const argument = String(item)
      if (argument.includes('\0')) throw new RuntimeRequestError('Remove NUL characters from the sh argument.')
      if (!optionsEnded && argument.startsWith('-')) {
        throw new RuntimeRequestError('Place a standalone -- before sh arguments starting with -, or use a path starting with ./ where applicable.')
      }
      return `'${argument.replaceAll("'", "'\\''")}'`
    }).join(' ')
    word = "''" // The last inserted argument occupies this word until the next delimiter.
  }
  if (quote) throw new RuntimeRequestError('Close the unterminated quote in the sh command.')
  finishWord()
  if (redirect) throw new RuntimeRequestError('Give each sh redirection a literal target.')
  return result
}
