import { afterEach, describe, expect, test } from 'bun:test'

import { meetsAvailabilityRequirement } from '../commands.js'
import {
  resetStateForTests,
  setIsInteractive,
  setSessionProvider,
} from '../bootstrap/state.js'
import fastCommand from '../commands/fast/index.js'
import usageCommand from '../commands/usage/index.js'
import {
  getFastModeUnavailableReason,
  getFastModeModelDisplay,
  getFastModeModel,
  getFastModeState,
  isFastModeSupportedByModel,
  prefetchFastModeStatus,
} from './fastMode.js'

describe('fast mode', () => {
  afterEach(() => {
    setSessionProvider(null)
    resetStateForTests()
  })

  test('supports Codex GPT models', () => {
    expect(isFastModeSupportedByModel('gpt-6.2-sol')).toBe(true)
    expect(isFastModeSupportedByModel('gpt-5.6-terra')).toBe(true)
    expect(isFastModeSupportedByModel('gpt-6-luna')).toBe(true)
    expect(isFastModeSupportedByModel('gpt-5.6-sol')).toBe(true)
    expect(isFastModeSupportedByModel('gpt-5.6-luna')).toBe(false)
    expect(isFastModeSupportedByModel('gpt-5.2')).toBe(false)
  })

  test('uses a Codex fast model for Codex/OpenAI provider sessions', () => {
    setSessionProvider('openai')

    expect(getFastModeModel()).toBe('gpt-6.2-sol')
    expect(getFastModeModelDisplay()).toBe('supported GPT models')
  })

  // Config.tsx's fast toggle assigns this straight to `mainLoopModel` with no
  // support check, so anything below the Codex default (`gpt-6.2-sol`,
  // `model.ts` `getDefaultMainLoopModelSetting`) is a silent downgrade for a
  // session already running that default. Asserted as the literal rather than
  // against the getter, which reaches real subscription state.
  test('never lands fast mode below the Codex default model', () => {
    setSessionProvider('openai')

    expect(getFastModeModel()).toBe('gpt-6.2-sol')
    expect(isFastModeSupportedByModel(getFastModeModel())).toBe(true)
  })

  // Opus 5.6 can't run fast on the Claude API, so the opus alias alone would
  // leave /fast on a model that rejects it.
  test('lands first-party fast mode on an Opus release that can run fast', () => {
    // Skip the subscription lookup behind the [1m] suffix; only the release matters here.
    const original = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1'
    try {
      setSessionProvider('firstParty')

      expect(isFastModeSupportedByModel(getFastModeModel())).toBe(true)
    } finally {
      if (original === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = original
    }
  })

  test('is available for Codex/OpenAI provider sessions', () => {
    setIsInteractive(true)
    setSessionProvider('openai')

    expect(getFastModeUnavailableReason()).toBeNull()
  })

  test('is available in non-interactive Codex/OpenAI sessions', () => {
    setIsInteractive(false)
    setSessionProvider('openai')

    expect(getFastModeUnavailableReason()).toBeNull()
    expect(getFastModeState('gpt-6.2-sol', true)).toBe('on')
  })

  test('still requires an explicit SDK opt-in for non-interactive Anthropic sessions', () => {
    setIsInteractive(false)
    setSessionProvider('firstParty')

    expect(getFastModeUnavailableReason()).toBe(
      'Fast mode is not available in the Agent SDK',
    )
  })

  test('does not require Anthropic org prefetch for Codex/OpenAI provider sessions', async () => {
    setIsInteractive(true)
    setSessionProvider('openai')

    await prefetchFastModeStatus()

    expect(getFastModeUnavailableReason()).toBeNull()
  })

  test('exposes the fast command for Codex/OpenAI provider sessions without Anthropic auth', () => {
    const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY
    const originalOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN
    const originalOauthTokenFd =
      process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
    const originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN

    try {
      delete process.env.ANTHROPIC_API_KEY
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
      delete process.env.ANTHROPIC_AUTH_TOKEN
      setIsInteractive(true)
      setSessionProvider('openai')

      expect(meetsAvailabilityRequirement(fastCommand)).toBe(true)
      expect(
        meetsAvailabilityRequirement({
          ...fastCommand,
          availability: ['claude-ai', 'openai'],
        }),
      ).toBe(true)
    } finally {
      process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey
      process.env.CLAUDE_CODE_OAUTH_TOKEN = originalOauthToken
      process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = originalOauthTokenFd
      process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken
    }
  })

  test('/usage is visible for Codex/OpenAI provider sessions', () => {
    setIsInteractive(true)
    setSessionProvider('openai')

    expect(usageCommand.availability).toEqual(['claude-ai', 'openai'])
    expect(meetsAvailabilityRequirement(usageCommand)).toBe(true)
  })
})
