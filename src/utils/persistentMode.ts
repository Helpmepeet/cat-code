import type { APIProvider } from './model/providers.js'
import { getCodexRelease } from './model/configs.js'
import { getEffortEnvOverride } from './effort.js'
import { isEnvTruthy } from './envUtils.js'

export function persistentProfile(provider: APIProvider, model: string) {
  return provider === 'openai' ? getCodexRelease(model)?.persistentReasoning : undefined
}

export function persistentSelection(selected: boolean | undefined): boolean {
  const override = getEffortEnvOverride()
  return override === undefined ? selected === true : override === 'persistent'
}

export function persistentSettingsConflict(): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_THINKING)) return true
  try {
    const extra = JSON.parse(process.env.CLAUDE_CODE_EXTRA_BODY ?? '{}')
    return extra?.thinking === false || extra?.thinking?.type === 'disabled' ||
      (extra?.output_config?.effort != null &&
        !['persistent', 'disabled'].includes(String(extra.output_config.effort).toLowerCase()))
  } catch {
    return false
  }
}

export type PersistentTurnStatus = { until: number | null; unavailableReason?: string }

export type PersistentStep = {
  turnId: string
  now?: number
  deadline: number
}

export function createPersistentTurn(
  { sessionId, turnId, started }: { sessionId: string; turnId: string; started: number },
  utcNow = Date.now,
) {
  let renewedAt = started
  return {
    sessionId,
    started,
    utcNow,
    step(profile: NonNullable<ReturnType<typeof persistentProfile>>): PersistentStep {
      const now = utcNow()
      const valid = validUtc(now)
      const canRenew = valid && validUtc(now + profile.budgetMs)
      if (canRenew && now - renewedAt >= profile.renewalMs) renewedAt = now
      return { turnId, now: valid ? now : undefined, deadline: renewedAt + profile.budgetMs }
    },
  }
}

export function validUtc(ms: number): boolean {
  return Number.isFinite(new Date(ms).getTime())
}

export function formatPersistentUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
}
