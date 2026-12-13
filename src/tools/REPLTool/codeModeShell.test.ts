import { expect, test } from 'bun:test'
import { lstatSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildCodeModeShellCommand, codeModeShellInput } from './codeModeShell.js'
import { ShellSpillStore } from './codeModeShellResult.js'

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

test('a diagnostic identifies the active tag and offers its actual recovery syntax', () => {
  for (const dollar of [false, true]) {
    const tag = dollar ? '$' : 'sh'
    for (const prefix of ['cat # ', 'cat "', 'cat \\', '']) {
      expect(() => buildCodeModeShellCommand({ dollar, literals: [prefix, ''], values: ['file'] })).toThrow(tag)
    }
    expect(() => buildCodeModeShellCommand({ dollar, literals: ['NAME=', ' printenv NAME'], values: ['item'] }))
      .toThrow(dollar ? '.env(' : 'assignment')
  }
})

test('a later interpolation still requires a check even after a complete command', () => {
  for (const dollar of [false, true]) {
    expect(() => buildCodeModeShellCommand({
      dollar, literals: ['echo ', '; echo "$(printf %s ', ')"'], values: ['ok', 'unsafe'],
    })).toThrow('substitution')
  }
})

test.each([
  { literals: ['cat << ', ''], value: 'EOF', message: 'heredoc' },
  { literals: ['cat <<< ', ''], value: 'data', message: 'here-string' },
  { literals: ['cat <& ', ''], value: 0, message: 'descriptor' },
  { literals: ['printf x 2>&', ''], value: 1, message: 'descriptor' },
  { literals: ['printf x > ', ''], value: ['a', 'b'], message: 'one path' },
  { literals: ['printf x > ', ''], value: ['a'], message: 'one path' },
  { literals: ['printf x > ', ''], value: '', message: 'nonempty path' },
  { literals: ['printf x > prefix-', ''], value: 'a', message: 'separate word' },
  { literals: ['printf x > ', '.txt'], value: 'a', message: 'separate word' },
  { literals: ['printf x > ', '*'], value: 'a', message: 'separate word' },
  { literals: ['printf x > ', '\\\n.txt'], value: 'a', message: 'separate word' },
  { literals: ['printf x > ', ' > ;'], value: 'a', message: 'redirection a target' },
  { literals: ['printf x > ', ' "'], value: 'a', message: 'unterminated quote' },
  { literals: ['cat <', ' <(printf data)'], value: 'a', message: 'process substitution' },
  { literals: ['cat < \\', ''], value: 'a', message: 'backslash touches' },
])('$ rejects unverified redirection syntax: $literals', ({ literals, value, message }) => {
  const target = typeof value === 'object' ? [...value] : value
  expect(() => buildCodeModeShellCommand({ dollar: true, literals: [...literals], values: [target] })).toThrow(message)
})

test('sh still refuses an interpolated redirection target', () => {
  expect(() => buildCodeModeShellCommand({ literals: ['cat < ', ''], values: ['a'] }))
    .toThrow('cannot be a redirection target')
})

test.each([
  { literals: ['echo $(', ')'], values: ['fixture'], message: 'substitution' },
  { literals: ['echo <(', ')'], values: ['fixture'], message: 'process substitution' },
  { literals: ['(( 1 + ', ' ))'], values: [2], message: 'arithmetic' },
  { literals: ['(\\\n( 1 + ', ' ))'], values: [2], message: 'line continuation' },
  { literals: ['x=(', ')'], values: ['fixture'], message: 'arrays' },
  { literals: ['echo (', ')'], values: ['fixture'], message: 'parenthesis' },
  { literals: ['(printf %s ', ') ', ''], values: ['first', 'second'], message: 'after a subshell' },
  { literals: ['(printf %s ', '; true'], values: ['fixture'], message: 'Close the subshell' },
  { literals: ['(printf %s ', ') > ;'], values: ['fixture'], message: 'redirection a target' },
  { literals: ['(printf %s ', ')suffix; true'], values: ['fixture'], message: 'after a subshell' },
  { literals: ['(printf %s ', ') (true)'], values: ['fixture'], message: 'parenthesis syntax' },
  { literals: ['(if true; then printf %s ', '; fi)'], values: ['fixture'], message: 'shell control flow' },
])('$ rejects ambiguous or malformed parenthesis syntax: $literals', ({ literals, values, message }) => {
  expect(() => buildCodeModeShellCommand({ dollar: true, literals: [...literals], values: [...values] })).toThrow(message)
})

