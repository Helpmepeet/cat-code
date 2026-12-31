import { describe, expect, test } from 'bun:test'
import { shellLooks, shellTokens, shellVerdict, shortShellCommand } from './focusedShell.js'

const looks = (command: string, output: string | null = null) =>
  shellLooks(command, output)?.map(({ verb, target, where, range }) => [verb, target, ...(where.length ? [where.join(' ')] : []), ...(range ? [range] : [])]) ?? null

describe('reading and searching', () => {
  test('names files with their line ranges, and searches with their pattern', () => {
    expect(looks("sed -n '10,40p' src/a.ts; cat b.md c.md | head -20")).toEqual([['Read', 'src/a.ts', '10–40'], ['Read', 'b.md'], ['Read', 'c.md']])
    expect(looks("nl -ba src/a.ts | sed -n '5,9p'")).toEqual([['Read', 'src/a.ts', '5–9']])
    expect(looks("sed -n '1,8p;20,30p' a.ts")).toEqual([['Read', 'a.ts', '1–8, 20–30']])
    expect(looks("cd /repo && rg -n -m 7 'error|fail' src app --glob '*.ts' | head")).toEqual([['Searched', 'error|fail', 'src app']])
    expect(looks("git grep -n 'x' -- app src | head")).toEqual([['Searched', 'x', 'app src']])
    expect(looks('/bin/ls -la app; find . -name "*.html"; rg --files src')).toEqual([['Listed', 'app'], ['Listed', '.'], ['Listed', 'src']])
  })

  test('anything that changes, runs or cannot be followed stays a command', () => {
    for (const command of [
      'bun test ./a.test.ts', "sed -i '' 's/a/b/' a.ts", 'cat a > b', "cat > a.ts <<'E'\nx\nE", 'rg x $(cat list)', 'for f in a b; do cat $f; done',
      'find . -delete', 'rg -l x | xargs rm', 'cat a.ts; rm a.ts', 'cat a.ts &', 'echo done', '(cat a)',
    ]) expect(looks(command)).toBeNull()
  })

  test('each part gets its own output only when the record settles where it ends', () => {
    expect(shellLooks("sed -n '3,4p' a.ts; sed -n '9p' b.ts", 'three\nfour\nnine\n')!.map(look => look.output)).toEqual(['3\tthree\n4\tfour', '9\tnine'])
    expect(shellLooks("sed -n '3,4p' a.ts; rg -n nine b.ts", 'three\nfour\n9:nine')!.map(look => look.output)).toEqual(['3\tthree\n4\tfour', '9:nine'])
    // The first range ran past the end of its file, so the boundary is unknown.
    expect(shellLooks("sed -n '3,9p' a.ts; sed -n '9p' b.ts", 'three\nnine')!.map(look => look.output)).toEqual([null, null])
    expect(shellLooks("sed -n '3,4p' a.ts; rg -n nine b.ts", 'only\n9:nine\n10:nine')!.map(look => look.output)).toEqual([null, null])
  })
})

test('a command reads as typed, without its folder change and plumbing', () => {
  expect(shortShellCommand("cd -- '/repo' || exit $?\nbun test ./a.test.ts 2>&1 | tail -5")).toBe('bun test ./a.test.ts')
  expect(shortShellCommand('bun run lint 2>&1 | tail -15; echo EXIT=$?')).toBe('bun run lint')
  expect(shortShellCommand('bun test a | rg fail | head -3')).toBe('bun test a | rg fail')
  expect(shortShellCommand('cd /repo')).toBe('cd /repo')
})

describe('outcomes', () => {
  const verdict = (command: string, content = '', isError = false) => {
    const { tone, text } = shellVerdict(command, { content, isError })
    return [tone, text]
  }
  test('an exit status that speaks for the work is trusted', () => {
    expect(verdict('bun run build')).toEqual(['good', null])
    expect(verdict('git add a && git commit -m x')).toEqual(['good', null])
    expect(verdict('bun run build', 'boom', true)).toEqual(['bad', 'Failed'])
    expect(verdict('bun run lint; echo EXIT=$?', 'EXIT=0')).toEqual(['good', null])
  })
  test('a pipe or a later command can hide a failure, so only evidence earns a mark', () => {
    expect(verdict('bun run typecheck 2>&1 | tail -5', 'ok')).toEqual([null, null])
    expect(verdict('bun run build; rm -f tmp')).toEqual([null, null])
    expect(verdict('set -o pipefail; bun run build | tail -5')).toEqual(['good', null])
    expect(verdict('bun test a | tail -5', ' 45 pass\n 1 fail\nRan 46 tests')).toEqual(['bad', '1 of 46 failed'])
    expect(verdict('bun test a | rg fail', '(fail) the drawer opens [1ms]')).toEqual(['bad', 'Failed'])
    expect(verdict('tsc | tail -5', "a.ts(1,2): error TS2304: Cannot find name 'x'.")).toEqual(['bad', 'Failed'])
  })
  test('counts come from the summary lines of common test runners', () => {
    expect(verdict('bun run --cwd app test', ' 8703 pass\n 18 skip\n 7 fail', true)).toEqual(['bad', '7 of 8,728 failed'])
    expect(verdict('node --test a.mjs', 'ℹ pass 12\nℹ fail 0')).toEqual(['good', '12 passed'])
    expect(verdict('pytest', '===== 3 failed, 10 passed in 1.24s =====', true)).toEqual(['bad', '3 of 13 failed'])
    expect(verdict('npx vitest run', '      Tests  11 passed (11)')).toEqual(['good', '11 passed'])
    expect(verdict('cargo test', 'test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured')).toEqual(['good', '4 passed'])
    // A commit message is not a test run.
    expect(verdict('git show', ' 3 fail')).toEqual(['good', null])
  })
})

