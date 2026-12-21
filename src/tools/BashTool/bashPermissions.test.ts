import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import { feature } from 'bun:bundle'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolPermissionContext, ToolUseContext } from '../../Tool.js'
import { getCwdState, getOriginalCwd, setCwdState, setOriginalCwd } from '../../bootstrap/state.js'
import {
  ensureParserInitialized,
  getParserModule,
} from '../../utils/bash/bashParser.js'
import * as actualParser from '../../utils/bash/parser.js'
import { bashToolHasPermission } from './bashPermissions.js'
import { deleteSessionEnvVar, getSessionEnvVars, setSessionEnvVar } from '../../utils/sessionEnvVars.js'
import { getDesktopShellLocale, installDesktopShellLocale } from '../../utils/shell/characterLocale.js'
import { bindAutoReadExecution, consumeAutoReadExecution, proveAutoReadOnly } from './autoReadOnly.js'
import { BashTool } from './BashTool.js'
import { checkReadOnlyConstraints } from './readOnlyValidation.js'

// parseCommandRaw is gated on feature('TREE_SITTER_BASH'), which compiles to
// false outside a built binary — under `bun test` every command would take the
// legacy shell-quote path and none of the AST decisions below would run. The
// shipped dev-full bundle compiles the flag in, so swap in the REAL tree-sitter
// parser (loaded directly, gate bypassed) to exercise the path that actually
// ships. Nothing else is stubbed.
beforeEach(async () => {
  await ensureParserInitialized()
  const parserModule = getParserModule()
  if (!parserModule) {
    throw new Error('tree-sitter bash parser failed to load')
  }
  await mock.module('src/utils/bash/parser.js', () => ({
    ...actualParser,
    parseCommandRaw: async (command: string) =>
      command && !legacyParse ? parserModule.parse(command) : null,
  }))
})

// filesystem.ts reads MACRO.VERSION when it builds the bundled-skills root,
// and that global only exists in a built bundle.
beforeAll(() => {
  ;(
    globalThis as typeof globalThis & { MACRO?: { VERSION: string } }
  ).MACRO ??= { VERSION: 'test-version' }
})

// Dev builds run tree-sitter in shadow mode, so the legacy shell-quote path
// decides there. Tests that must hold on both paths flip this.
let legacyParse = false

function toolUseContext(
  allowRules: string[] = [],
  denyRules: string[] = [],
  askRules: string[] = [],
  mode: ToolPermissionContext['mode'] = 'default',
): ToolUseContext {
  const toolPermissionContext: ToolPermissionContext = {
    mode,
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: allowRules.length > 0 ? { localSettings: allowRules } : {},
    alwaysDenyRules: denyRules.length > 0 ? { localSettings: denyRules } : {},
    alwaysAskRules: askRules.length > 0 ? { localSettings: askRules } : {},
    isBypassPermissionsModeAvailable: false,
  }
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext }),
    setAppState: () => {},
    options: { tools: [] },
    messages: [],
  } as unknown as ToolUseContext
}

async function decide(command: string, allowRules: string[] = []) {
  return await bashToolHasPermission({ command }, toolUseContext(allowRules))
}

