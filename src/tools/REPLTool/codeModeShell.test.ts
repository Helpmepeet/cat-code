import { expect, test } from 'bun:test'
import { buildCodeModeShellCommand } from './codeModeShell.js'

test.each([
  { literals: ['printf %s path\\\n', ''], message: 'separate argument' },
  { literals: ['printf %s ', '<\\\n-> /dev/null'], message: 'line continuation may join' },
  { literals: ['printf %s \\ ', ''], message: 'separate argument' },
  { literals: ['printf %s \\', ''], message: 'backslash touches' },
  { literals: ['printf %s ', '\\\nsuffix'], message: 'separate argument' },
  { literals: ['printf %s "$LIST[1]" ', ''], message: 'simple named shell variable' },
  { literals: ['printf %s "$HOME:h" ', ''], message: 'simple named shell variable' },
  { literals: ['printf %s ', '; printf %s $(pwd)'], message: 'substitution' },
  { literals: ['printf %s ', ' <(printf text)'], message: 'process substitution' },
  { literals: ['printf %s ', '; printf "%s'], message: 'unterminated quote' },
])('sh rejects an unverified shell boundary: $literals', ({ literals, message }) => {
  expect(() => buildCodeModeShellCommand({ literals: [...literals], values: ['fixture'] })).toThrow(message)
})

test('literal sh templates do not need argument-position preflight', () => {
  const literal = "for x in a b; do\n  cat <<'END'\n  $x\nEND\ndone"
  expect(buildCodeModeShellCommand({ literals: [literal], values: [] })).toBe(literal)
})

for (const shell of ['/bin/bash', '/bin/zsh']) {
  if (!Bun.file(shell).size) continue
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