test('a tick needs proof that nothing in the command failed', () => {
  const verdict = (command: string, content = '') => { const { tone, text } = shellVerdict(command, { content, isError: false }); return [tone, text] }
  // A test run that failed but exited 0.
  expect(verdict('bun test a', ' 1 pass\n 11 fail\nRan 12 tests')).toEqual(['bad', '11 of 12 failed'])
  for (const command of ['build && echo OK || echo FAILED', 'build && ls dist; ls src', 'cat x | python y | tail', 'set -o pipefail; build | tail; other | tail', 'build; echo $?'])
    expect(verdict(command, command.endsWith('$?') ? '130' : 'x')).toEqual([null, null])
  expect(verdict('build; echo $?', '0')).toEqual(['good', null])
  expect(verdict('set -euo pipefail; build | tail; other | tail', 'x')).toEqual(['good', null])
  // Suites that never ran are not in the passed count.
  expect(verdict('bun test a | tail', ' 12 pass\n 0 fail\n 1 error')).toEqual(['bad', 'Failed'])
  expect(verdict('pytest | tail', '=== 3 passed, 1 error in 1.0s ===')).toEqual(['bad', 'Failed'])
  expect(verdict('npx vitest run | tail', ' Test Files  1 failed | 2 passed (3)\n      Tests  11 passed (11)')).toEqual(['bad', 'Failed'])
  // The tests passed, but the commit after them is not known to have.
  expect(verdict('bun test a; git commit -m x; echo done', ' 3 pass\n 0 fail\nfatal: no')).toEqual([null, '3 passed'])
  expect(verdict('bun test a | rg pass', ' 3 pass')).toEqual([null, '3 passed'])
  expect(verdict('rg x missing; git diff', 'rg: missing: No such file or directory (os error 2)')).toEqual([null, null])
})

test('a search is named by its pattern, whatever options come before it', () => {
  const named = (command: string) => shellLooks(command, null)?.map(look => [look.target, look.where])
  expect(named('grep -r foo src')).toEqual([['foo', ['src']]])
  expect(named('rg -nA 3 foo src')).toEqual([['foo', ['src']]])
  expect(named('grep -rne foo src')).toEqual([['foo', ['src']]])
  expect(named("rg -r '$1' foo src")).toEqual([['foo', ['src']]])
})

test('matches never pass for the lines of a file shorter than its range', () => {
  const short = Array.from({ length: 30 }, (_, index) => 'text ' + index), hits = Array.from({ length: 30 }, (_, index) => 'src/a.ts:' + (index + 1) + ':foo')
  const outputs = (command: string, lines: string[]) => shellLooks(command, lines.join('\n'))?.map(look => look.output)
  expect(outputs("sed -n '1,50p' short.ts; rg -n foo src", [...short, ...hits])).toEqual([null, null])
  expect(outputs("sed -n '1,50p' short.ts; echo ---; rg -n foo src", [...short, '---', ...hits])).toEqual([null, null])
  expect(outputs("sed -n '1,30p' short.ts; echo ---; rg -n foo src", [...short, '---', ...hits])?.[1]).toBe(hits.join('\n'))
})

test('words are coloured by what they are and lose no text', () => {
  const command = "FOO=1 bun test --watch './a b.ts' src/a.ts 2>&1 | tail -5"
  const tokens = shellTokens(command)
  expect(tokens.map(token => token.text).join('')).toBe(command)
  expect(tokens.filter(token => token.kind).map(token => [token.kind, token.text])).toEqual([
    ['variable', 'FOO=1'], ['program', 'bun'], ['flag', '--watch'], ['string', "'./a b.ts'"], ['path', 'src/a.ts'], ['operator', '2>&1'], ['operator', '|'], ['program', 'tail'], ['flag', '-5'],
  ])
})