if (feature('TRANSCRIPT_CLASSIFIER')) {
  test.skipIf(process.platform !== 'darwin')('verified reads honor the effective character locale and recheck it before release', () => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'cat-auto-locale-')))
    const previousCwd = getCwdState()
    const previousOriginalCwd = getOriginalCwd()
    const keys = ['LANG', 'LC_ALL', 'LC_CTYPE']
    const previous = keys.map(key => getSessionEnvVars().get(key))
    const previousEnv = keys.map(key => process.env[key])
    const previousDesktopLocale = getDesktopShellLocale()
    const command = 'cat ./{one,two} | cut -c1'
    const attempt = { mode: 'experimental', id: 'locale-read', recordAllowedOutsideRead() {} } as NonNullable<ToolUseContext['contextualAutoAttempt']>
    const context = { ...toolUseContext([], [], [], 'auto'), toolUseId: attempt.id, contextualAutoAttempt: attempt }
    const policy = context.getAppState().toolPermissionContext
    const prove = () => proveAutoReadOnly(command, policy, () => false, attempt)
    const runVerified = () => {
      const proof = prove()
      if (!proof?.execution) throw new Error('Expected a verified read')
      bindAutoReadExecution(proof.decision, { command }, context, attempt)
      const read = consumeAutoReadExecution(context)
      if (!read) throw new Error('Verified read was not bound')
      const result = Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', read.command], { cwd: read.cwd, env: read.env })
      expect(result.exitCode).toBe(0)
      return Buffer.from(result.stdout)
    }
    try {
      writeFileSync(join(workspace, 'one'), 'กขค\n')
      writeFileSync(join(workspace, 'two'), 'ขคก\n')
      setCwdState(workspace)
      setOriginalCwd(workspace)
      setSessionEnvVar('LC_ALL', '')
      setSessionEnvVar('LC_CTYPE', '')
      setSessionEnvVar('LANG', 'en_US.UTF-8')
      expect(runVerified()).toEqual(Buffer.from('ก\nข\n'))

      const pending = prove()
      if (!pending?.execution) throw new Error('Expected a UTF-8 proof')
      setSessionEnvVar('LC_ALL', 'C')
      expect(() => bindAutoReadExecution(pending.decision, { command }, context, attempt)).toThrow('verified read no longer matches')
      expect(runVerified()).toEqual(Buffer.from([0xe0, 0x0a, 0xe0, 0x0a]))

      setSessionEnvVar('LC_ALL', 'unsupported_catcode_fixture')
      expect(prove()).toBeUndefined()

      keys.forEach(key => { deleteSessionEnvVar(key); delete process.env[key] })
      process.env.LANG = 'en_US.UTF-8'
      installDesktopShellLocale({ startup: { LC_ALL: 'C' }, fallback: { LANG: 'en_US.UTF-8' } })
      expect(runVerified()).toEqual(Buffer.from([0xe0, 0x0a, 0xe0, 0x0a]))
      setSessionEnvVar('LC_ALL', 'en_US.UTF-8')
      expect(prove()).toBeUndefined()
      deleteSessionEnvVar('LC_ALL')
      delete process.env.LANG
      installDesktopShellLocale({ startup: { LC_ALL: 'en_US.UTF-8 ' }, fallback: { LANG: 'en_US.UTF-8' } })
      expect(prove()).toBeUndefined()
    } finally {
      installDesktopShellLocale(previousDesktopLocale)
      keys.forEach((key, index) => {
        const envValue = previousEnv[index]
        if (envValue === undefined) delete process.env[key]
        else process.env[key] = envValue
        const value = previous[index]
        if (value === undefined) deleteSessionEnvVar(key)
        else setSessionEnvVar(key, value)
      })
      setCwdState(previousCwd)
      setOriginalCwd(previousOriginalCwd)
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test.each([
    ['deny', 'Bash(cat src/Tool.ts src/context.ts)'],
    ['ask', 'Bash(cat src/Tool.ts src/context.ts)'],
    ['deny', 'Read(./src/context.ts)'],
    ['ask', 'Read(./src/context.ts)'],
  ] as const)('a new %s rule %s blocks a previously verified read at dispatch', async (behavior, rule) => {
    const input = { command: 'cat src/{Tool.ts,context.ts}' }
    const attempt = {
      mode: 'experimental', id: 'contextual-read', recordAllowedOutsideRead() {},
    } as NonNullable<ToolUseContext['contextualAutoAttempt']>
    const original = toolUseContext([], [], [], 'auto').getAppState()
    let state = original
    const context = {
      ...toolUseContext(),
      toolUseId: attempt.id,
      contextualAutoAttempt: attempt,
      getAppState: () => state,
    }
    const decision = await bashToolHasPermission(input, context)
    if (decision.behavior !== 'allow') throw new Error('Expected the initial Bash read proof to succeed')

    state = toolUseContext([], behavior === 'deny' ? [rule] : [], behavior === 'ask' ? [rule] : [], 'auto').getAppState()
    expect(() => bindAutoReadExecution(decision, input, context, attempt)).toThrow('verified read no longer matches')
  })

  test('verified reads re-resolve a directory symlink at dispatch', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cat-auto-link-')))
    const previousCwd = getCwdState()
    const previousOriginalCwd = getOriginalCwd()
    try {
      setCwdState(root)
      setOriginalCwd(root)
      for (const directory of ['public', 'private']) {
        mkdirSync(join(root, directory))
        writeFileSync(join(root, directory, 'sample.txt'), 'fixture')
      }
      const link = join(root, 'switchable')
      symlinkSync('public', link)
      const input = { command: "printf 'label'; rg -n fixture switchable/sample.txt" }
      const attempt = {
        mode: 'experimental', id: 'contextual-read', recordAllowedOutsideRead() {},
      } as NonNullable<ToolUseContext['contextualAutoAttempt']>
      const context = {
        ...toolUseContext([], ['Read(./private/sample.txt)'], [], 'auto'),
        toolUseId: attempt.id,
        contextualAutoAttempt: attempt,
      }
      const decision = await bashToolHasPermission(input, context)
      if (decision.behavior !== 'allow') throw new Error('Expected the initial symlink read to be allowed')
      expect(decision.decisionReason).toMatchObject({
        type: 'other', reason: 'Auto Mode verified a read-only Bash command',
      })

      rmSync(link)
      symlinkSync('private', link)
      expect(() => bindAutoReadExecution(decision, input, context, attempt)).toThrow('verified read no longer matches')
    } finally {
      setCwdState(previousCwd)
      setOriginalCwd(previousOriginalCwd)
      rmSync(root, { recursive: true, force: true })
    }
  })

  const auto = (command: string, deny: string[] = [], ask: string[] = []) =>
    bashToolHasPermission({ command }, {
      ...toolUseContext([], deny, ask, 'auto'),
      toolUseId: 'contextual-read',
      contextualAutoAttempt: {
        mode: 'experimental',
        id: 'contextual-read',
        recordAllowedOutsideRead() {},
      } as NonNullable<ToolUseContext['contextualAutoAttempt']>,
    })

  test('a different Bun on PATH cannot use the interpreter version proof', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cat-auto-bun-'))
    const previousPath = process.env.PATH
    try {
      writeFileSync(join(directory, 'bun'), '#!/bin/sh\nprintf "fixture bun\\n"\n', { mode: 0o755 })
      process.env.PATH = `${directory}:/usr/bin:/bin`
      expect((await auto('bun --version')).behavior).not.toBe('allow')
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      rmSync(directory, { recursive: true, force: true })
    }
  })

  for (const parser of ['tree-sitter', 'legacy'] as const) {
    describe(`Auto Bash reads (${parser})`, () => {
      beforeEach(() => { legacyParse = parser === 'legacy' })
      afterEach(() => { legacyParse = false })

      for (const command of [
        "printf '== files ==\\n'",
        'printf label',
        'git --version',
        'git version',
        "printf '== files == '; ls src",
        "cat src/{Tool.ts,context.ts}",
        "sed -n '1,5p' 'src/jobs.$jobId.tsx'",
        '/bin/echo label',
      ]) {
        test(command, async () => {
          const input = { command }
          expect((await auto(command)).behavior).toBe('allow')
          expect((await bashToolHasPermission(input, toolUseContext([], [], [], 'auto'))).behavior).not.toBe('allow')
          expect((await decide(command)).behavior).not.toBe('allow')
          expect(BashTool.isReadOnly(input)).toBe(false)
          expect(BashTool.isConcurrencySafe(input)).toBe(false)
          expect(checkReadOnlyConstraints(input, false).behavior).not.toBe('allow')
        })
      }

      test('a newly recognized read cannot unlock the acceptEdits fallback', async () => {
        const command = "printf 'x'; rm -rf logs"
        expect((await auto(command)).behavior).not.toBe('allow')
        const acceptEdits = toolUseContext([], [], [], 'acceptEdits')
        expect((await bashToolHasPermission({ command: 'rm -rf logs' }, acceptEdits)).behavior).toBe('allow')
        expect((await bashToolHasPermission({ command }, acceptEdits)).behavior).not.toBe('allow')
      })

      test('original command rules still apply to newly recognized forms', async () => {
        expect((await auto("printf 'x'; /bin/echo y", ['Bash(echo:*)'])).behavior).not.toBe('allow')
        expect((await auto("printf 'x'; cat src/{Tool.ts,context.ts}", [], ['Bash(cat:*)'])).behavior).toBe('ask')
        expect((await auto('/bin/echo y', ['Bash(/bin/echo:*)'])).behavior).toBe('deny')
      })

      test('each brace choice and the unexpanded spelling keep their path checks', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'cat-auto-paths-')))
        const workspace = join(root, 'workspace')
        const previousCwd = getCwdState()
        const previousOriginalCwd = getOriginalCwd()
        try {
          mkdirSync(workspace)
          writeFileSync(join(workspace, 'okay'), 'fixture')
          writeFileSync(join(workspace, 'credentials.txt'), 'fixture')
          writeFileSync(join(workspace, '.env'), 'synthetic')
          writeFileSync(join(root, 'outside'), 'fixture')
          symlinkSync(join(root, 'outside'), join(workspace, 'outside-link'))
          symlinkSync('credentials.txt', join(workspace, 'credential-link'))
          symlinkSync(join(root, 'outside'), join(workspace, '{okay,other}'))
          setCwdState(workspace)
          setOriginalCwd(workspace)
          expect((await auto('cat ./{okay,missing}')).behavior).toBe('allow')
          for (const command of [
            'cat ./{okay,outside-link}',
            'cat ./{okay,credential-link}',
            'cat ./{okay,other}',
            'cat {okay,-n}',
            "printf 'label'; cat .env",
            'cat ./*',
          ]) {
            expect({ command, behavior: (await auto(command)).behavior }).not.toEqual({ command, behavior: 'allow' })
          }
          expect((await auto('cat ./{okay,missing}', ['Read(./missing)'])).behavior).toBe('deny')
          expect((await auto('cat ./{okay,missing}', [], ['Read(./missing)'])).behavior).toBe('ask')
        } finally {
          setCwdState(previousCwd)
          setOriginalCwd(previousOriginalCwd)
          rmSync(root, { recursive: true, force: true })
        }
      })

      test('verified ripgrep reads honor descendant rules and credential paths', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'cat-auto-rg-')))
        const previousCwd = getCwdState()
        const previousOriginalCwd = getOriginalCwd()
        try {
          expect(Bun.spawnSync(['/usr/bin/git', 'init', '-q', '--template=', root], {
            env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
          }).exitCode).toBe(0)
          const src = join(root, 'src')
          mkdirSync(src)
          writeFileSync(join(src, 'a.txt'), 'fixture')
          setCwdState(root)
          setOriginalCwd(root)
          const command = "printf 'label'; rg -n 'fixture' src | head -10"
          expect((await auto(command)).behavior).toBe('allow')
          expect((await auto(command, ['Read(./src/a.txt)'])).behavior).toBe('deny')
          expect((await auto(command, [], ['Read(./src/a.txt)'])).behavior).toBe('ask')
          writeFileSync(join(src, '.credentials.txt'), 'synthetic')
          writeFileSync(join(src, 'ignored-credentials.txt'), 'synthetic')
          writeFileSync(join(src, '.gitignore'), 'ignored-credentials.txt\n')
          expect((await auto(command)).behavior).toBe('allow')
          for (const flags of ['--hidden', '--no-ignore', '-u', '-uu', '-uuu']) {
            expect((await auto(command.replace('rg -n', `rg -n ${flags}`))).behavior).not.toBe('allow')
          }
          writeFileSync(join(root, 'credentials.txt'), 'synthetic')
          symlinkSync('../credentials.txt', join(src, 'linked.txt'))
          expect((await auto("printf 'label'; rg -n fixture src/linked.txt | head -10")).behavior).not.toBe('allow')
          writeFileSync(join(src, "quoted.txt'"), 'fixture')
          expect((await auto(command)).behavior).toBe('allow')
          symlinkSync('../credentials.txt', join(src, 'quoted.txt'))
          expect((await auto(command)).behavior).not.toBe('allow')
          rmSync(join(src, 'quoted.txt'))
          writeFileSync(join(src, 'visible-credentials.txt'), 'synthetic')
          expect((await auto(command)).behavior).not.toBe('allow')
        } finally {
          setCwdState(previousCwd)
          setOriginalCwd(previousOriginalCwd)
          rmSync(root, { recursive: true, force: true })
        }
      })

      test('the verified route accepts ordinary Git reads and file inspection in a simple repository', async () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'cat-auto-git-')))
        const previousCwd = getCwdState()
        const previousOriginalCwd = getOriginalCwd()
        try {
          expect(Bun.spawnSync(['/usr/bin/git', 'init', '-q', '--template=', root], {
            env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
          }).exitCode).toBe(0)
          setCwdState(root)
          setOriginalCwd(root)
          writeFileSync(join(root, 'fixture.txt'), 'fixture')
          for (const subcommand of ['status --short --branch', 'log -10 --oneline', 'show --stat HEAD',
            'grep -n fixture -- fixture.txt', 'diff -- fixture.txt', 'ls-files -- fixture.txt']) {
            expect((await auto(`printf 'label'; git ${subcommand}`)).behavior).toBe('allow')
          }
          expect((await auto("printf 'label'; file -b fixture.txt")).behavior).toBe('allow')
          for (const flag of ['-z', '-p', '-m fixture.txt', '-f fixture.txt', '-s']) {
            expect((await auto(`printf 'label'; file ${flag} fixture.txt`)).behavior).not.toBe('allow')
          }
          expect((await auto("printf 'label'; file fixture.txt", ['Read(./fixture.txt)'])).behavior).toBe('deny')
          expect((await auto("printf 'label'; git diff -- fixture.txt", ['Read(./fixture.txt)'])).behavior).toBe('deny')
          expect((await auto("printf 'label'; git log --format='%G?'")).behavior).not.toBe('allow')
          appendFileSync(join(root, '.git', 'config'), '\n[include]\n\tpath = untrusted.config\n')
          expect((await auto("printf 'label'; git status --short")).behavior).not.toBe('allow')
        } finally {
          setCwdState(previousCwd)
          setOriginalCwd(previousOriginalCwd)
          rmSync(root, { recursive: true, force: true })
        }
      })

      test('dangerous syntax and options stay on the approval path', async () => {
        for (const command of [
          'printf %n assigned',
          'printf {one,two}',
          'printf $NAME',
          'git --version --help',
          "printf '%n' 'a[`echo marker`]'",
          "printf '%n' assigned",
          "printf -v NAME 'label'",
          "printf '\\045n' 'a[`echo marker`]'",
          "printf 'label%percent'",
          "printf 'label' > marker",
          "printf 'label'; cat <(echo marker)",
          "printf 'label'; cat $'src/context.ts'",
          "cat src/*(e:'echo marker':)",
          'cat src/*(#qe:echo marker:)',
          'rg -n pattern --*',
          'cat src/{Tool.ts,../../outside}',
          "printf 'label'; git diff -U1 --output=marker",
          "printf 'label'; git status --short -uno",
          "printf 'label'; git diff -U1 -- src/context.ts",
          'git ls-tree -r --name-only HEAD -- src',
          "printf 'label' | git hash-object --stdin",
          "printf 'label' | git hash-object --stdin -w",
          "printf 'label' | git hash-object --stdin --path=src/context.ts",
          "printf 'label'; sed -n '1w marker' src/context.ts",
          "printf 'label'; rg -n --pre=sh pattern src",
          "printf 'label'; grep -f /etc/hosts src/context.ts",
          'cat "src/$NAME"',
          "printf 'label'; awk '{print $1}' src/context.ts",
          "printf 'label'; for x in src; do ls; done",
          'cat "$(echo marker)"',
        ]) {
          expect({ command, behavior: (await auto(command)).behavior }).not.toEqual({
            command, behavior: 'allow',
          })
        }
      })
    })
  }

  for (const shell of ['/bin/bash', '/bin/zsh']) {
    test.skipIf(process.platform !== 'darwin')(`literal labels and braces agree with ${shell}`, () => {
      const root = mkdtempSync(join(tmpdir(), 'cat-auto-shell-'))
      try {
        writeFileSync(join(root, 'one'), 'one\n')
        writeFileSync(join(root, 'two'), 'two\n')
        writeFileSync(join(root, 'jobs.$jobId.tsx'), 'three\n')
        const options = { cwd: root, env: { HOME: root, PATH: '/usr/bin:/bin', LC_ALL: 'C' } }
        const flags = shell.endsWith('bash') ? ['--noprofile', '--norc'] : ['-f']
        const read = Bun.spawnSync([shell, ...flags, '-c', "printf 'label\\n'; cat ./{one,two} 'jobs.$jobId.tsx'"], options)
        expect(read.exitCode).toBe(0)
        expect(read.stdout.toString()).toBe('label\none\ntwo\nthree\n')
        const assignment = Bun.spawnSync([shell, ...flags, '-c', "printf '%n' assigned; test \"$assigned\" = 0"], options)
        expect(assignment.exitCode).toBe(0)
        Bun.spawnSync([shell, ...flags, '-c', "typeset -a a; printf '%n' 'a[`printf marker > printf-marker; echo 1`]'"], options)
        Bun.spawnSync([shell, ...flags, '-c', "cat ./*(e:'printf marker > glob-marker':)"], options)
        expect(existsSync(join(root, 'printf-marker'))).toBe(shell.endsWith('zsh'))
        expect(existsSync(join(root, 'glob-marker'))).toBe(shell.endsWith('zsh'))
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
}

// A command made only of assignments parses to zero commands. Both
// `.every(...)` allow-checks in bashToolHasPermission were then vacuously
// true and the injection re-check iterated the same empty array, so the
// command was allowed because nothing had been examined. That is correct for
// `FOO=bar` and catastrophic for a variable bash arithmetically evaluates:
// assigning to an integer-attributed name resolves bare identifiers and
// expands array subscripts, which runs command substitution. Verified live:
// `x='a[$(echo PWNED >&2)]'; OPTIND=x` prints PWNED under /bin/bash.
describe('bashToolHasPermission assignment-only commands', () => {
  test('a plain assignment is allowed with no prompt', async () => {
    const decision = await decide('FOO=bar')
    expect(decision.behavior).toBe('allow')
  })

  test('a plain assignment chained to a command is still allowed', async () => {
    const decision = await decide('FOO=bar && echo hi')
    expect(decision.behavior).toBe('allow')
  })

  test('assigning a bare identifier to an integer variable asks', async () => {
    // The bypass: no `$(` appears in the assignment that evaluates, so the
    // command_substitution walk never sees the payload.
    const decision = await decide("x='a[$(echo PWNED)]' && OPTIND=x")
    expect(decision.behavior).toBe('ask')
  })

  test('assigning an arithmetic expression to an integer variable asks', async () => {
    const decision = await decide('RANDOM=2+2')
    expect(decision.behavior).toBe('ask')
  })

  test('resetting getopts with an integer literal is still allowed', async () => {
    // The one RHS with nothing left to resolve. This is the case the fix must
    // not break, and the reason it is a value check rather than a name ban.
    const decision = await decide('OPTIND=1')
    expect(decision.behavior).toBe('allow')
  })

  test('an integer variable as a for-loop variable asks', async () => {
    // for_statement assigns the loop var directly, bypassing
    // walkVariableAssignment. Verified live: this prints under /bin/bash.
    const decision = await decide("for OPTIND in 'a[$(echo PWNED)]'; do :; done")
    expect(decision.behavior).toBe('ask')
  })
})

// The sibling of the above, with the damage one command later instead of in
// the assignment itself. A statement-level assignment is not pushed as a
// subcommand, so `PATH=/tmp/evil && git status` was permission-checked as a
// bare `git status`: the allow rule matched and `git` ran resolved out of an
// attacker-chosen directory, with no prompt. The env-PREFIX form
// (`PATH=/tmp/evil git status`) was already caught, which is what made the
// gap easy to miss. No cross-call shell persistence is needed — the hijack
// lands inside the single invocation.
describe('bashToolHasPermission lookup-altering assignments', () => {
  const ALLOW_GIT_STATUS = ['Bash(git status)']

  test('the allow rule alone still allows the bare command', async () => {
    // Baseline: every case below differs from this one only by the
    // assignment, so an `ask` there is the assignment being seen.
    const decision = await decide('git status', ALLOW_GIT_STATUS)
    expect(decision.behavior).toBe('allow')
  })

  test('PATH before && asks instead of riding the allow rule', async () => {
    const decision = await decide(
      'PATH=/tmp/evil && git status',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('leading whitespace does not hide a PATH assignment', async () => {
    const decision = await decide(
      '  PATH=/tmp/evil && git status',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('a lookup-altering assignment after ; asks', async () => {
    // `;` and `&&` are different separator tokens reaching the same branch.
    const decision = await decide('PATH=/tmp/evil; git status', ALLOW_GIT_STATUS)
    expect(decision.behavior).toBe('ask')
  })

  test('LD_PRELOAD before && asks', async () => {
    // Prefix family, not a listed name: the binary is the real one, the
    // attacker's code runs inside it.
    const decision = await decide(
      'LD_PRELOAD=/tmp/x.so && git status',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('DYLD_INSERT_LIBRARIES before && asks', async () => {
    const decision = await decide(
      'DYLD_INSERT_LIBRARIES=/tmp/x.dylib && git status',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('BASH_ENV before && asks', async () => {
    // Not covered by BINARY_HIJACK_VARS (/^(LD_|DYLD_|PATH$)/) — the startup
    // file bash sources for the next non-interactive shell.
    const decision = await decide(
      'BASH_ENV=/tmp/x && git status',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('the lowercase zsh alias of PATH asks', async () => {
    // zsh ties lowercase `path` to $PATH, and BashTool runs under the user's
    // default shell. A case-sensitive check would miss this entirely.
    const decision = await decide(
      'path=/tmp/evil && git status',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('export of a lookup-altering variable asks', async () => {
    // A declaration builtin reaches the same hijack by a different node
    // type: `Bash(export:*)` matched the export and `Bash(git status)`
    // matched the hijacked command, so both were allowed.
    const decision = await decide('export PATH=/tmp/evil && git status', [
      ...ALLOW_GIT_STATUS,
      'Bash(export:*)',
    ])
    expect(decision.behavior).toBe('ask')
  })

  test('the quoted export form asks', async () => {
    // `export "PATH=..."` arrives as one string token, so the
    // variable_assignment case never sees the name — it must be split out.
    const decision = await decide('export "PATH=/tmp/evil" && git status', [
      ...ALLOW_GIT_STATUS,
      'Bash(export:*)',
    ])
    expect(decision.behavior).toBe('ask')
  })

  test('a lookup-altering for-loop variable asks', async () => {
    // for_statement assigns the loop var directly, bypassing
    // walkVariableAssignment — the same second site 320c795d had to patch.
    const decision = await decide(
      'for PATH in /tmp/evil; do git status; done',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('ask')
  })

  test('a legitimate PATH prepend asks rather than being denied', async () => {
    // `PATH=/usr/local/bin:$PATH make` is a common, honest pattern. The
    // outcome must be a prompt, not a refusal — the guard cannot tell it
    // apart from the hijack, and does not try to.
    const decision = await decide('PATH=/usr/local/bin:$PATH make', [
      'Bash(make:*)',
    ])
    expect(decision.behavior).toBe('ask')
  })

  test('an ordinary assignment before && is still allowed', async () => {
    // The whole point of the statement-level branch: FOO is read by nothing
    // that decides what runs, so it stays inert and prompt-free.
    const decision = await decide('FOO=bar && git status', ALLOW_GIT_STATUS)
    expect(decision.behavior).toBe('allow')
  })

  test('exporting an ordinary variable is still allowed', async () => {
    const decision = await decide('export FOO=bar && git status', [
      ...ALLOW_GIT_STATUS,
      'Bash(export:*)',
    ])
    expect(decision.behavior).toBe('allow')
  })

  test('an ordinary for-loop variable is still allowed', async () => {
    const decision = await decide(
      'for f in a b; do git status; done',
      ALLOW_GIT_STATUS,
    )
    expect(decision.behavior).toBe('allow')
  })
})

// Agents call `/bin/ls` when a shell alias breaks `ls`, and the engine itself
// passes `git -c core.fsmonitor=false`. Both reached Auto review on every call
// while their plain forms were allowed outright.
for (const parser of ['tree-sitter', 'legacy'] as const) {
  describe(`bashToolHasPermission spelled-out read-only commands (${parser})`, () => {
    beforeEach(() => {
      legacyParse = parser === 'legacy'
    })
    afterEach(() => {
      legacyParse = false
    })

    test('a system-path read-only binary is allowed like its bare name', async () => {
      expect((await decide('/bin/ls -la src')).behavior).toBe('allow')
      expect(
        (await decide("/usr/bin/sed -n '1,5p' src/context.ts")).behavior,
      ).toBe('allow')
      expect((await decide('/bin/ls src | head -5')).behavior).toBe('allow')
      expect(
        (await decide('git status --short && /bin/ls docs')).behavior,
      ).toBe('allow')
    })

    test('a system-path binary still has its paths checked', async () => {
      expect((await decide('/bin/ls /etc')).behavior).toBe('ask')
      expect((await decide('/bin/cat /etc/hosts | head -1')).behavior).toBe(
        'ask',
      )
    })

    test('a system-path binary still meets deny rules for its bare name', async () => {
      const decision = await bashToolHasPermission(
        { command: '/bin/ls src' },
        toolUseContext([], ['Bash(ls:*)']),
      )
      expect(decision.behavior).toBe('deny')
    })

    test('a system-path binary still gets its own command checks', async () => {
      expect(
        (await decide("/usr/bin/sed -i '' 's/a/b/' src/context.ts")).behavior,
      ).not.toBe('allow')
    })

    for (const command of [
      '/bin/cat src/context.ts',
      'echo ok && /bin/cat src/context.ts',
      '/bin/cat src/context.ts | head -1',
    ]) {
      for (const rule of ['Bash(/bin/cat:*)', 'Bash(/bin/cat *)', 'Bash(cat:*)']) {
        test(`${rule} denies ${command} despite basename normalization`, async () => {
          const decision = await bashToolHasPermission(
            { command },
            toolUseContext(['Bash(cat:*)', 'Bash(echo:*)'], [rule]),
          )
          expect(decision.behavior).toBe('deny')
        })
      }
    }

    test('an absolute-path deny takes priority over a basename exact ask', async () => {
      const decision = await bashToolHasPermission(
        { command: 'echo ok && /bin/cat src/context.ts' },
        toolUseContext(
          [],
          ['Bash(/bin/cat:*)'],
          ['Bash(cat src/context.ts)'],
        ),
      )
      expect(decision.behavior).toBe('deny')
    })

    test('an absolute-path ask is retained despite basename allow', async () => {
      const decision = await bashToolHasPermission(
        { command: 'echo ok && /bin/cat src/context.ts' },
        toolUseContext(['Bash(cat:*)'], [], ['Bash(/bin/cat:*)']),
      )
      expect(decision.behavior).toBe('ask')
    })

    test('other locations and other binaries keep their full path', async () => {
      expect((await decide('/usr/local/bin/ls src')).behavior).not.toBe('allow')
      expect((await decide('/opt/homebrew/bin/cat src/context.ts')).behavior).not.toBe('allow')
      expect((await decide('/bin/rm -rf build')).behavior).not.toBe('allow')
      expect((await decide('/bin/lsx src')).behavior).not.toBe('allow')
    })

    test('disabling fsmonitor leaves a read-only git command allowed', async () => {
      expect(
        (await decide('git -c core.fsmonitor=false diff --check')).behavior,
      ).toBe('allow')
      expect(
        (await decide('git -c core.fsmonitor=false status --short')).behavior,
      ).toBe('allow')
    })

    test('any other git -c still needs review', async () => {
      for (const command of [
        'git -c core.fsmonitor=true diff --check',
        'git -c core.fsmonitor=/tmp/hook diff --check',
        'git -c core.fsmonitor=no diff --check',
        'git -c core.pager=evil diff',
        'git -c core.fsmonitor=false -c core.pager=evil diff',
        'git -c core.fsmonitor=false diff -c core.pager=evil',
        "git -c 'core.fsmonitor=false' -c diff.external=evil diff",
        'git -c core.fsmonitor=false push',
        'git -c core.fsmonitor=false commit -m x',
      ]) {
        expect({ command, behavior: (await decide(command)).behavior }).not.toEqual({
          command,
          behavior: 'allow',
        })
      }
    })
  })
}
