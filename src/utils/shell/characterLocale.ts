export const CHARACTER_LOCALE_KEYS = ['LC_ALL', 'LC_CTYPE', 'LANG'] as const

export const MACOS_UTF8_LOCALE = 'C.UTF-8'
export const MACOS_LEGACY_UTF8_LOCALE = 'en_US.UTF-8'

export function characterLocale(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of CHARACTER_LOCALE_KEYS) {
    const value = env[key]
    if (value) return value
  }
}

export type DesktopShellLocale = {
  // null means the startup environment could not be observed.
  readonly startup: Readonly<NodeJS.ProcessEnv> | null
  readonly fallback: Readonly<NodeJS.ProcessEnv>
}

let desktopLocale: DesktopShellLocale | undefined

export function installDesktopShellLocale(locale: DesktopShellLocale | undefined): void {
  desktopLocale = locale
}

export function getDesktopShellLocale(): DesktopShellLocale | undefined {
  return desktopLocale
}

export function desktopShellLocaleOverrides(
  env: NodeJS.ProcessEnv,
  explicit: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const resolved = { ...desktopLocale?.startup }
  for (const key of CHARACTER_LOCALE_KEYS) {
    if (Object.hasOwn(explicit, key)) resolved[key] = explicit[key]
  }
  const effective = { ...env, ...resolved }
  if (!characterLocale(effective)) {
    for (const [key, value] of Object.entries(desktopLocale?.fallback ?? {})) {
      if (!effective[key]) resolved[key] = value
    }
  }
  return resolved
}

export function canVerifyDesktopShellLocale(explicit: NodeJS.ProcessEnv): boolean {
  if (!desktopLocale) return true
  const { startup } = desktopLocale
  // A real shell can run startup files again with the command's environment.
  // Don't guess which setting wins when those files changed the launch locale.
  return startup !== null &&
    !(Object.keys(startup).length && CHARACTER_LOCALE_KEYS.some(key => Object.hasOwn(explicit, key)))
}
