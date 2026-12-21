export const CHARACTER_LOCALE_KEYS = ['LC_ALL', 'LC_CTYPE', 'LANG'] as const

export const MACOS_UTF8_LOCALE = 'C.UTF-8'
export const MACOS_LEGACY_UTF8_LOCALE = 'en_US.UTF-8'

export function characterLocale(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of CHARACTER_LOCALE_KEYS) {
    const value = env[key]
    if (value) return value
  }
}

let desktopDefaults: Readonly<NodeJS.ProcessEnv> | undefined

export function installDesktopShellLocale(defaults: Readonly<NodeJS.ProcessEnv>): void {
  desktopDefaults = defaults
}

export function hasDesktopShellLocale(): boolean {
  return desktopDefaults !== undefined
}

export function desktopShellLocaleFallback(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!desktopDefaults || characterLocale(env)) return {}
  return Object.fromEntries(Object.entries(desktopDefaults).filter(([key]) => !env[key]))
}
