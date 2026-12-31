import { expect, test } from 'bun:test'
import type { AccountsSnapshot, AccountStatus, AnthropicAccountStatus } from './protocol.js'
import { parseUnusableProviders, selectUnusableProviders } from './newChatFallback.js'

const NOW = Date.UTC(2026, 11, 31)
const LATER = NOW / 1000 + 3600
const codex = (over: Partial<AccountStatus> = {}) => ({
  id: 'codex', status: 'healthy', availability: 'available', usageLimitReached: false,
  usageResetAt: LATER, usagePrimaryWindowSeconds: 18_000, planType: 'plus', ...over,
}) as AccountStatus
const claude = (over: Partial<AnthropicAccountStatus> = {}) => ({
  id: 'claude', status: 'healthy', usageFiveHour: 2, usageFiveHourResetAt: LATER, ...over,
}) as AnthropicAccountStatus
const pool = (accounts: AccountStatus[], anthropicAccounts = [claude()], over: Partial<AccountsSnapshot> = {}) => ({
  accounts, anthropicAccounts, initialized: true, anthropicInitialized: true,
  anthropicRouteAvailable: true, anthropicSubscriptionActive: true, ...over,
}) as AccountsSnapshot
const free = codex({ availability: 'warned', planType: 'free', usagePrimaryWindowSeconds: 2_592_000 })
const capped = codex({ status: 'capped', availability: 'blocked' })

test('a provider is unusable only when every one of its accounts is', () => {
  expect(selectUnusableProviders(null, NOW)).toEqual({})
  expect(selectUnusableProviders(pool([codex()]), NOW)).toEqual({})
  expect(selectUnusableProviders(pool([free]), NOW)).toEqual({ openai: 'free_plan' })
  expect(selectUnusableProviders(pool([capped]), NOW)).toEqual({ openai: 'limit_reached' })
  expect(selectUnusableProviders(pool([free, capped]), NOW)).toEqual({ openai: 'unavailable' })
  expect(selectUnusableProviders(pool([capped, codex()]), NOW)).toEqual({})
  expect(selectUnusableProviders(pool([]), NOW)).toEqual({ openai: 'unavailable' })
})

test('facts that are missing, stale or passing do not move a chat', () => {
  // Saved plan metadata survives a renewal; the live window does not.
  expect(selectUnusableProviders(pool([codex({ planType: 'free' })]), NOW)).toEqual({})
  expect(selectUnusableProviders(pool([codex({ planType: 'free', usagePrimaryWindowSeconds: null })]), NOW)).toEqual({})
  expect(selectUnusableProviders(pool([codex({ ...capped, usageResetAt: NOW / 1000 - 1 })]), NOW)).toEqual({})
  expect(selectUnusableProviders(pool([codex({ status: 'quarantined', availability: 'blocked' })]), NOW)).toEqual({})
  expect(selectUnusableProviders(pool([], [], { initialized: false, anthropicInitialized: false }), NOW)).toEqual({})
})

test('at launch a saved reading of a used-up limit counts until its reset', () => {
  const stale = { usageStale: true, usagePrimary: 100 }
  expect(selectUnusableProviders(pool([codex(stale)]), NOW)).toEqual({ openai: 'limit_reached' })
  expect(selectUnusableProviders(pool([codex({ ...stale, usageResetAt: NOW / 1000 - 1 })]), NOW)).toEqual({})
  // A live verdict wins: credits can keep an account serving past 100%.
  expect(selectUnusableProviders(pool([codex({ usagePrimary: 100 })]), NOW)).toEqual({})
})

test('Claude limits and sign-in count, but an API key or cloud route always serves', () => {
  expect(selectUnusableProviders(pool([codex()], [claude({ usageWeekly: 100, usageWeeklyResetAt: LATER })]), NOW))
    .toEqual({ anthropic: 'limit_reached' })
  expect(selectUnusableProviders(pool([codex()], [claude({ credentialHealth: 'sign_in_required' })]), NOW))
    .toEqual({ anthropic: 'unavailable' })
  expect(selectUnusableProviders(pool([codex()], [], { anthropicSubscriptionActive: false }), NOW)).toEqual({})
})

test('spawn input is closed', () => {
  expect(parseUnusableProviders('')).toEqual({})
  expect(parseUnusableProviders('{"openai":"free_plan"}')).toEqual({ openai: 'free_plan' })
  expect(() => parseUnusableProviders('{"openai":"because"}')).toThrow()
  expect(() => parseUnusableProviders('{"other":"free_plan"}')).toThrow()
})
