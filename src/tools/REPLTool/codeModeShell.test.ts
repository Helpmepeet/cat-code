import { expect, test } from 'bun:test'
import { buildCodeModeShellCommand, codeModeShellInput } from './codeModeShell.js'

test.each([
  { literals: ['printf %s path\\\n', ''], message: 'separate argument' },
  { literals: ['printf %s ', '<\\\n-> /dev/null'], message: 'line continuation may join' },
  { literals: ['printf %s \\ ', ''], message: 'separate argument' },
  { literals: ['printf %s \\', ''], message: 'backslash touches' },
  { literals: ['printf %s ', '\\\nsuffix'], message: 'separate argument' },
  { literals: ['printf %s "$LIST[1]" ', ''], message: 'simple named shell variable' },
  { literals: ['printf %s "$HOME:h" ', ''], message: 'simple named shell variable' },
  { literals: ['printf %s first; printf %s $(pwd) ', ''], message: 'substitution' },
  { literals: ['printf %s ', ' <(printf text)'], message: 'process substitution' },
  { literals: ['printf %s ', ' "%s'], message: 'unterminated quote' },
])('sh rejects an unverified shell boundary: $literals', ({ literals, message }) => {
  expect(() => buildCodeModeShellCommand({ literals: [...literals], values: ['fixture'] })).toThrow(message)
})

test('literal sh templates do not need argument-position preflight', () => {
  const literal = "for x in a b; do\n  cat <<'END'\n  $x\nEND\ndone"
  expect(buildCodeModeShellCommand({ literals: [literal], values: [] })).toBe(literal)
})

test('a later interpolation still requires a check even after a complete command', () => {
  for (const dollar of [false, true]) {
    expect(() => buildCodeModeShellCommand({
      dollar, literals: ['echo ', '; echo "$(printf %s ', ')"'], values: ['ok', 'unsafe'],
    })).toThrow('substitution')
  }
})

test('the dollar helper defaults to the shell handoff deadline without changing ordinary sh', () => {
  expect(codeModeShellInput({ dollar: true, command: 'pwd' }).input).toEqual({ command: 'pwd', timeout: 600_000 })
  expect(codeModeShellInput({ dollar: true, command: 'pwd', timeout: 99 }).input.timeout).toBe(99)
  expect(codeModeShellInput({ literals: ['pwd'], values: [] }).input).toEqual({ command: 'pwd' })
})

for (const shell of ['/bin/bash', '/bin/zsh']) {
  if (!Bun.file(shell).size) continue
  test(`literal commands following the last protected argument retain their full shell syntax in ${shell}`, () => {
    const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
    for (const dollar of [false, true]) {
      for (const separator of ['; ', '\n', ' && ']) {
        const value = "literal '$(printf source);\n"
        const command = buildCodeModeShellCommand({
          dollar, literals: ['printf %s ', separator + 'printf %s "$(printf done)"'], values: [value],
        })
        const actual = Bun.spawnSync([shell, ...cleanArgs, '-c', command])
        expect(actual.exitCode).toBe(0)
        expect(actual.stdout.toString()).toBe(value + 'done')
      }
    }
  })
  test(`sh keeps continued and commented arguments separate in ${shell}`, () => {
    const command = buildCodeModeShellCommand({
      literals: [
        "printf '<%s>\\n' joined\\\n-word \\\n",
        '\\\n "$FIXTURE" "\\${FIXTURE}:[suffix]" # an inert comment\\\n' + "printf '<%s>\\n' ",
        '',
      ],
      values: ["first 'word", ['last; word', '']],
    })
    const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
    const result = Bun.spawnSync([shell, ...cleanArgs, '-c', command], { env: { FIXTURE: 'literal text' } })
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toBe("<joined-word>\n<first 'word>\n<literal text>\n<literal text:[suffix]>\n<last; word>\n<>\n")
  })
}
