import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import {
  packagedBinPath,
  appendPackagedBinToPath,
  initializeDesktopShellEnvironment,
} from './packagedEnvironment.js'

describe('packaged sidecar environment', () => {
  const execPath = join(
    '/Applications',
    'Cat Code.app',
    'Contents',
    'Resources',
    'sidecar',
    'cat-code-sidecar',
  )
  const bin = join(
    '/Applications',
    'Cat Code.app',
    'Contents',
    'Resources',
    'bin',
  )

  test('derives the companion bin directory without hardcoding the install location', () => {
    expect(packagedBinPath(execPath)).toBe(bin)
  })

  test('puts the companion bin after user tools and does not duplicate it', () => {
    expect(
      appendPackagedBinToPath(
        execPath,
        ['/usr/bin', bin, '/bin'].join(delimiter),
      ),
    ).toBe(['/usr/bin', '/bin', bin].join(delimiter))
  })

  test('constructs a usable PATH when the parent has none', () => {
    expect(appendPackagedBinToPath(execPath, undefined)).toBe(bin)
  })

  test('finds user tools when a packaged app starts with only the GUI PATH', async () => {
    const home = mkdtempSync(join(tmpdir(), 'catcode-packaged-path-'))
    const toolDir = join(home, 'tools')
    const zdotdir = join(home, 'zsh')
    mkdirSync(zdotdir)
    mkdirSync(toolDir)
    writeFileSync(join(home, '.zprofile'), 'printf "shell startup message\\n"\n')
    writeFileSync(
      join(home, '.zshrc'),
      'export PATH="$HOME/wrong-rc:$PATH"\n',
    )
    writeFileSync(
      join(zdotdir, '.zshrc'),
      'if [ -n "$CATCODE_TEST_SECRET" ]; then touch "$HOME/secret-exposed"; fi\n' +
        'export PATH="$HOME/tools:$PATH"\n',
    )
    for (const command of ['bun', 'uv', 'gh', 'pdftoppm']) {
      const tool = join(toolDir, command)
      writeFileSync(tool, '#!/bin/sh\nexit 0\n')
      chmodSync(tool, 0o755)
    }

    try {
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        ZDOTDIR: zdotdir,
        SHELL: '/bin/zsh',
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        CATCODE_TEST_SECRET: 'must-stay-in-parent',
      }
      await initializeDesktopShellEnvironment(env, execPath)
      const path = env.PATH!
      expect(path.split(delimiter)[0]).toBe(toolDir)
      expect(path.split(delimiter).at(-1)).toBe(bin)
      expect(path).not.toContain(join(home, 'wrong-rc'))
      expect(existsSync(join(home, 'secret-exposed'))).toBe(false)
      const result = spawnSync(
        '/bin/sh',
        [
          '-c',
          'command -v bun && command -v uv && command -v gh && command -v pdftoppm',
        ],
        { encoding: 'utf8', env: { PATH: path } },
      )
      expect(result.status).toBe(0)
      expect(result.stdout.trim().split('\n')).toEqual(
        ['bun', 'uv', 'gh', 'pdftoppm'].map(command => join(toolDir, command)),
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== 'darwin')('desktop startup uses UTF-8 by default and preserves explicit character settings', async () => {
    const home = mkdtempSync(join(tmpdir(), 'catcode-desktop-locale-'))
    const makeEnv = (): NodeJS.ProcessEnv => ({ HOME: home, ZDOTDIR: home, SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' })
    const input = 'กขค\n'
    const cut = (env: NodeJS.ProcessEnv) => spawnSync('/usr/bin/cut', ['-c1'], { env, input }).stdout
    try {
      // System login files can set LANG even with an empty inherited locale.
      writeFileSync(join(home, '.zshrc'), 'unset LANG LC_ALL LC_CTYPE\n')
      writeFileSync(join(home, '.zlogout'), 'printf "shell logout message\n"\n')
      const fresh = makeEnv()
      const { startup, fallback } = await initializeDesktopShellEnvironment(fresh)
      expect(fresh.LANG).toBeUndefined()
      expect(startup).toEqual({})
      expect(cut({ ...fresh, ...fallback })).toEqual(Buffer.from('ก\n'))
      expect(cut({ ...fresh, ...fallback, LANG: 'C' })).toEqual(Buffer.from([0xe0, 0x0a]))

      writeFileSync(join(home, '.zshrc'), 'unset LANG LC_ALL\nexport LC_CTYPE=C\nexport OTHER_SETTING=not-imported\n')
      const configured = makeEnv()
      const selected = await initializeDesktopShellEnvironment(configured, execPath)
      expect(selected.startup).toEqual({ LC_CTYPE: 'C' })
      expect(cut({ ...configured, ...selected.startup })).toEqual(Buffer.from([0xe0, 0x0a]))

      const inherited = { ...makeEnv(), LC_ALL: 'en_US.UTF-8' }
      writeFileSync(join(home, '.zshrc'), 'unset LANG\nexport LC_CTYPE=C\n')
      const lowerPriority = await initializeDesktopShellEnvironment(inherited, execPath)
      expect(lowerPriority.startup).toEqual({ LC_CTYPE: 'C' })
      expect(cut({ ...inherited, ...lowerPriority.startup })).toEqual(Buffer.from('ก\n'))

      writeFileSync(join(home, '.zshrc'), 'true\n')
      writeFileSync(join(home, '.zshenv'), 'export LC_ALL=C\n')
      const hasLang = { ...makeEnv(), LANG: 'en_US.UTF-8' }
      const withProfile = await initializeDesktopShellEnvironment(hasLang)
      expect(withProfile.startup).toEqual({ LC_ALL: 'C' })
      expect(cut({ ...hasLang, ...withProfile.startup })).toEqual(Buffer.from([0xe0, 0x0a]))

      writeFileSync(join(home, '.zshrc'), "export LC_ALL='en_US.UTF-8 '\n")
      expect((await initializeDesktopShellEnvironment(makeEnv(), execPath)).startup?.LC_ALL).toBe('en_US.UTF-8 ')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('user rg wins while the companion remains available when no user rg exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'catcode-packaged-rg-'))
    const userBin = join(root, 'user')
    const resources = join(root, 'Resources')
    const companionBin = join(resources, 'bin')
    const sidecarDir = join(resources, 'sidecar')
    mkdirSync(userBin)
    mkdirSync(companionBin, { recursive: true })
    mkdirSync(sidecarDir)
    const bundledRg = join(companionBin, 'rg')
    const userRg = join(userBin, 'rg')
    for (const [file, text] of [[bundledRg, 'companion'], [userRg, 'user']]) {
      writeFileSync(file, `#!/bin/sh\nprintf '${text}\\n'\n`)
      chmodSync(file, 0o755)
    }
    const executable = join(sidecarDir, 'cat-code-sidecar')
    try {
      for (const [initialPath, expected] of [
        [userBin, 'user'],
        [join(root, 'empty'), 'companion'],
      ]) {
        const path = appendPackagedBinToPath(executable, initialPath)
        const result = spawnSync('/bin/sh', ['-c', 'rg'], {
          encoding: 'utf8',
          env: { PATH: path },
        })
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe(expected)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== 'darwin' || process.arch !== 'arm64')('compiled read-only lookup uses the pinned companion beside the sidecar', () => {
    const root = mkdtempSync(join(tmpdir(), 'catcode-compiled-rg-'))
    try {
      const sidecar = join(root, 'Resources', 'sidecar', 'cat-code-sidecar')
      const companion = join(packagedBinPath(sidecar), 'rg')
      const source = join(root, 'probe.ts')
      const userBin = join(root, 'user-bin')
      mkdirSync(join(root, 'Resources', 'sidecar'), { recursive: true })
      mkdirSync(packagedBinPath(sidecar))
      mkdirSync(userBin)
      writeFileSync(join(userBin, 'rg'), '#!/bin/sh\nprintf "ripgrep decoy\\n"\n', { mode: 0o755 })
      writeFileSync(join(root, 'sentinel.txt'), 'packed-search-needle\n')
      writeFileSync(source, `
        import { spawnSync } from 'node:child_process'
        import { join } from 'node:path'
        import { packagedBinPath } from ${JSON.stringify(import.meta.dir + '/packagedEnvironment.ts')}
        import { setPackagedRipgrepPath, verifiedBundledRipgrepPath } from ${JSON.stringify(import.meta.dir + '/../../src/utils/bundledRipgrep.ts')}
        setPackagedRipgrepPath(join(packagedBinPath(process.execPath), 'rg'))
        const path = verifiedBundledRipgrepPath()
        if (!path) process.exit(3)
        const result = spawnSync(path, ['--no-config', '-n', 'packed-search-needle', 'sentinel.txt'], { encoding: 'utf8' })
        process.stdout.write(result.stdout)
        process.exit(result.status ?? 4)
      `)
      const compiled = spawnSync(process.execPath, ['build', source, '--compile', '--outfile', sidecar], { encoding: 'utf8' })
      if (compiled.status !== 0) throw new Error(compiled.stderr || String(compiled.error))
      const run = () => spawnSync(sidecar, [], { cwd: root, env: { PATH: userBin }, encoding: 'utf8' })
      expect(run().status).toBe(3)
      copyFileSync(join(import.meta.dir, '../../src/vendor/ripgrep/arm64-darwin/rg'), companion)
      chmodSync(companion, 0o755)
      const result = run()
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('1:packed-search-needle\n')
      rmSync(companion)
      copyFileSync(join(userBin, 'rg'), companion)
      expect(run().status).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})
