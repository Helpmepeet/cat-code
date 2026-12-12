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

test.each(['RANDOM', 'SECONDS', 'OPTIND', 'path', 'argv'])('.env rejects a shell-owned numeric or array parameter: %s', key => {
  expect(() => codeModeShellInput({ dollar: true, command: 'printf ready', env: { [key]: '1+2' } }))
    .toThrow(`The shell controls how ${key} is assigned.`)
})

test.each(['1+2', '0008', 'non-numeric'])('.env does not hand arithmetic to the shell for terminal settings (%s)', value => {
  expect(() => codeModeShellInput({ dollar: true, command: 'printf ready', env: { COLUMNS: value } }))
    .toThrow('plain decimal digits')
})

for (const shell of ['/bin/bash', '/bin/zsh']) {
  test(`.env accepts ordinary terminal dimensions in ${shell}`, () => {
    const args = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
    const { input } = codeModeShellInput({
      dollar: true, command: 'printf "%sx%s" "$COLUMNS" "$LINES"', env: { COLUMNS: '120', LINES: '45' },
    })
    const actual = Bun.spawnSync([shell, ...args, '-c', input.command])
    expect(actual.exitCode).toBe(0)
    expect(actual.stdout.toString()).toBe('120x45')
  })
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
  test(`the dollar helper keeps positional expansions and environment strings literal in ${shell}`, () => {
    const { input } = codeModeShellInput({
      dollar: true,
      literals: [`false; printf '<%s>\\n' "$?" "$1" "\${2}" "$#" "$FIXTURE_VALUE" `, ''],
      values: ["word 'with; punctuation"],
      env: {
        FIXTURE_VALUE: "value 'with; punctuation",
      },
    })
    const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
    const actual = Bun.spawnSync([shell, ...cleanArgs, '-c', input.command, 'fixture', 'first', 'second'])
    expect(actual.exitCode).toBe(0)
    expect(actual.stderr.toString()).toBe('')
    expect(actual.stdout.toString()).toBe("<1>\n<first>\n<second>\n<2>\n<value 'with; punctuation>\n<word 'with; punctuation>\n")
  })
  test(`.env clears startup-defined attributes and stops on readonly variables in ${shell}`, () => {
    const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
    const { input } = codeModeShellInput({
      dollar: true,
      command: 'printf "%s\n" "$FIXTURE_VALUE"',
      env: { FIXTURE_VALUE: '1+2' },
    })
    const writable = Bun.spawnSync([shell, ...cleanArgs, '-c', 'typeset -i FIXTURE_VALUE=5\n' + input.command])
    expect(writable.exitCode).toBe(0)
    expect(writable.stderr.toString()).toBe('')
    expect(writable.stdout.toString()).toBe('1+2\n')
    const readonly = Bun.spawnSync([shell, ...cleanArgs, '-c', 'readonly FIXTURE_VALUE=5\n' + input.command])
    expect(readonly.exitCode).not.toBe(0)
    expect(readonly.stdout.toString()).toBe('')
  })
  const namerefStartup = 'TARGET=unchanged\ntypeset -n FIXTURE_REF=TARGET\n'
  const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
  const supportsNameref = Bun.spawnSync([shell, ...cleanArgs, '-c', namerefStartup]).exitCode === 0
  test.skipIf(!supportsNameref)(`.env replaces a reference without changing its target in ${shell}`, () => {
    const { input } = codeModeShellInput({
      dollar: true,
      command: 'printf "%s/%s\n" "$FIXTURE_REF" "$TARGET"',
      env: { FIXTURE_REF: 'literal' },
    })
    const actual = Bun.spawnSync([shell, ...cleanArgs, '-c', namerefStartup + input.command])
    expect(actual.exitCode).toBe(0)
    expect(actual.stdout.toString()).toBe('literal/unchanged\n')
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
