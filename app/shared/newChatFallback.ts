import type { AccountsSnapshot, AccountStatus, AnthropicAccountStatus } from './protocol.js'

export type ProviderFamily = 'anthropic' | 'openai'
export type ProviderUnusableReason = 'free_plan' | 'limit_reached' | 'unavailable'
export type UnusableProviders = Partial<Record<ProviderFamily, ProviderUnusableReason>>

const REASONS: readonly string[] = ['free_plan', 'limit_reached', 'unavailable'] satisfies ProviderUnusableReason[]
const WEEKLY_WINDOW_SECONDS = 604_800

const pending = (resetAt: number | null | undefined, now: number) =>
  resetAt == null || resetAt <= 0 || resetAt * 1000 > now

function codexReason(account: AccountStatus, now: number): ProviderUnusableReason | null {
  // A connection problem says nothing about the account and clears by itself.
  if (account.status === 'quarantined') return null
  if (account.availability === 'blocked') {
    if (account.status === 'dead') return 'unavailable'
    return pending(account.usageResetAt, now) ? 'limit_reached' : null
  }
  // A saved reading carries percentages but no verdict; launch has only these.
  if (account.usageStale && (
    (account.usagePrimary ?? 0) >= 100 && pending(account.usageResetAt, now) ||
    (account.usageWeekly ?? 0) >= 100 && pending(account.usageWeeklyResetAt, now))) return 'limit_reached'
  // Saved plan metadata can outlive a renewal, so the live window must agree:
  // only free accounts are metered over something longer than a week.
  return account.planType === 'free' && (account.usagePrimaryWindowSeconds ?? 0) > WEEKLY_WINDOW_SECONDS
    ? 'free_plan' : null
}

function claudeReason(account: AnthropicAccountStatus, now: number): ProviderUnusableReason | null {
  if (account.status === 'dead' ||
    (account.credentialHealth !== undefined && account.credentialHealth !== 'ready')) return 'unavailable'
  const capped = (percent: number | null | undefined, resetAt: number | null | undefined) =>
    (percent ?? 0) >= 100 && pending(resetAt, now)
  return capped(account.usageFiveHour, account.usageFiveHourResetAt) ||
    capped(account.usageWeekly, account.usageWeeklyResetAt) ? 'limit_reached' : null
}

/** A provider is unusable only when every one of its accounts is. */
function combine(reasons: (ProviderUnusableReason | null)[]): ProviderUnusableReason | undefined {
  if (reasons.includes(null)) return undefined
  const [first] = reasons
  return first && reasons.every(reason => reason === first) ? first : 'unavailable'
}

export function selectUnusableProviders(
  snapshot: AccountsSnapshot | null,
  now = Date.now(),
): UnusableProviders {
  if (!snapshot) return {}
  const openai = snapshot.initialized
    ? combine(snapshot.accounts.map(account => codexReason(account, now)))
    : undefined
  // An API key or cloud route serves requests without a subscription account.
  const otherClaudeRoute = snapshot.anthropicRouteAvailable && snapshot.anthropicSubscriptionActive !== true
  const anthropic = snapshot.anthropicInitialized && !otherClaudeRoute
    ? combine(snapshot.anthropicAccounts.map(account => claudeReason(account, now)))
    : undefined
  return { ...(openai ? { openai } : {}), ...(anthropic ? { anthropic } : {}) }
}

/** Host-authored spawn input. Empty means every provider is presumed usable. */
export function parseUnusableProviders(raw: string | undefined): UnusableProviders {
  if (!raw) return {}
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.entries(value).some(([provider, reason]) =>
      !['anthropic', 'openai'].includes(provider) || typeof reason !== 'string' || !REASONS.includes(reason))) {
    throw new Error('Invalid host-selected provider availability')
  }
  return value as UnusableProviders
}