test('sh still refuses an interpolation inside a subshell group', () => {
  expect(() => buildCodeModeShellCommand({ literals: ['(printf %s ', ')'], values: ['a'] }))
    .toThrow('parenthesis syntax')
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
  test(`$ permits bare arguments in simple subshells with ${shell}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'code-mode-group-'))
    try {
      const command = buildCodeModeShellCommand({
        dollar: true,
        literals: ['(printf %s ', '; (printf %s ', ')) > ', ' && cat < ', ''],
        values: ["a 'literal; $(printf harmless)", '+next', 'subshell file', 'subshell file'],
      })
      const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
      const actual = Bun.spawnSync([shell, ...cleanArgs, '-c', command], { cwd })
      expect(actual.stderr.toString()).toBe('')
      expect(actual.exitCode).toBe(0)
      expect(actual.stdout.toString()).toBe("a 'literal; $(printf harmless)+next")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
  test(`$ redirects to one literal path with ${shell}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'code-mode-redirect-'))
    try {
      const input = "-in '$(printf harmless);[]*\nfile"
      const output = "-out '$(printf harmless);[]*\nfile"
      writeFileSync(join(cwd, input), 'original')
      const command = buildCodeModeShellCommand({
        dollar: true,
        literals: ['cat <', ' > ', '; printf %s ', ' >>', '; cat < ', ' | tr a-z A-Z'],
        values: [input, output, '+next', output, output],
      })
      const cleanArgs = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc']
      const actual = Bun.spawnSync([shell, ...cleanArgs, '-c', command], { cwd })
      expect(actual.stderr.toString()).toBe('')
      expect(actual.exitCode).toBe(0)
      expect(actual.stdout.toString()).toBe('ORIGINAL+NEXT')
      expect(readFileSync(join(cwd, output), 'utf8')).toBe('original+next')
      const extra = buildCodeModeShellCommand({
        dollar: true,
        literals: ['cat <> ', ' 1>|', '; printf %s redirected 2>', '; printf %s combined &>', ''],
        values: [input, output, 'stderr file', 'combined file'],
      })
      const extraActual = Bun.spawnSync([shell, ...cleanArgs, '-c', extra], { cwd })
      expect(extraActual.stderr.toString()).toBe('')
      expect(extraActual.exitCode).toBe(0)
      expect(extraActual.stdout.toString()).toBe('redirected')
      expect(readFileSync(join(cwd, output), 'utf8')).toBe('original')
      expect(readFileSync(join(cwd, 'stderr file'), 'utf8')).toBe('')
      expect(readFileSync(join(cwd, 'combined file'), 'utf8')).toBe('combined')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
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

test('saved readers expire oldest first by size and return their allowance on revocation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'range-eviction-'))
  const store = new ShellSpillStore()
  const savedBytes = 64 * 1024 * 1024
  const retain = (id: string) => {
    const path = join(dir, id)
    writeFileSync(path, 'head')
    truncateSync(path, savedBytes)
    const spill = { path, stat: lstatSync(path, { bigint: true }), complete: true }
    const token = store.remember(spill, savedBytes, () => true, id)
    store.allowReuse(id)
    return token
  }
  const read = (token: string) => store.readRange({ token, maxBytes: 4 }, 'later', new AbortController().signal, () => true)
  try {
    const first = retain('first')
    const second = retain('second')
    for (let i = 0; i < 14; i++) retain('other-' + i)
    expect(await read(first)).toEqual({ text: 'head', nextOffset: 4 })
    retain('overflow')
    await expect(read(first)).rejects.toThrow('no longer available')
    expect(lstatSync(join(dir, 'first')).size).toBe(savedBytes)
    store.forgetCell('overflow')
    retain('replacement')
    expect(await read(second)).toEqual({ text: 'head', nextOffset: 4 })
    store.clear()
    await expect(read(second)).rejects.toThrow('no longer available')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
