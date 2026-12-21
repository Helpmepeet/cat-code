import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import { CHARACTER_LOCALE_KEYS, MACOS_LEGACY_UTF8_LOCALE, MACOS_UTF8_LOCALE, type DesktopShellLocale } from '../../src/utils/shell/characterLocale.js'

const execFileAsync = promisify(execFile)

export function packagedBinPath(execPath: string): string {
  return join(dirname(dirname(execPath)), 'bin')
}

export function appendPackagedBinToPath(
  execPath: string,
  currentPath: string | undefined,
): string {
  const bin = packagedBinPath(execPath)
  const existing = (currentPath ?? '')
    .split(delimiter)
    .filter(entry => entry.length > 0 && entry !== bin)
  return [...existing, bin].join(delimiter)
}

type StartupEnvironment = Partial<Pick<NodeJS.ProcessEnv, 'PATH' | typeof CHARACTER_LOCALE_KEYS[number]>>

// Only read exported locale settings. Startup output is outside the final
// NUL-delimited record, and nothing outside this fixed set enters the engine.
const printStartupEnvironment = "/bin/sh -c 'printf \"\\0%s\\0%s\\0%s\\0%s\\0\" \"$PATH\" \"$LC_ALL\" \"$LC_CTYPE\" \"$LANG\"'"

async function readShellStartupEnvironment(
  env: NodeJS.ProcessEnv,
  path: string | undefined,
): Promise<StartupEnvironment | undefined> {
  const preferredShell = [env.CLAUDE_CODE_SHELL, env.SHELL, '/bin/zsh'].find(
    candidate =>
      candidate &&
      isAbsolute(candidate) &&
      (basename(candidate) === 'zsh' || basename(candidate) === 'bash'),
  )
  if (!preferredShell) return

  const shellName = basename(preferredShell)
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir()
  const rcFile = join(home, '.bashrc')
  try {
    const { stdout } = await execFileAsync(
      preferredShell,
      [
        '-c',
        '-l',
        shellName === 'zsh'
          ? 'source "${ZDOTDIR:-$HOME}/.zshrc" < /dev/null >/dev/null 2>&1; ' + printStartupEnvironment
          : 'source "$1" < /dev/null >/dev/null 2>&1; ' + printStartupEnvironment,
        'catcode-path',
        rcFile,
      ],
      {
        // Startup discovery needs shell configuration, not the sidecar's credentials.
        env: {
          HOME: home,
          PATH: path,
          SHELL: preferredShell,
          USER: env.USER,
          LOGNAME: env.LOGNAME,
          TMPDIR: env.TMPDIR,
          TERM: env.TERM,
          LANG: env.LANG,
          LC_ALL: env.LC_ALL,
          LC_CTYPE: env.LC_CTYPE,
          XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
          ZDOTDIR: env.ZDOTDIR,
        },
        encoding: 'utf8',
        timeout: 10_000,
        maxBuffer: 64 * 1024,
      },
    )
    const end = stdout.lastIndexOf('\0')
    if (end < 0) return
    const parts = stdout.slice(0, end).split('\0')
    if (parts.length < 5) return
    const [capturedPath, ...locales] = parts.slice(-4)
    const captured: StartupEnvironment = {}
    if (capturedPath && !capturedPath.includes('\n')) captured.PATH = capturedPath
    CHARACTER_LOCALE_KEYS.forEach((key, index) => {
      const value = locales[index]
      if (value) captured[key] = value
    })
    return captured
  } catch {
    return undefined
  }
}

export async function initializeDesktopShellEnvironment(
  env: NodeJS.ProcessEnv,
  packagedExecPath?: string,
  useDesktopLocale = true,
): Promise<DesktopShellLocale> {
  const needsLocale = useDesktopLocale && process.platform === 'darwin'
  if (!packagedExecPath && !needsLocale) return { startup: {}, fallback: {} }
  const path = packagedExecPath ? appendPackagedBinToPath(packagedExecPath, env.PATH) : env.PATH
  const captured = await readShellStartupEnvironment(env, path)
  if (packagedExecPath) env.PATH = appendPackagedBinToPath(packagedExecPath, captured?.PATH ?? path)
  if (!needsLocale) return { startup: {}, fallback: {} }
  const startup: NodeJS.ProcessEnv | null = captured ? {} : null
  if (startup && captured) {
    for (const key of CHARACTER_LOCALE_KEYS) {
      if (captured[key] !== (env[key] || undefined)) startup[key] = captured[key]
    }
  }
  // LANG lets a later command override the default with any locale key.
  // Older macOS releases lack C.UTF-8; keep their other categories at C
  // unless the operator supplied a setting for that category.
  const hasNeutralUtf8 = existsSync('/usr/share/locale/C.UTF-8/LC_CTYPE')
  const fallback: NodeJS.ProcessEnv = { LANG: hasNeutralUtf8 ? MACOS_UTF8_LOCALE : MACOS_LEGACY_UTF8_LOCALE }
  if (!hasNeutralUtf8) {
    for (const key of ['LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME']) {
      fallback[key] = 'C'
    }
  }
  return { startup, fallback }
}
