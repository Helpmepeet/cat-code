import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { APIConnectionError } from '@anthropic-ai/sdk'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { currentCodexRelease } from '../../utils/model/configs.js'
import * as sessionStorage from '../../utils/sessionStorage.js'
import {
  _setLockWaitHooksForTest,
  _setWebSocketFactoryForTest,
  CodexWebSocketClosedBeforeCompletedError,
  CodexWebSocketIdleTimeoutError,
  CodexWebSocketServerError,
  CodexWebSocketUsageLimitError,
  clearWebSocketSession,
} from './codex-websocket-transport.js'

import {
  _getConversationIdForRequestForTest,
  _hasStickyHttpFallbackForTest,
  _markStickyHttpFallbackForTest,
  _primeCodexEventsForTest,
  _setStickyFallbackNowForTest,
  CodexAccountAuthError,
  CodexAccountCapError,
  createCodexFetch as createCodexFetchProduction,
  mapClaudeModelToCodex,
  mapConversationIdToTrackingKey,
  mapEffortToCodex,
  resetCodexCacheContext,
  translateCodexStreamToAnthropic,
  translateCodexWsStreamToAnthropic,
  translateToCodexBody,
  truncateCodexToolOutputText,
  withCodexReviewDiagnostics,
  CODEX_TOOL_OUTPUT_MAX_CHARS,
  type CodexFetchOptions,
  type CodexReviewDiagnostics,
} from './codex-fetch-adapter.js'
import {
  findCodexPartialStreamFailure,
  isCodexPartialStreamReplaySkippedError,
  type CodexPartialStreamFailureV1,
} from './errorUtils.js'
import {
  appendAccount,
  getPoolStatus,
  resetCodexAccountPoolForTest,
  seedCodexAccountPoolForTest,
} from './codexAccountPool.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from '../../tools/SyntheticOutputTool/SyntheticOutputTool.js'
import {
  createCodexCredentialHandle,
  type CodexCredentialHandle,
} from './codexCredentialUse.js'
import {
  createCodexCredentialLifecycle,
  type CodexCredentialLifecycle,
} from './codexCredentialLifecycle.js'

function withFetchPreconnect(
  implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
): typeof fetch {
  return Object.assign(implementation, { preconnect: fetch.preconnect })
}

function createAccessToken(accountId: string): string {
  const header = btoa(JSON.stringify({ alg: 'none', typ: 'JWT' }))
  const payload = btoa(JSON.stringify({
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
    },
  }))
  return `${header}.${payload}.signature`
}

function accountIdFromAccessToken(accessToken: string): string {
  const payload = accessToken.split('.')[1]
  if (!payload) throw new Error('test access token has no payload')
  const parsed = JSON.parse(
    Buffer.from(payload, 'base64url').toString('utf8'),
  ) as {
    'https://api.openai.com/auth': {
      chatgpt_account_id: string
    }
  }
  return parsed['https://api.openai.com/auth'].chatgpt_account_id
}

function createTestCredentialHandle(accessToken: string): CodexCredentialHandle {
  return createCodexCredentialHandle({
    accountId: accountIdFromAccessToken(accessToken),
    accessToken,
    refreshToken: 'test-refresh-token',
    expiresAt: Date.now() + 60 * 60_000,
    credentialGeneration: 1,
    credentialSource: 'config',
    credentialPath: '/test/codex-fetch-adapter-config.json',
  })
}

const allowTestCredentialLifecycle = {
  read(accountId: string) {
    return {
      status: 'valid' as const,
      record: {
        version: 1 as const,
        accountId,
        credentialGeneration: 1,
        state: 'credentialed' as const,
        operationId: 'adapter-test',
        operationKind: 'login' as const,
        changedAt: '2026-09-12T00:00:00.000Z',
      },
    }
  },
  async withTransaction<T>(
    _accountId: string,
    _options: unknown,
    callback: (permit: never) => T | Promise<T>,
  ): Promise<T> {
    return callback({} as never)
  },
} as unknown as CodexCredentialLifecycle

function createCodexFetch(
  accessToken: string,
  conversationIdOverride?: string,
  options: CodexFetchOptions = {},
): ReturnType<typeof createCodexFetchProduction> {
  return createCodexFetchProduction(
    createTestCredentialHandle(accessToken),
    conversationIdOverride,
    {
      credentialUse: { lifecycle: allowTestCredentialLifecycle },
      ...options,
    },
  )
}

type WsListener = (...args: unknown[]) => void
type FakeWsBatchItem =
  | Record<string, unknown>
  | { __close: { code?: number; reason?: string; wasClean?: boolean } }

test('failover conversation IDs are stable per account/model pair across cache resets', () => {
  const primary = _getConversationIdForRequestForTest('acct-primary', 'gpt-5.6')
  const failover = _getConversationIdForRequestForTest('acct-failover', 'gpt-5.6')

  resetCodexCacheContext()

  expect(
    _getConversationIdForRequestForTest('acct-primary', 'gpt-5.6'),
  ).toBe(primary)
  expect(
    _getConversationIdForRequestForTest('acct-failover', 'gpt-5.6'),
  ).toBe(failover)
  expect(failover).not.toBe(primary)
  expect(failover).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  )
})

class FakeWebSocket {
  static OPEN = 1
  static CLOSED = 3

  readyState: number = FakeWebSocket.OPEN

  responseBatches: Array<Array<FakeWsBatchItem>> = []

  private listeners = new Map<string, WsListener[]>()
  private sent: string[] = []

  triggerOpen() {
    for (const fn of this.listeners.get('open') ?? []) fn()
  }

  deliver(payload: Record<string, unknown>) {
    const data = JSON.stringify(payload)
    for (const fn of this.listeners.get('message') ?? []) fn(data)
  }

  deliverError(error: Record<string, unknown>) {
    this.deliver({ type: 'error', error })
  }

  triggerClose(options?: { code?: number; reason?: string; wasClean?: boolean }) {
    this.readyState = FakeWebSocket.CLOSED
    for (const fn of this.listeners.get('close') ?? []) {
      fn(options?.code, Buffer.from(options?.reason ?? ''))
    }
  }

  on(type: string, fn: WsListener) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  off(type: string, fn: WsListener) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter(listener => listener !== fn))
  }

  send(data: string) {
    this.sent.push(data)
    for (const payload of this.responseBatches.shift() ?? []) {
      Promise.resolve().then(() => {
        if ('__close' in payload) {
          this.triggerClose(payload.__close)
          return
        }
        this.deliver(payload)
      })
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  getSentCount() {
    return this.sent.length
  }
}

function installFakeWs(): FakeWebSocket {
  const fakeWs = new FakeWebSocket()
  _setWebSocketFactoryForTest(() => {
    // Credential admission can yield before socket creation. Opening at
    // fixture setup can fire before the transport has registered a listener.
    queueMicrotask(() => fakeWs.triggerOpen())
    return fakeWs as never
  })
  return fakeWs
}

function completedWsResponse(responseId = 'resp_001') {
  return {
    type: 'response.completed',
    response: {
      id: responseId,
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        input_tokens_details: { cached_tokens: 0 },
      },
    },
  }
}

describe('codex-fetch-adapter', () => {
  afterEach(() => {
    resetCodexAccountPoolForTest()
  })

  // Guards the invariant the WebFetch + side-call fixes depend on: any request
  // that reaches the OpenAI path without a provider-native instruction assembly
  // throws here (rather than silently sending an empty request). Call-sites that
  // route Haiku/cheap calls to Codex must build buildProviderInstructionAssembly.
  test('translateToCodexBody throws without an instruction assembly', () => {
    expect(() =>
      translateToCodexBody({ model: 'gpt-5.6-luna', tools: [] }),
    ).toThrow('OpenAI request missing provider-native instruction assembly payload')
  })

  // A Claude small-fast model on the OpenAI path is remapped to the GPT mini.
  // This is the route the away-summary / hook / skill-improvement side-calls
  // take (they pass claude-haiku-* and rely on the adapter's remap).
  test('translateToCodexBody remaps claude-haiku to gpt-6-luna', () => {
    const { codexModel } = translateToCodexBody({
      model: 'claude-haiku-4-5-20251001',
      tools: [],
      _openaiInstructionAssembly: {
        instructions: 'sys',
        inputMessages: [],
      },
    })
    expect(codexModel).toBe('gpt-6-luna')
  })

  test('translateToCodexBody sets service_tier="priority" when speed=fast', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      speed: 'fast',
      _openaiInstructionAssembly: {
        instructions: '',
        inputMessages: [],
      },
    })

    expect(codexBody.service_tier).toBe('priority')
  })

  test('translateToCodexBody omits service_tier when speed is standard or absent', () => {
    const standard = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      speed: 'standard',
      _openaiInstructionAssembly: {
        instructions: '',
        inputMessages: [],
      },
    })
    const absent = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      _openaiInstructionAssembly: {
        instructions: '',
        inputMessages: [],
      },
    })

    expect(standard.codexBody.service_tier).toBeUndefined()
    expect(absent.codexBody.service_tier).toBeUndefined()
  })

  test('translateToCodexBody sends volatile context after the stable developer prefix', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      _openaiInstructionAssembly: {
        instructions: 'stable instructions',
        developerContext: '<session_context>git status</session_context>',
        inputMessages: [
          {
            role: 'user',
            content: 'real user prompt',
          },
        ],
      },
    })

    expect(codexBody.instructions).toBeUndefined()
    expect(codexBody.input).toEqual([
      {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'stable instructions' }],
      },
      {
        type: 'message',
        role: 'developer',
        content: [
          {
            type: 'input_text',
            text: '<session_context>git status</session_context>',
          },
        ],
      },
      {
        role: 'user',
        content: 'real user prompt',
      },
    ])
  })

  test('sticky HTTP fallback expires after its TTL and does not extend on remark', () => {
    const conv = 'sticky-test-conv'
    let t = 1_000
    _setStickyFallbackNowForTest(() => t)
    resetCodexCacheContext()

    try {
      _markStickyHttpFallbackForTest(conv, 'first')
      expect(_hasStickyHttpFallbackForTest(conv)).toBe(true)

      t += 60_000
      _markStickyHttpFallbackForTest(conv, 'second')
      expect(_hasStickyHttpFallbackForTest(conv)).toBe(true)

      t += 61_000
      expect(_hasStickyHttpFallbackForTest(conv)).toBe(false)
    } finally {
      _setStickyFallbackNowForTest(null)
      resetCodexCacheContext()
    }
  })

  test('sticky HTTP fallback is scoped to the account it was set for', () => {
    const conv = 'sticky-account-scope'
    _setStickyFallbackNowForTest(() => 1_000)
    resetCodexCacheContext()

    try {
      // WS failed on the account the subagent was spread onto.
      _markStickyHttpFallbackForTest(conv, 'initial_ws_unavailable', 'acct_bad')
      // Same account: the flag applies (stay on HTTP for the TTL).
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_bad')).toBe(true)
      // Reassigned/healthy account: the stale flag must NOT force it onto HTTP — it
      // retries WebSocket instead. This is the link-4 fix; conv-only keying returned
      // true here and stranded the healthy account on HTTP (where luna 404s).
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_healthy')).toBe(false)

      // A wildcard flag (no account) still matches any account — legacy callers.
      _markStickyHttpFallbackForTest('sticky-wildcard', 'idle_timeout')
      expect(_hasStickyHttpFallbackForTest('sticky-wildcard', 'acct_anything')).toBe(
        true,
      )
    } finally {
      _setStickyFallbackNowForTest(null)
      resetCodexCacheContext()
    }
  })

  test('sticky HTTP fallback keeps per-account state (a second account does not clobber the first)', () => {
    const conv = 'sticky-two-accounts'
    _setStickyFallbackNowForTest(() => 1_000)
    resetCodexCacheContext()

    try {
      _markStickyHttpFallbackForTest(conv, 'ws_fail', 'acct_a')
      _markStickyHttpFallbackForTest(conv, 'ws_fail', 'acct_b')
      // Both accounts stay sticky — B's mark must not overwrite A's entry (the P2
      // bug: a transiently-failed account can be reselected as a last resort).
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_a')).toBe(true)
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_b')).toBe(true)
      // A third, never-failed account is still free to use WebSocket.
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_c')).toBe(false)
    } finally {
      _setStickyFallbackNowForTest(null)
      resetCodexCacheContext()
    }
  })

  test('classifies header-only HTTP token invalidation as an account-bound auth error', async () => {
    const accountId = 'acct_header_auth'
    const accessToken = createAccessToken(accountId)
    const originalFetch = globalThis.fetch
    const cases = [
      {
        responseStatus: 502,
        headers: {
          'x-openai-authorization-error': '401',
          'x-openai-ide-error-code': 'token_invalidated',
        },
        expectedStatus: 401,
      },
      {
        responseStatus: 403,
        headers: {
          'x-openai-ide-error-code': 'token_revoked',
        },
        expectedStatus: 403,
      },
    ] as const

    try {
      for (const testCase of cases) {
        globalThis.fetch = (async () =>
          new Response('', {
            status: testCase.responseStatus,
            headers: testCase.headers,
          })) as unknown as typeof globalThis.fetch

        let thrown: unknown
        try {
          await createCodexFetch(accessToken, undefined, {
            resolveTokensForRequest: async () => ({
              accessToken,
              refreshToken: 'refresh-header-auth',
              expiresAt: Date.now() + 60 * 60_000,
              accountId,
              credentialGeneration: 1,
              credentialSource: 'config',
              credentialPath: '/test/codex-fetch-adapter-config.json',
              source: 'pool',
            }),
          })(
            'https://api.anthropic.com/v1/messages',
            {
              method: 'POST',
              body: JSON.stringify({
                model: 'gpt-5.6-luna',
                _openaiInstructionAssembly: {
                  instructions: 'Be precise.',
                  inputMessages: [],
                },
              }),
            },
          )
        } catch (error) {
          thrown = error
        }

        expect(thrown).toBeInstanceOf(CodexAccountAuthError)
        expect((thrown as CodexAccountAuthError).accountId).toBe(accountId)
        expect((thrown as CodexAccountAuthError).status).toBe(
          testCase.expectedStatus,
        )
        expect((thrown as CodexAccountAuthError).matchesCredential({ accessToken, credentialGeneration: 1 })).toBe(true)
        expect((thrown as CodexAccountAuthError).matchesCredential({ accessToken, credentialGeneration: 2 })).toBe(false)
        expect((thrown as CodexAccountAuthError).matchesCredential({ accessToken: 'new-token', credentialGeneration: 1 })).toBe(false)
        expect(JSON.stringify(thrown)).not.toContain(accessToken)
      }
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test.each(['http-status', 'response.failed'] as const)(
    'a real late auth response retries the newer login without refreshing it: %s',
    async failureKind => {
      const { withRetry } = await import('./withRetry.js')
      const core = await import('../../codex-core/accounts.js')
      const accountId = 'acct_relogin_during_request'
      const oldToken = createAccessToken(accountId)
      const newToken = oldToken.replace(/signature$/, 'new-signature')
      const oldCredential = createTestCredentialHandle(oldToken)
      const newCredential = createCodexCredentialHandle({ ...oldCredential, accessToken: newToken, credentialGeneration: 2 })
      seedCodexAccountPoolForTest({
        activeAccountId: accountId,
        accounts: [{
          ...oldCredential, source: 'config', status: 'healthy', lastUsedAt: 0,
          credentialGenerationState: 'lifecycle_bound',
        }],
      })
      const lifecycle = {
        ...allowTestCredentialLifecycle,
        read(id: string) {
          const result = allowTestCredentialLifecycle.read(id)
          if (result.status !== 'valid') return result
          return { ...result, record: { ...result.record, credentialGeneration: getPoolStatus().accounts[0]!.credentialGeneration } }
        },
      } as CodexCredentialLifecycle
      const refresh = spyOn(core, 'maybeRefreshAccount').mockRejectedValue(new Error('must not refresh the newer login'))
      const originalFetch = globalThis.fetch
      const sends: string[] = []
      globalThis.fetch = withFetchPreconnect(async (_input, init) => {
        sends.push(new Headers(init?.headers).get('Authorization') ?? '')
        if (sends.length === 1) {
          appendAccount(newCredential, { activate: true })
          if (failureKind === 'http-status') return new Response('invalid token', { status: 401 })
          return new Response(`data: ${JSON.stringify({
            type: 'response.failed',
            response: { error: { code: 'token_invalidated', message: 'old token invalidated' } },
          })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'new login works' })}\n\n` +
          `data: ${JSON.stringify(completedWsResponse('resp_new_login'))}\n\n`, {
            headers: { 'Content-Type': 'text/event-stream' },
          },
        )
      })
      try {
        for await (const _ of withRetry(
          async () => createCodexFetchProduction(oldCredential, undefined, {
            resolveTokensForRequest: async () => ({
              ...(getPoolStatus().accounts[0]!.credentialGeneration === 1 ? oldCredential : newCredential),
              source: 'pool',
            }),
            credentialUse: { lifecycle },
          }),
          async fetch => (await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            body: JSON.stringify({
              model: 'gpt-5.6-luna',
              _openaiInstructionAssembly: { instructions: 'Be precise.', inputMessages: [] },
            }),
          })).text(),
          { model: 'gpt-5.6-luna', thinkingConfig: { type: 'disabled' }, isCodexRequest: true, maxRetries: 2 },
        )) {}
        expect(sends).toEqual([`Bearer ${oldToken}`, `Bearer ${newToken}`])
        expect(refresh).not.toHaveBeenCalled()
        expect(getPoolStatus().accounts[0]).toMatchObject({ status: 'healthy', credentialGeneration: 2 })
      } finally {
        globalThis.fetch = originalFetch
        refresh.mockRestore()
        resetCodexCacheContext()
      }
    },
  )

  test('classifies header-only auth errors from deferred HTTP fallback', async () => {
    const accountId = 'acct_deferred_header_auth'
    const accessToken = createAccessToken(accountId)
    const conversationId = 'conv_deferred_header_auth'
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()

    globalThis.fetch = (async () =>
      new Response('', {
        status: 502,
        headers: {
          'x-openai-authorization-error': '401',
          'x-openai-ide-error-code': 'token_invalidated',
        },
      })) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [
        {
          type: 'response.output_item.done',
          item: { type: 'reasoning' },
        },
        { __close: { code: 1000, reason: 'connection closed' } },
      ],
    ]

    try {
      const response = await createCodexFetch(accessToken, conversationId, {
        resolveTokensForRequest: async () => ({
          accessToken,
          refreshToken: 'refresh-deferred-header-auth',
          expiresAt: Date.now() + 60 * 60_000,
          accountId,
          credentialGeneration: 1,
          credentialSource: 'config',
          credentialPath: '/test/codex-fetch-adapter-config.json',
          source: 'pool',
        }),
      })(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'gpt-5.6-luna',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [],
            },
          }),
        },
      )

      let thrown: unknown
      try {
        await response.text()
      } catch (error) {
        thrown = error
      }

      expect(thrown).toBeInstanceOf(CodexAccountAuthError)
      expect((thrown as CodexAccountAuthError).accountId).toBe(accountId)
      expect((thrown as CodexAccountAuthError).status).toBe(401)
      expect((thrown as CodexAccountAuthError).matchesCredential({ accessToken, credentialGeneration: 2 })).toBe(false)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conversationId)
      resetCodexCacheContext()
    }
  })

  test('deferred HTTP fallback revalidates the original credential generation before fetch', async () => {
    const accountId = 'acct_fallback_generation'
    const accessToken = createAccessToken(accountId)
    const conversationId = 'conv_fallback_generation'
    const directory = mkdtempSync(join(tmpdir(), 'codex-fallback-generation-'))
    const lifecycle = createCodexCredentialLifecycle({
      directory: join(directory, 'lifecycle'),
    })
    const originalFetch = globalThis.fetch
    let fakeWs: FakeWebSocket | undefined
    let httpFetches = 0

    globalThis.fetch = (async () => {
      httpFetches++
      return new Response('', { status: 200 })
    }) as unknown as typeof globalThis.fetch

    try {
      await lifecycle.withTransaction(
        accountId,
        { operationKind: 'login', operationId: 'login-fallback' },
        permit => {
          const prepared = lifecycle.prepareLogin(permit)
          if (prepared.status !== 'applied') {
            throw new Error('failed to prepare fallback test lifecycle')
          }
          const committed = lifecycle.commitLogin(permit, {
            expectedGeneration: prepared.record.credentialGeneration,
          })
          if (committed.status !== 'applied') {
            throw new Error('failed to commit fallback test lifecycle')
          }
        },
      )
      fakeWs = installFakeWs()
      fakeWs.responseBatches = [
        [
          {
            type: 'response.output_item.done',
            item: { type: 'reasoning' },
          },
          { __close: { code: 1000, reason: 'connection closed' } },
        ],
      ]
      const originalCredential = createCodexCredentialHandle({
        accountId,
        accessToken,
        refreshToken: 'refresh-fallback-generation',
        expiresAt: Date.now() + 60 * 60_000,
        credentialGeneration: 1,
        credentialSource: 'vault',
        credentialPath: join(directory, 'account.json'),
      })
      const response = await createCodexFetchProduction(
        originalCredential,
        conversationId,
        { credentialUse: { lifecycle } },
      )(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'gpt-5.6-luna',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [],
            },
          }),
        },
      )

      await lifecycle.withTransaction(
        accountId,
        { operationKind: 'sign_out', operationId: 'sign-out-before-fallback' },
        permit => {
          const signedOut = lifecycle.signOut(permit, {
            expectedGeneration: 1,
          })
          expect(signedOut.status).toBe('applied')
        },
      )

      await expect(response.text()).rejects.toBeInstanceOf(CodexAccountAuthError)
      expect(httpFetches).toBe(0)
      expect(originalCredential.credentialGeneration).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conversationId)
      resetCodexCacheContext()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('streaming HTTP model-404 retries over WebSocket on the next attempt', async () => {
    const accessToken = createAccessToken('acct_ws_retry')
    const conv = 'conv_ws_retry'
    const originalFetch = globalThis.fetch
    let httpCalls = 0
    globalThis.fetch = (async () => {
      httpCalls++
      return new Response(
        JSON.stringify({
          error: {
            message: 'Model not found gpt-5.6-luna',
            type: 'invalid_request_error',
            param: 'model',
          },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof globalThis.fetch

    const streamingBody = JSON.stringify({
      stream: true,
      model: 'claude-sonnet-4-6', // maps to gpt-5.6-luna
      _openaiInstructionAssembly: { instructions: 'Be precise.', inputMessages: [] },
    })

    try {
      // Attempt 1: sticky forces HTTP for this account → 404 → throws + clears sticky.
      _markStickyHttpFallbackForTest(conv, 'initial_ws_unavailable', 'acct_ws_retry')
      await expect(
        createCodexFetch(accessToken, conv)('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: streamingBody,
        }),
      ).rejects.toThrow(/retrying over WebSocket/i)
      expect(httpCalls).toBe(1)
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_ws_retry')).toBe(false)

      // Attempt 2 (what withRetry does): sticky cleared → WebSocket is used, succeeds.
      const fakeWs = installFakeWs()
      fakeWs.responseBatches = [
        [{ type: 'response.output_text.delta', delta: 'ws ok' }, completedWsResponse()],
      ]
      const res2 = await createCodexFetch(accessToken, conv)(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: streamingBody },
      )
      const body2 = await res2.text()
      expect(fakeWs.getSentCount()).toBeGreaterThan(0) // attempt 2 went over WebSocket
      expect(httpCalls).toBe(1) // and NOT over HTTP again
      expect(body2).toContain('event: message_stop')
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conv)
      resetCodexCacheContext()
    }
  })

  test('streaming HTTP 404 with an empty body still retries over WebSocket', async () => {
    const accessToken = createAccessToken('acct_ws_retry_empty')
    const conv = 'conv_ws_retry_empty'
    const originalFetch = globalThis.fetch
    let httpCalls = 0
    globalThis.fetch = (async () => {
      httpCalls++
      return new Response('', {
        status: 404,
        headers: { 'Content-Type': 'text/plain' },
      })
    }) as unknown as typeof globalThis.fetch

    const streamingBody = JSON.stringify({
      stream: true,
      model: 'claude-sonnet-4-6', // maps to gpt-5.6-luna
      _openaiInstructionAssembly: { instructions: 'Be precise.', inputMessages: [] },
    })

    try {
      // Attempt 1: sticky forces HTTP for this account -> 404 -> throws + clears sticky.
      _markStickyHttpFallbackForTest(conv, 'initial_ws_unavailable', 'acct_ws_retry_empty')
      await expect(
        createCodexFetch(accessToken, conv)('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: streamingBody,
        }),
      ).rejects.toThrow(/retrying over WebSocket/i)
      expect(httpCalls).toBe(1)
      expect(_hasStickyHttpFallbackForTest(conv, 'acct_ws_retry_empty')).toBe(false)

      // Attempt 2 (what withRetry does): sticky cleared -> WebSocket is used, succeeds.
      const fakeWs = installFakeWs()
      fakeWs.responseBatches = [
        [{ type: 'response.output_text.delta', delta: 'ws ok' }, completedWsResponse()],
      ]
      const res2 = await createCodexFetch(accessToken, conv)(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: streamingBody },
      )
      const body2 = await res2.text()
      expect(fakeWs.getSentCount()).toBeGreaterThan(0) // attempt 2 went over WebSocket
      expect(httpCalls).toBe(1) // and NOT over HTTP again
      expect(body2).toContain('event: message_stop')
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conv)
      resetCodexCacheContext()
    }
  })

  test('non-streaming HTTP model-404 does not claim a WebSocket retry', async () => {
    const accessToken = createAccessToken('acct_luna_nonstream')
    const conv = 'conv_luna_nonstream'
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'Model not found gpt-5.6-luna',
            type: 'invalid_request_error',
            param: 'model',
          },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof globalThis.fetch

    try {
      // Non-streaming has no WebSocket path in this adapter, so the 404 must surface
      // as a plain response (unchanged) rather than a spurious "retry over WebSocket"
      // that would loop back to HTTP forever.
      const response = await createCodexFetch(accessToken, conv)(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: false,
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: { instructions: 'x', inputMessages: [] },
          }),
        },
      )
      expect(response.status).toBe(404)
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('translateToCodexBody preserves function tool strictness and custom tool metadata', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        {
          name: 'strict_tool',
          description: 'Strict tool',
          input_schema: { type: 'object', properties: {} },
          strict: true,
        },
        {
          name: 'loose_tool',
          description: 'Loose tool',
          input_schema: { type: 'object', properties: {} },
          strict: false,
        },
        {
          name: 'legacy_tool',
          description: 'Legacy tool',
          input_schema: { type: 'object', properties: {} },
        },
        {
          name: 'Apply_patch',
          description: 'Apply patches using V4A diff format.',
          input_schema: { type: 'object', properties: {} },
          openai_tool_type: 'custom',
          openai_tool_format: {
            type: 'grammar',
            syntax: 'lark',
            definition: 'start: /(.|\\n)*/',
          },
        },
      ],
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [],
      },
    })

    expect(codexBody.tools).toEqual([
      {
        type: 'function',
        name: 'strict_tool',
        description: 'Strict tool',
        parameters: { type: 'object', properties: {} },
        strict: true,
      },
      {
        type: 'function',
        name: 'loose_tool',
        description: 'Loose tool',
        parameters: { type: 'object', properties: {} },
        strict: false,
      },
      {
        type: 'function',
        name: 'legacy_tool',
        description: 'Legacy tool',
        parameters: { type: 'object', properties: {} },
        strict: null,
      },
      {
        type: 'custom',
        name: 'Apply_patch',
        description: 'Apply patches using V4A diff format.',
        format: {
          type: 'grammar',
          syntax: 'lark',
          definition: 'start: /(.|\\n)*/',
        },
      },
    ])
  })

  test('translateToCodexBody sends Anthropic web search schema as OpenAI hosted web_search', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          allowed_domains: ['openai.com', 'platform.openai.com'],
          max_uses: 8,
        },
      ],
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [],
      },
    })

    expect(codexBody.tools).toEqual([
      {
        type: 'web_search',
        external_web_access: true,
        filters: {
          allowed_domains: ['openai.com', 'platform.openai.com'],
        },
      },
    ])
    expect(codexBody.include).toEqual(['web_search_call.action.sources'])
  })

  test('translateToCodexBody rejects blocked_domains on Anthropic web search schema', () => {
    expect(() =>
      translateToCodexBody({
        model: 'claude-sonnet-4-6',
        tools: [
          {
            type: 'web_search_20250305',
            name: 'web_search',
            blocked_domains: ['evil.example.com'],
          },
        ],
        _openaiInstructionAssembly: {
          instructions: 'test instructions',
          inputMessages: [],
        },
      }),
    ).toThrow(/blocked_domains/)
  })

  test('translateToCodexBody passes Anthropic tool_choice through to Codex', () => {
    const forcedWebSearch = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        { type: 'web_search_20250305', name: 'web_search' },
      ],
      tool_choice: { type: 'tool', name: 'web_search' },
      _openaiInstructionAssembly: { instructions: 's', inputMessages: [] },
    }).codexBody
    expect(forcedWebSearch.tool_choice).toEqual({ type: 'web_search' })

    const forcedFunction = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        {
          name: 'lookup',
          description: 'd',
          input_schema: { type: 'object', properties: {} },
        },
      ],
      tool_choice: { type: 'tool', name: 'lookup' },
      _openaiInstructionAssembly: { instructions: 's', inputMessages: [] },
    }).codexBody
    expect(forcedFunction.tool_choice).toEqual({ type: 'function', name: 'lookup' })

    const anyChoice = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tool_choice: { type: 'any' },
      _openaiInstructionAssembly: { instructions: 's', inputMessages: [] },
    }).codexBody
    expect(anyChoice.tool_choice).toBe('required')

    const noneChoice = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tool_choice: { type: 'none' },
      _openaiInstructionAssembly: { instructions: 's', inputMessages: [] },
    }).codexBody
    expect(noneChoice.tool_choice).toBe('none')

    const defaultChoice = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      _openaiInstructionAssembly: { instructions: 's', inputMessages: [] },
    }).codexBody
    expect(defaultChoice.tool_choice).toBe('auto')
  })

  test('translateToCodexBody replaces filtered StructuredOutput with native JSON schema', () => {
    const schema = {
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
      additionalProperties: false,
    }
    const body = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        {
          name: SYNTHETIC_OUTPUT_TOOL_NAME,
          description: 'Return structured output',
          input_schema: schema,
        },
      ],
      tool_choice: { type: 'tool', name: SYNTHETIC_OUTPUT_TOOL_NAME },
      output_config: {
        format: { type: 'json_schema', schema },
      },
      _openaiInstructionAssembly: { instructions: 's', inputMessages: [] },
    }).codexBody

    expect(body.tool_choice).toBe('auto')
    expect(body.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'cat_code_output',
        schema,
        strict: true,
      },
    })
    expect(
      Array.isArray(body.tools)
        ? body.tools.some(tool => tool.name === SYNTHETIC_OUTPUT_TOOL_NAME)
        : false,
    ).toBe(false)
  })

  test('translateToCodexBody preserves reasoning include when thinking is disabled and web search is enabled', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
        },
      ],
      thinking: { type: 'disabled' },
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [],
      },
    })

    expect(codexBody.reasoning).toEqual({ effort: 'none' })
    expect(codexBody.include).toEqual([
      'reasoning.encrypted_content',
      'web_search_call.action.sources',
    ])
  })


  test.each([
    ['gpt-5.6-terra', 'terra', false],
    ['gpt-6.1-sol', 'sol', { type: 'disabled' }],
    ['gpt-6-astra', 'astra', { type: 'disabled' }],
    ['gpt-6.2-astra', 'astra', { type: 'disabled' }],
  ] as const)('translates %s to current %s and uses its disabled-thinking effort', (legacy, family, thinking) => {
    const release = currentCodexRelease(family)
    const { codexBody } = translateToCodexBody({
      model: legacy,
      thinking,
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [],
      },
    })

    expect(codexBody).toMatchObject({
      model: release.wireId ?? release.id,
      reasoning: { effort: release.minimalOnWire ?? 'minimal' },
    })
  })

  test('mapEffortToCodex maps explicit minimal to none for Luna and GPT-5.6 models', () => {
    expect(mapEffortToCodex('minimal', 'gpt-6-luna')).toBe('none')
    expect(mapEffortToCodex('minimal', 'gpt-6.1-terra')).toBe('none')
    expect(mapEffortToCodex('minimal', 'gpt-5.6-luna')).toBe('none')
  })

  test('mapEffortToCodex preserves supported reasoning levels', () => {
    expect(mapEffortToCodex('minimal', 'gpt-6.2-sol')).toBe('low')
    expect(mapEffortToCodex('xhigh', 'gpt-6.2-sol')).toBe('xhigh')
    expect(mapEffortToCodex('max', 'gpt-6.2-sol')).toBe('max')
    expect(mapEffortToCodex('ultra', 'gpt-6.2-sol')).toBe('ultra')
    expect(mapEffortToCodex('max', 'gpt-6.1-terra')).toBe('max')
    expect(mapEffortToCodex('ultra', 'gpt-6.1-terra')).toBe('max')
    expect(mapEffortToCodex('max', 'gpt-6-luna')).toBe('max')
    expect(mapEffortToCodex('ultra', 'gpt-6-luna')).toBeUndefined()
  })

  test('translateToCodexBody merges web search sources include with reasoning include', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: 8,
        },
      ],
      output_config: { effort: 'low' },
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [],
      },
    })

    expect(codexBody.reasoning).toEqual({ effort: 'low', summary: 'auto' })
    expect(codexBody.include).toEqual([
      'reasoning.encrypted_content',
      'web_search_call.action.sources',
    ])
  })

  test('translateToCodexBody preserves multimodal tool_result output', () => {
    const { codexBody } = translateToCodexBody({
      model: 'claude-sonnet-4-6',
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_image_tool',
                name: 'vision_tool',
                input: {},
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_image_tool',
                content: [
                  { type: 'text', text: 'caption' },
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/png',
                      data: 'ZmFrZQ==',
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    })

    const toolItems = (codexBody.input as Array<Record<string, unknown>>).filter(item =>
      item.type === 'function_call' || item.type === 'function_call_output')
    expect(toolItems).toEqual([
      {
        type: 'function_call',
        call_id: 'call_image_tool',
        name: 'vision_tool',
        arguments: '{}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_image_tool',
        output: [
          { type: 'input_text', text: 'caption' },
          {
            type: 'input_image',
            image_url: 'data:image/png;base64,ZmFrZQ==',
          },
        ],
      },
    ])
  })

  test('translateCodexStreamToAnthropic normalizes custom Apply_patch tool calls', async () => {
    const codexResponse = new Response(
      [
        'event: response.output_item.added',
        `data: ${JSON.stringify({
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            id: 'item_apply_patch_1',
            type: 'custom_tool_call',
            call_id: 'call_apply_patch_1',
            name: 'Apply_patch',
            input: '',
          },
        })}`,
        '',
        'event: response.custom_tool_call_input.delta',
        `data: ${JSON.stringify({
          type: 'response.custom_tool_call_input.delta',
          item_id: 'item_apply_patch_1',
          delta: '*** Begin Patch\\n*** Update File: src/example.ts\\n@@ line\\n-line\\n+line changed\\n',
        })}`,
        '',
        'event: response.custom_tool_call_input.done',
        `data: ${JSON.stringify({
          type: 'response.custom_tool_call_input.done',
          item_id: 'item_apply_patch_1',
          input: '*** Begin Patch\\n*** Update File: src/example.ts\\n@@ line\\n-line\\n+line changed\\n*** End Patch',
        })}`,
        '',
        'event: response.output_item.done',
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: 'item_apply_patch_1',
            type: 'custom_tool_call',
            call_id: 'call_apply_patch_1',
            name: 'Apply_patch',
            input: '*** Begin Patch\\n*** Update File: src/example.ts\\n@@ line\\n-line\\n+line changed\\n*** End Patch',
          },
        })}`,
        '',
        'event: response.completed',
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        })}`,
        '',
      ].join('\n'),
      {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      },
    )

    const anthropicResponse = await translateCodexStreamToAnthropic(
      codexResponse,
      'gpt-5.6-luna',
    )
    const body = await anthropicResponse.text()

    expect(body).toContain('event: content_block_start')
    expect(body).toContain('"type":"tool_use"')
    expect(body).toContain('"id":"call_apply_patch_1"')
    expect(body).toContain('"name":"Apply_patch"')
    expect(body).toContain('"type":"input_json_delta"')
    expect(body).toContain('*** Begin Patch')
    expect(body).toContain('*** Update File: src/example.ts')
    expect(body).toContain('event: content_block_stop')
    expect(body).toContain('"stop_reason":"tool_use"')
    expect(body).toContain('event: message_stop')
  })

  test('translateCodexStreamToAnthropic converts OpenAI web_search_call into Anthropic server tool blocks', async () => {
    const codexResponse = new Response(
      [
        'event: response.output_item.done',
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: 'ws_123',
            type: 'web_search_call',
            status: 'completed',
            action: {
              type: 'search',
              query: 'OpenAI Responses web_search',
              sources: [
                {
                  type: 'url',
                  title: 'Web search - OpenAI API',
                  url: 'https://platform.openai.com/docs/guides/tools-web-search',
                },
              ],
            },
          },
        })}`,
        '',
        'event: response.output_text.delta',
        `data: ${JSON.stringify({
          type: 'response.output_text.delta',
          delta: 'OpenAI supports hosted web search.',
        })}`,
        '',
        'event: response.output_item.done',
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: 'OpenAI supports hosted web search.',
                annotations: [
                  {
                    type: 'url_citation',
                    start_index: 17,
                    end_index: 35,
                    title: 'Web search - OpenAI API',
                    url: 'https://platform.openai.com/docs/guides/tools-web-search',
                  },
                ],
              },
            ],
            status: 'completed',
          },
        })}`,
        '',
        'event: response.completed',
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        })}`,
        '',
      ].join('\n'),
      {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      },
    )

    const anthropicResponse = await translateCodexStreamToAnthropic(
      codexResponse,
      'gpt-5.6-luna',
    )
    const body = await anthropicResponse.text()

    expect(body).toContain('"type":"server_tool_use"')
    expect(body).toContain('"id":"ws_123"')
    expect(body).toContain('"name":"web_search"')
    expect(body).toContain('"type":"input_json_delta"')
    expect(body).toContain('OpenAI Responses web_search')
    expect(body).toContain('"type":"web_search_tool_result"')
    expect(body).toContain('Web search - OpenAI API')
    expect(body).toContain('https://platform.openai.com/docs/guides/tools-web-search')
    expect(body).toContain('OpenAI supports hosted web search.')
    expect(body).toContain('"stop_reason":"end_turn"')
  })

  test('translateCodexStreamToAnthropic keeps stop_reason=end_turn for web_search-only output and uses tool_use when a real function call follows', async () => {
    const searchOnly = new Response(
      [
        'event: response.output_item.done',
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: 'ws_only',
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', query: 'q', sources: [] },
          },
        })}`,
        '',
        'event: response.completed',
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        })}`,
        '',
      ].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )

    const searchOnlyBody = await (
      await translateCodexStreamToAnthropic(searchOnly, 'gpt-5.6-luna')
    ).text()
    expect(searchOnlyBody).toContain('"stop_reason":"end_turn"')

    const mixed = new Response(
      [
        'event: response.output_item.done',
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: 'ws_first',
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', query: 'q', sources: [] },
          },
        })}`,
        '',
        'event: response.output_item.added',
        `data: ${JSON.stringify({
          type: 'response.output_item.added',
          output_index: 1,
          item: {
            id: 'item_fn',
            type: 'function_call',
            call_id: 'call_fn',
            name: 'lookup',
            arguments: '',
          },
        })}`,
        '',
        'event: response.function_call_arguments.delta',
        `data: ${JSON.stringify({
          type: 'response.function_call_arguments.delta',
          item_id: 'item_fn',
          delta: '{"x":1}',
        })}`,
        '',
        'event: response.function_call_arguments.done',
        `data: ${JSON.stringify({
          type: 'response.function_call_arguments.done',
          item_id: 'item_fn',
          arguments: '{"x":1}',
        })}`,
        '',
        'event: response.output_item.done',
        `data: ${JSON.stringify({
          type: 'response.output_item.done',
          item: {
            id: 'item_fn',
            type: 'function_call',
            call_id: 'call_fn',
            name: 'lookup',
            arguments: '{"x":1}',
          },
        })}`,
        '',
        'event: response.completed',
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        })}`,
        '',
      ].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )

    const mixedBody = await (
      await translateCodexStreamToAnthropic(mixed, 'gpt-5.6-luna')
    ).text()
    expect(mixedBody).toContain('"type":"server_tool_use"')
    expect(mixedBody).toContain('"id":"ws_first"')
    expect(mixedBody).toContain('"type":"tool_use"')
    expect(mixedBody).toContain('"id":"call_fn"')
    expect(mixedBody).toContain('"stop_reason":"tool_use"')
  })

  test('createCodexFetch completes streamed responses without referencing undefined account state', async () => {
    const accessToken = createAccessToken('acct_test_streaming')
    const fetchCalls: Array<{ input: RequestInfo | URL, init?: RequestInit }> = []
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ input, init })

      return new Response(
        [
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 10,
                output_tokens: 4,
                input_tokens_details: { cached_tokens: 3 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_http_direct', 'test')
      const abortController = new AbortController()
      const response = await createCodexFetch(accessToken, 'conv_http_direct')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          signal: abortController.signal,
          body: JSON.stringify({
            stream: true,
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [],
            },
          }),
        },
      )

      const body = await response.text()
      expect(fetchCalls).toHaveLength(1)
      expect(fetchCalls[0]?.input).toBe('https://chatgpt.com/backend-api/codex/responses')
      expect(fetchCalls[0]?.init?.headers).toMatchObject({
        Authorization: `Bearer ${accessToken}`,
        'chatgpt-account-id': 'acct_test_streaming',
      })
      const forwardedSignal = fetchCalls[0]?.init?.signal
      expect(forwardedSignal?.aborted).toBe(false)
      abortController.abort()
      expect(forwardedSignal?.aborted).toBe(true)
      expect(forwardedSignal?.reason).toBe(abortController.signal.reason)
      expect(body).toContain('event: message_stop')
      expect(body).toContain('"input_tokens":7')
      expect(body).toContain('"cache_read_input_tokens":3')
      // Invariant: emitted input_tokens + cache_read_input_tokens == original OpenAI input_tokens (10)
      // (adapter converts inclusive→exclusive semantics by subtracting cached from input)
      expect(body).toContain('"cache_creation_input_tokens":0')
      expect(body).not.toContain('currentAccountId is not defined')
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch times out HTTP streams before initial visible output', async () => {
    const accessToken = createAccessToken('acct_test_initial_timeout')
    const originalFetch = globalThis.fetch
    const originalTimeout = process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
    const encoder = new TextEncoder()
    let interval: ReturnType<typeof setInterval> | undefined
    let cancelCount = 0

    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '20'
    globalThis.fetch = (async () => {
      return new Response(
        new ReadableStream({
          start(controller) {
            const sendHeartbeat = () => {
              controller.enqueue(
                encoder.encode(
                  [
                    'event: response.created',
                    `data: ${JSON.stringify({ type: 'response.created' })}`,
                    '',
                  ].join('\n'),
                ),
              )
            }
            sendHeartbeat()
            interval = setInterval(sendHeartbeat, 5)
          },
          cancel() {
            cancelCount++
            if (interval) clearInterval(interval)
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_initial_timeout', 'test')
      await expect(
        createCodexFetch(accessToken, 'conv_initial_timeout')(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              stream: true,
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          },
        ),
      ).rejects.toThrow('no visible output')
      expect(cancelCount).toBe(1)
    } finally {
      if (interval) clearInterval(interval)
      if (originalTimeout === undefined) {
        delete process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
      } else {
        process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = originalTimeout
      }
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch sends hosted web_search and returns normalized web search stream blocks on HTTP path', async () => {
    const accessToken = createAccessToken('acct_test_web_search')
    const originalFetch = globalThis.fetch
    const fetchCalls: Array<{ input: RequestInfo | URL, init?: RequestInit }> = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ input, init })

      return new Response(
        [
          'event: response.output_item.done',
          `data: ${JSON.stringify({
            type: 'response.output_item.done',
            item: {
              id: 'ws_456',
              type: 'web_search_call',
              status: 'completed',
              action: {
                type: 'search',
                query: 'OpenAI native web search',
                sources: [
                  {
                    type: 'url',
                    title: 'OpenAI web search docs',
                    url: 'https://platform.openai.com/docs/guides/tools-web-search',
                  },
                ],
              },
            },
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 10,
                output_tokens: 4,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_web_search_http', 'test')
      const response = await createCodexFetch(accessToken, 'conv_web_search_http')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'claude-sonnet-4-6',
            tools: [
              {
                type: 'web_search_20250305',
                name: 'web_search',
                allowed_domains: ['platform.openai.com'],
                max_uses: 8,
              },
            ],
            _openaiInstructionAssembly: {
              instructions: 'Perform a web search.',
              inputMessages: [{ role: 'user', content: 'search docs' }],
            },
          }),
        },
      )

      const requestBody = JSON.parse(String(fetchCalls[0]?.init?.body))
      expect(requestBody.tools).toEqual([
        {
          type: 'web_search',
          external_web_access: true,
          filters: { allowed_domains: ['platform.openai.com'] },
        },
      ])
      expect(requestBody.include).toEqual(['web_search_call.action.sources'])

      const body = await response.text()
      expect(body).toContain('"type":"server_tool_use"')
      expect(body).toContain('"type":"web_search_tool_result"')
      expect(body).toContain('OpenAI web search docs')
      expect(body).toContain('https://platform.openai.com/docs/guides/tools-web-search')
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test.each([
    {
      label: 'reference-only success',
      content: [
        { type: 'tool_reference', tool_name: 'mcp__calendar__search' },
        { type: 'tool_reference', tool_name: 'mcp__calendar__create' },
      ],
      expected: [
        { type: 'input_text', text: 'Loaded tool: mcp__calendar__search' },
        { type: 'input_text', text: 'Loaded tool: mcp__calendar__create' },
      ],
    },
    {
      label: 'success with neighboring text',
      content: [
        { type: 'text', text: 'Search completed.' },
        { type: 'tool_reference', tool_name: 'mcp__calendar__search' },
      ],
      expected: [
        { type: 'input_text', text: 'Search completed.' },
        { type: 'input_text', text: 'Loaded tool: mcp__calendar__search' },
      ],
    },
    {
      label: 'no matches',
      content: 'No matching deferred tools found',
      expected: 'No matching deferred tools found',
    },
  ])('createCodexFetch delivers ToolSearch feedback in outbound JSON ($label)', async ({ content, expected }) => {
    const accessToken = createAccessToken('acct_test_tool_search_feedback')
    const originalFetch = globalThis.fetch
    const requests: Array<{ input: RequestInfo | URL, body: Record<string, unknown> }> = []
    globalThis.fetch = withFetchPreconnect(async (input, init) => {
      requests.push({ input, body: JSON.parse(String(init?.body)) })
      const events = [
        { type: 'response.output_text.delta', delta: 'Tools loaded.' },
        completedWsResponse('resp_tool_search_feedback'),
      ]
      return new Response(events.map(event =>
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      ).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })

    try {
      const response = await createCodexFetch(accessToken, 'conv_tool_search_feedback')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            model: 'gpt-5.6-terra',
            _openaiInstructionAssembly: {
              instructions: 'Load a deferred calendar tool.',
              inputMessages: [
                {
                  role: 'assistant',
                  content: [{ type: 'tool_use', id: 'call_search', name: 'ToolSearch', input: { query: 'calendar' } }],
                },
                {
                  role: 'user',
                  content: [{ type: 'tool_result', tool_use_id: 'call_search', content }],
                },
              ],
            },
          }),
        },
      )
      await response.text()
      expect(requests).toHaveLength(1)
      expect(requests[0]?.input).toBe('https://chatgpt.com/backend-api/codex/responses')
      const input = requests[0]?.body.input as Array<Record<string, unknown>>
      expect(input.find(item => item.type === 'function_call_output')).toEqual({
        type: 'function_call_output',
        call_id: 'call_search',
        output: expected,
      })
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch returns JSON for non-streaming custom tool calls on HTTP path', async () => {
    const accessToken = createAccessToken('acct_test_nonstream_tool')
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async () => {
      return new Response(
        [
          'event: response.output_item.added',
          `data: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'item_apply_patch_1',
              type: 'custom_tool_call',
              call_id: 'call_apply_patch_1',
              name: 'Apply_patch',
              input: '',
            },
          })}`,
          '',
          'event: response.custom_tool_call_input.delta',
          `data: ${JSON.stringify({
            type: 'response.custom_tool_call_input.delta',
            item_id: 'item_apply_patch_1',
            delta: '*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n',
          })}`,
          '',
          'event: response.custom_tool_call_input.done',
          `data: ${JSON.stringify({
            type: 'response.custom_tool_call_input.done',
            item_id: 'item_apply_patch_1',
            input: '*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch',
          })}`,
          '',
          'event: response.output_item.done',
          `data: ${JSON.stringify({
            type: 'response.output_item.done',
            item: {
              id: 'item_apply_patch_1',
              type: 'custom_tool_call',
              call_id: 'call_apply_patch_1',
              name: 'Apply_patch',
              input: '*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch',
            },
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_nonstream_tool',
              usage: {
                input_tokens: 10,
                output_tokens: 4,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_nonstream_tool', 'test')
      const response = await createCodexFetch(accessToken, 'conv_nonstream_tool')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            tools: [
              {
                name: 'Apply_patch',
                description: 'Apply patches.',
                input_schema: { type: 'object', properties: {} },
                openai_tool_type: 'custom',
                openai_tool_format: {
                  type: 'grammar',
                  syntax: 'lark',
                  definition: 'start: /(.|\\n)*/',
                },
              },
            ],
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [{ role: 'user', content: 'patch it' }],
            },
          }),
        },
      )

      expect(response.headers.get('Content-Type')).toContain('application/json')
      const body = await response.json()
      expect(body.id).toBe('resp_nonstream_tool')
      expect(body.content).toEqual([
        {
          type: 'tool_use',
          id: 'call_apply_patch_1',
          name: 'Apply_patch',
          input: '*** Begin Patch\n*** Update File: src/example.ts\n@@\n-old\n+new\n*** End Patch',
        },
      ])
      expect(body.stop_reason).toBe('tool_use')
      expect(body.usage).toMatchObject({
        input_tokens: 10,
        output_tokens: 4,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      })
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch returns object input for non-streaming function tool calls', async () => {
    const accessToken = createAccessToken('acct_test_nonstream_function_tool')
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async () => {
      return new Response(
        [
          'event: response.output_item.added',
          `data: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'item_read_1',
              type: 'function_call',
              call_id: 'call_read_1',
              name: 'Read',
              arguments: '',
            },
          })}`,
          '',
          'event: response.function_call_arguments.delta',
          `data: ${JSON.stringify({
            type: 'response.function_call_arguments.delta',
            item_id: 'item_read_1',
            delta: '{"file_path":"/tmp/example.ts"}',
          })}`,
          '',
          'event: response.function_call_arguments.done',
          `data: ${JSON.stringify({
            type: 'response.function_call_arguments.done',
            item_id: 'item_read_1',
            arguments: '{"file_path":"/tmp/example.ts"}',
          })}`,
          '',
          'event: response.output_item.done',
          `data: ${JSON.stringify({
            type: 'response.output_item.done',
            item: {
              id: 'item_read_1',
              type: 'function_call',
              call_id: 'call_read_1',
              name: 'Read',
              arguments: '{"file_path":"/tmp/example.ts"}',
            },
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_nonstream_function_tool',
              usage: {
                input_tokens: 10,
                output_tokens: 4,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_nonstream_function_tool', 'test')
      const response = await createCodexFetch(
        accessToken,
        'conv_nonstream_function_tool',
      )('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          tools: [
            {
              name: 'Read',
              description: 'Read a file.',
              input_schema: {
                type: 'object',
                properties: { file_path: { type: 'string' } },
              },
            },
          ],
          _openaiInstructionAssembly: {
            instructions: 'Be precise.',
            inputMessages: [{ role: 'user', content: 'read it' }],
          },
        }),
      })

      const body = await response.json()
      expect(body.id).toBe('resp_nonstream_function_tool')
      expect(body.content).toEqual([
        {
          type: 'tool_use',
          id: 'call_read_1',
          name: 'Read',
          input: { file_path: '/tmp/example.ts' },
        },
      ])
      expect(body.stop_reason).toBe('tool_use')
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('non-streaming HTTP drops both malformed and unsealed calls without dropping a later completed call', async () => {
    const originalFetch = globalThis.fetch
    const makeCall = (id: string) => ({ type: 'function_call', id, call_id: id, name: 'Poll' })
    const partial = makeCall('unsealed')
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: partial },
      { type: 'response.function_call_arguments.delta', item_id: partial.id, delta: '{}' },
      { type: 'response.output_item.done', output_index: 1, item: { ...makeCall('invalid'), arguments: '[]' } },
      { type: 'response.output_item.done', output_index: 2, item: { ...makeCall('valid'), arguments: '' } },
      { type: 'response.completed', response: { id: 'resp_nonstream_mixed_tools' } },
    ]
    globalThis.fetch = withFetchPreconnect(async () => new Response(events.map(event =>
      `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      }))
    try {
      const conversationId = 'conv_nonstream_mixed_tools'
      _markStickyHttpFallbackForTest(conversationId, 'test')
      const response = await createCodexFetch(createAccessToken('acct_nonstream_mixed_tools'), conversationId)(
        'https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: JSON.stringify({
            stream: false, model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: { instructions: 'Test', inputMessages: [{ role: 'user', content: 'start' }] },
          }),
        },
      )
      expect(await response.json()).toMatchObject({
        content: [{ type: 'tool_use', id: 'valid', name: 'Poll', input: {} }],
        stop_reason: 'tool_use',
        codex_tool_call_issue: 'rejected',
      })
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch returns JSON for non-streaming text-only HTTP responses', async () => {
    const accessToken = createAccessToken('acct_test_nonstream_text')
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async () => {
      return new Response(
        [
          'event: response.output_text.delta',
          `data: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'hello from fallback',
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_nonstream_text',
              usage: {
                input_tokens: 8,
                output_tokens: 3,
                input_tokens_details: { cached_tokens: 2 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_nonstream_text', 'test')
      const response = await createCodexFetch(accessToken, 'conv_nonstream_text')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [{ role: 'user', content: 'say hello' }],
            },
          }),
        },
      )

      expect(response.headers.get('Content-Type')).toContain('application/json')
      const body = await response.json()
      expect(body.id).toBe('resp_nonstream_text')
      expect(body.content).toEqual([
        {
          type: 'text',
          text: 'hello from fallback',
        },
      ])
      expect(body.stop_reason).toBe('end_turn')
      expect(body.usage).toMatchObject({
        input_tokens: 6,
        output_tokens: 3,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 2,
      })
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  // The adapter used to surface assistant text only from
  // response.output_text.delta. A response whose message text arrives whole in
  // terminal events was silently discarded while still reporting
  // response.completed. See
  // docs/reports/2026-08-28-codex-adapter-terminal-text-drop.md.
  const terminalTextResponse = (events: Array<Record<string, unknown>>, id: string, malformedFrame = false, output?: unknown[]) =>
    new Response(
      [
        ...(malformedFrame ? ['data: {', ''] : []),
        ...events.flatMap(event => [
          `event: ${event.type as string}`,
          `data: ${JSON.stringify(event)}`,
          '',
        ]),
        'event: response.completed',
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: { id, output, usage: { input_tokens: 8, output_tokens: 4 } },
        })}`,
        '',
      ].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )

  const runTerminalTextFetch = async (
    conversationId: string,
    events: Array<Record<string, unknown>>,
    malformedFrame = false,
    output?: unknown[],
  ) => {
    const accessToken = createAccessToken(`acct_${conversationId}`)
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      terminalTextResponse(events, `resp_${conversationId}`, malformedFrame, output)) as unknown as typeof globalThis.fetch
    try {
      _markStickyHttpFallbackForTest(conversationId, 'test')
      const response = await createCodexFetch(accessToken, conversationId)(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [{ role: 'user', content: 'say hello' }],
            },
          }),
        },
      )
      return await response.json()
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  }

  test.each([
    { label: 'matching', closing: '}', malformedFrame: false, comparison: 'matched' },
    { label: 'different', closing: '', malformedFrame: true, comparison: 'mismatch' },
  ])('review diagnostics compare $label terminal text without changing emitted text', async ({ label, closing, malformedFrame, comparison }) => {
    const diagnostics: CodexReviewDiagnostics = { phase: 'not_observed', terminalText: 'not_compared', droppedSseFrames: 0 }
    const first = '{"decision":"allow","risk":"low","rationale":"\ud83d'
    const second = '\udc31"'
    const position = { output_index: 0, content_index: 0 }
    const body = await withCodexReviewDiagnostics(diagnostics, () => runTerminalTextFetch(`review_${label}`, [
      { type: 'response.output_text.delta', ...position, delta: first },
      { type: 'response.output_text.delta', ...position, delta: second + closing },
      { type: 'response.output_text.done', ...position, text: first + second + '}' },
    ], malformedFrame))
    expect(body.stop_reason).toBe('end_turn')
    expect(body.content).toEqual([{ type: 'text', text: first + second + closing }])
    expect(diagnostics).toEqual({ phase: 'completed', terminalText: comparison, droppedSseFrames: Number(malformedFrame) })
  })

  test('message phases survive streaming and terminal-only text without merging commentary into the answer', async () => {
    const body = await runTerminalTextFetch('conv_message_phases', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'update', phase: 'commentary' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Checking.' },
      { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'answer', phase: 'final_answer' } },
      { type: 'response.output_text.delta', output_index: 1, content_index: 0, delta: 'Answer.' },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'answer', phase: 'final_answer', content: [] } },
      { type: 'response.output_item.done', output_index: 2, item: { type: 'message', id: 'terminal', phase: 'final_answer', content: [{ type: 'output_text', text: 'More answer.' }] } },
      { type: 'response.output_item.added', output_index: 3, item: { type: 'message', phase: 'unknown' } },
      { type: 'response.output_text.delta', output_index: 3, content_index: 0, delta: 'Untagged.' },
    ])
    expect(body.content).toEqual([
      { type: 'text', text: 'Checking.', phase: 'commentary' },
      { type: 'text', text: 'Answer.', phase: 'final_answer' },
      { type: 'text', text: 'More answer.', phase: 'final_answer' },
      { type: 'text', text: 'Untagged.' },
    ])
  })

  test('non-streaming replies keep phases first supplied by the completed items', async () => {
    const position = { output_index: 1, content_index: 0 }
    const body = await runTerminalTextFetch('conv_late_phases', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'update' } },
      { type: 'response.output_text.delta', item_id: 'update', content_index: 0, delta: 'Checking.' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', phase: 'commentary', content: [] } },
      { type: 'response.output_text.delta', ...position, delta: '{"decision":' },
      { type: 'response.output_text.delta', ...position, delta: '"deny"}' },
      { type: 'response.output_item.done', output_index: 1, item: {
        type: 'message', id: 'answer', phase: 'final_answer', content: [{ type: 'output_text', text: '{"decision":"deny"}' }],
      } },
    ])
    expect(body.content).toEqual([
      { type: 'text', text: 'Checking.', phase: 'commentary' },
      { type: 'text', text: '{"decision":"deny"}', phase: 'final_answer' },
    ])
  })

  test('a review-shaped comment stays commentary even if the phase arrives after its text', async () => {
    const text = '{"decision":"deny","risk":"high","rationale":"Example."}'
    const body = await runTerminalTextFetch('conv_comment_only', [
      { type: 'response.output_text.done', item_id: 'comment', content_index: 0, text },
      { type: 'response.output_item.done', item: { type: 'message', id: 'comment', phase: 'commentary', content: [] } },
    ])
    expect(body.content).toEqual([{ type: 'text', text, phase: 'commentary' }])
  })

  test('completion phases apply only to matching provider items even without item boundaries', async () => {
    const body = await runTerminalTextFetch('conv_terminal_phases', [
      { type: 'response.output_text.delta', item_id: 'progress', output_index: 1, content_index: 0, delta: 'Checking.' },
      { type: 'response.output_text.delta', item_id: 'answer', output_index: 2, content_index: 0, delta: 'Ready.' },
      { type: 'response.output_text.delta', item_id: 'different', output_index: 3, content_index: 0, delta: 'Other.' },
    ], false, [
      { type: 'reasoning' },
      { type: 'message', id: 'progress', phase: 'commentary' },
      { type: 'message', id: 'answer', phase: 'final_answer' },
      { type: 'message', id: 'unrelated', phase: 'final_answer' },
    ])
    expect(body.content).toEqual([
      { type: 'text', text: 'Checking.', phase: 'commentary' },
      { type: 'text', text: 'Ready.', phase: 'final_answer' },
      { type: 'text', text: 'Other.' },
    ])
  })

  test('text first identified by item ID is not repeated when its output index arrives', async () => {
    const events = [
      { type: 'response.output_text.delta', item_id: 'first', content_index: 0, delta: 'Once.' },
      { type: 'response.output_text.done', item_id: 'first', output_index: 0, content_index: 0, text: 'Once.' },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: 'Once.' }] } },
      { type: 'response.output_item.done', output_index: 1, item: { type: 'message', content: [{ type: 'output_text', text: 'Once.' }] } },
    ]
    const body = await runTerminalTextFetch('conv_late_index', events)
    expect(body.content).toEqual([{ type: 'text', text: 'Once.' }, { type: 'text', text: 'Once.' }])
    const stream = translateCodexWsStreamToAnthropic((async function* () {
      yield* events
      yield { type: 'response.completed', response: { id: 'resp_late_index' } }
    })(), 'gpt-5')
    expect((await stream.text()).match(/"text":"Once\."/g)).toHaveLength(2)
  })

  test.each([true, false])('linking separate ID and index events preserves emitted text (ID first: %s)', async idFirst => {
    const id = 'update'
    const item = { type: 'message', phase: 'commentary' }
    const body = await runTerminalTextFetch(`conv_link_${idFirst}`, [
      { type: 'response.output_item.added', ...(idFirst ? { item: { ...item, id } } : { item, output_index: 0 }) },
      { type: 'response.output_text.delta', ...(idFirst ? { output_index: 0 } : { item_id: id }), content_index: 0, delta: 'Once.' },
      { type: 'response.output_text.done', item_id: id, output_index: 0, content_index: 0, text: 'Once.' },
    ])
    expect(body.content).toEqual([{ type: 'text', text: 'Once.', phase: 'commentary' }])
  })

  test('distinct message IDs at a reused output index keep their own text and phase', async () => {
    const body = await runTerminalTextFetch('conv_reused_index', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'a', phase: 'commentary' } },
      { type: 'response.output_text.delta', output_index: 0, item_id: 'a', content_index: 0, delta: 'Checking.' },
      { type: 'response.output_item.done', output_index: 0, item: {
        type: 'message', id: 'b', phase: 'final_answer', content: [{ type: 'output_text', text: 'Ready.' }],
      } },
    ])
    expect(body.content).toEqual([
      { type: 'text', text: 'Checking.', phase: 'commentary' },
      { type: 'text', text: 'Ready.', phase: 'final_answer' },
    ])
  })

  // Deliberately carries NO response.output_item.done: with one, the item-level
  // fallback covers for this branch and the test passes even when the
  // output_text.done handler is deleted outright.
  test('recovers assistant text delivered only via response.output_text.done', async () => {
    const body = await runTerminalTextFetch('conv_terminal_done', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_terminal_done' },
      },
      { type: 'response.content_part.added', output_index: 0, content_index: 0 },
      {
        type: 'response.output_text.done',
        item_id: 'msg_terminal_done',
        output_index: 0,
        content_index: 0,
        text: 'terminal only',
      },
      { type: 'response.content_part.done', output_index: 0, content_index: 0 },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'terminal only' }])
    expect(body.stop_reason).toBe('end_turn')
  })

  test('recovers output_text.done even when the completed item reports no parts', async () => {
    const body = await runTerminalTextFetch('conv_terminal_emptyitem', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_empty_item' },
      },
      {
        type: 'response.output_text.done',
        item_id: 'msg_empty_item',
        output_index: 0,
        content_index: 0,
        text: 'survives empty item',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', id: 'msg_empty_item', content: [] },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'survives empty item' }])
  })

  test('ignores a refusal part rather than emitting it as assistant text', async () => {
    const body = await runTerminalTextFetch('conv_terminal_refusal', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_refusal' },
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'message',
          id: 'msg_refusal',
          content: [
            { type: 'refusal', text: 'I cannot help with that' },
            { type: 'output_text', text: 'but here is a note' },
          ],
        },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'but here is a note' }])
  })

  test('recovers assistant text from a completed message item with no text events', async () => {
    const body = await runTerminalTextFetch('conv_terminal_item', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', content: [{ type: 'output_text', text: 'item only' }] },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'item only' }])
  })

  test('does not duplicate text when deltas already delivered the part', async () => {
    const body = await runTerminalTextFetch('conv_terminal_nodup', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      {
        type: 'response.output_text.delta',
        output_index: 0,
        content_index: 0,
        delta: 'streamed',
      },
      {
        type: 'response.output_text.done',
        output_index: 0,
        content_index: 0,
        text: 'streamed',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', content: [{ type: 'output_text', text: 'streamed' }] },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'streamed' }])
  })

  test('recovers only the multi-part content part that produced no deltas', async () => {
    const body = await runTerminalTextFetch('conv_terminal_multipart', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      {
        type: 'response.output_text.delta',
        output_index: 0,
        content_index: 0,
        delta: 'streamed part. ',
      },
      {
        type: 'response.output_text.done',
        output_index: 0,
        content_index: 0,
        text: 'streamed part. ',
      },
      {
        type: 'response.output_text.done',
        output_index: 0,
        content_index: 1,
        text: 'terminal part.',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          type: 'message',
          content: [
            { type: 'output_text', text: 'streamed part. ' },
            { type: 'output_text', text: 'terminal part.' },
          ],
        },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'streamed part. terminal part.' }])
  })

  // Third terminal source. Carries neither output_text.done nor a populated
  // output_item.done, so the other two recovery paths cannot cover for it.
  test('recovers assistant text delivered only via response.content_part.done', async () => {
    const body = await runTerminalTextFetch('conv_terminal_part', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_part_only' },
      },
      {
        type: 'response.content_part.done',
        item_id: 'msg_part_only',
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: 'part only', annotations: [] },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'part only' }])
  })

  test('does not re-emit a part output_text.done already recovered', async () => {
    const body = await runTerminalTextFetch('conv_terminal_part_nodup', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_part_nodup' },
      },
      {
        type: 'response.output_text.done',
        item_id: 'msg_part_nodup',
        output_index: 0,
        content_index: 0,
        text: 'recovered once',
      },
      {
        type: 'response.content_part.done',
        item_id: 'msg_part_nodup',
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: 'recovered once', annotations: [] },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'recovered once' }])
  })

  // The priming buffer holds events until it sees visible output. Before
  // terminal text counted, a done-only response stayed buffered until
  // response.completed, so it surfaced only when the whole stream finished.
  const primeReleasesOn = async (
    label: string,
    events: Array<Record<string, unknown>>,
  ): Promise<boolean> => {
    let release!: () => void
    const stalled = new Promise<void>(resolve => {
      release = resolve
    })
    const source = {
      async *[Symbol.asyncIterator]() {
        for (const event of events) yield event
        await stalled
        yield { type: 'response.completed', response: { id: `resp_${label}` } }
      },
    }
    const primed = _primeCodexEventsForTest(source, undefined, 'http')
    const outcome = await Promise.race([
      primed.then(() => 'released' as const),
      new Promise<'stalled'>(resolve => setTimeout(() => resolve('stalled'), 150)),
    ])
    release()
    await primed.catch(() => undefined)
    return outcome === 'released'
  }

  test('priming releases on terminal text instead of waiting for response.completed', async () => {
    expect(
      await primeReleasesOn('done', [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
        {
          type: 'response.output_text.done',
          output_index: 0,
          content_index: 0,
          text: 'terminal',
        },
      ]),
    ).toBe(true)

    expect(
      await primeReleasesOn('item', [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'message', content: [{ type: 'output_text', text: 'terminal' }] },
        },
      ]),
    ).toBe(true)

    expect(
      await primeReleasesOn('part', [
        {
          type: 'response.content_part.done',
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: 'terminal', annotations: [] },
        },
      ]),
    ).toBe(true)
  })

  test('priming does not release on a completed message item carrying no text', async () => {
    expect(
      await primeReleasesOn('emptyitem', [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'message', content: [] },
        },
      ]),
    ).toBe(false)

    expect(
      await primeReleasesOn('refusalonly', [
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'message',
            content: [{ type: 'refusal', text: 'no' }],
          },
        },
      ]),
    ).toBe(false)

    expect(
      await primeReleasesOn('refusalpart', [
        {
          type: 'response.content_part.done',
          output_index: 0,
          content_index: 0,
          part: { type: 'refusal', text: 'no' },
        },
      ]),
    ).toBe(false)
  })

  // Every emitter must resolve the same identity for one part. Deriving it from
  // whichever optional field an event happened to carry emitted the text twice.
  test('does not duplicate when a delta omits item_id and the terminal event carries it', async () => {
    const body = await runTerminalTextFetch('conv_key_mixed_a', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_mixed_a' },
      },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'HELLO' },
      {
        type: 'response.output_text.done',
        item_id: 'msg_mixed_a',
        output_index: 0,
        content_index: 0,
        text: 'HELLO',
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'HELLO' }])
  })

  test('does not duplicate when a delta carries item_id and the completed item omits id', async () => {
    const body = await runTerminalTextFetch('conv_key_mixed_b', [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_mixed_b' },
      },
      {
        type: 'response.output_text.delta',
        item_id: 'msg_mixed_b',
        output_index: 0,
        content_index: 0,
        delta: 'WORLD',
      },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { type: 'message', content: [{ type: 'output_text', text: 'WORLD' }] },
      },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'WORLD' }])
  })

  test('an index-less terminal part does not collide with the part at index 0', async () => {
    const body = await runTerminalTextFetch('conv_key_sentinel', [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'first. ' },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, text: 'first. ' },
      { type: 'response.output_text.done', output_index: 0, text: 'second.' },
    ])

    expect(body.content).toEqual([{ type: 'text', text: 'first. second.' }])
  })

  test('createCodexFetch fails visibly for empty non-streaming HTTP responses', async () => {
    const accessToken = createAccessToken('acct_test_nonstream_empty')
    const originalFetch = globalThis.fetch

    globalThis.fetch = (async () => {
      return new Response(
        [
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_nonstream_empty',
              usage: {
                input_tokens: 8,
                output_tokens: 3,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest('conv_nonstream_empty', 'test')
      await expect(
        createCodexFetch(accessToken, 'conv_nonstream_empty')(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [{ role: 'user', content: 'say hello' }],
              },
            }),
          },
        ),
      ).rejects.toThrow(
        'Codex non-streaming fallback produced an empty or invalid assistant message',
      )
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('translateCodexWsStreamToAnthropic propagates stream failures instead of textifying them', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'hello' }
        throw new Error('WebSocket closed before response.completed')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_test_streaming',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_test_streaming:gpt-5.6-luna',
        conversationId: 'conv_test_streaming',
      },
    )

    await expect(response.text()).rejects.toThrow('WebSocket closed before response.completed')
  })

  test('translateCodexWsStreamToAnthropic surfaces usage-limit response.failed after visible output without account failover', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'visible text' }
        yield {
          type: 'response.failed',
          response: {
            error: {
              code: 'usage_limit_reached',
              message: 'usage limit reached',
            },
          },
        }
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_test_streaming',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_test_streaming:gpt-5.6-luna',
        conversationId: 'conv_visible_response_failed',
      },
    )

    let thrown: unknown
    try {
      await response.text()
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).not.toBeInstanceOf(CodexAccountCapError)
    expect((thrown as Error).message).toContain('usage_limit_reached')
    expect((thrown as Error).message).toContain('usage limit reached')
  })

  test('translateCodexWsStreamToAnthropic clamps input_tokens to zero when cached_tokens exceeds input_tokens', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'hello' }
        yield {
          type: 'response.completed',
          response: {
            usage: {
              input_tokens: 400,
              output_tokens: 12,
              // Malformed: cached exceeds the inclusive input total.
              input_tokens_details: { cached_tokens: 900 },
            },
          },
        }
      })(),
      'gpt-5.6-luna',
    )

    const body = await response.text()
    // message_delta and message_stop both carry the converted usage.
    const finalUsages = [...body.matchAll(/^data: (\{.*\})$/gm)]
      .map(match => JSON.parse(match[1]!) as Record<string, unknown>)
      .filter(
        payload =>
          payload.type === 'message_delta' || payload.type === 'message_stop',
      )
      .map(payload => payload.usage as { input_tokens: number })

    expect(finalUsages.length).toBe(2)
    for (const usage of finalUsages) {
      expect(usage.input_tokens).toBe(0)
    }
  })

  test('primeCodexEvents returns a failed iterator before a queued turn can proceed', async () => {
    let firstIteratorReturnCalls = 0
    let releaseQueuedTurn: () => void = () => {}
    const firstIteratorReturned = new Promise<void>(resolve => {
      releaseQueuedTurn = resolve
    })

    const failedTurn: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return {
              done: false,
              value: {
                type: 'response.failed',
                response: {
                  error: {
                    code: 'invalid_request_error',
                    message: 'bad request',
                  },
                },
              },
            }
          },
          async return() {
            firstIteratorReturnCalls += 1
            releaseQueuedTurn()
            return { done: true, value: undefined }
          },
        }
      },
    }
    const queuedTurn: AsyncIterable<Record<string, unknown>> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            await firstIteratorReturned
            return {
              done: false,
              value: completedWsResponse('resp_queued_turn'),
            }
          },
        }
      },
    }

    const queuedTurnPrime = _primeCodexEventsForTest(queuedTurn, undefined, 'websocket')

    await expect(
      _primeCodexEventsForTest(failedTurn, undefined, 'websocket'),
    ).rejects.toThrow(/invalid_request_error.*bad request/)

    expect(firstIteratorReturnCalls).toBe(1)
    const primedQueuedTurn = await queuedTurnPrime
    expect(await primedQueuedTurn[Symbol.asyncIterator]().next()).toEqual({
      done: false,
      value: completedWsResponse('resp_queued_turn'),
    })
  })

  test('translateCodexStreamToAnthropic surfaces non-account response.failed instead of completing', async () => {
    const codexResponse = new Response(
      [
        'event: response.failed',
        `data: ${JSON.stringify({
          type: 'response.failed',
          response: {
            error: {
              code: 'invalid_request_error',
              message: 'bad request',
            },
          },
        })}`,
        '',
      ].join('\n'),
      {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      },
    )

    const response = await translateCodexStreamToAnthropic(
      codexResponse,
      'gpt-5.6-luna',
      {
        accountId: 'acct_test_streaming',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_test_streaming:gpt-5.6-luna',
        conversationId: 'conv_non_cap_response_failed',
      },
    )

    await expect(response.text()).rejects.toThrow(/invalid_request_error.*bad request/)
  })

  test('translateCodexStreamToAnthropic classifies pre-visible token_invalidated response.failed as CodexAccountAuthError', async () => {
    const codexResponse = new Response(
      [
        'event: response.failed',
        `data: ${JSON.stringify({
          type: 'response.failed',
          response: {
            error: {
              type: 'invalid_request_error',
              code: 'token_invalidated',
              message:
                'Your authentication token has been invalidated. Please try signing in again.',
            },
          },
        })}`,
        '',
      ].join('\n'),
      {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      },
    )

    const response = await translateCodexStreamToAnthropic(
      codexResponse,
      'gpt-5.6-luna',
      {
        accountId: 'acct_test_streaming',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_test_streaming:gpt-5.6-luna',
        conversationId: 'conv_token_invalidated_response_failed',
      },
    )

    let thrown: unknown
    try {
      await response.text()
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(CodexAccountAuthError)
    expect((thrown as CodexAccountAuthError).accountId).toBe('acct_test_streaming')
  })

  test('translateCodexWsStreamToAnthropic refuses replay after visible output has started', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'hello' }
        throw new CodexWebSocketClosedBeforeCompletedError(1000, 'none')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_test_streaming',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_test_streaming:gpt-5.6-luna',
        conversationId: 'conv_partial_visible',
      },
      async () => ({
        events: (async function* () {
          yield { type: 'response.output_text.delta', delta: 'should not replay' }
          yield {
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          }
        })(),
        transportContext: undefined,
      }),
    )

    await expect(response.text()).rejects.toThrow(
      'the turn was not replayed to avoid duplicate output or tool calls',
    )
  })

  /**
   * Reads the translated SSE until the stream errors, so a chunk written
   * immediately before the error is still observable. `response.text()`
   * discards everything on rejection, which is exactly the evidence these
   * tests need.
   */
  async function readSseUntilError(
    response: Response,
  ): Promise<{ sse: string; error: unknown }> {
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let sse = ''
    let error: unknown = null
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        sse += decoder.decode(value as Uint8Array, { stream: true })
      }
    } catch (caught) {
      error = caught
    }
    return { sse, error }
  }

  function partialStreamFailureOf(error: unknown): CodexPartialStreamFailureV1 | null {
    return findCodexPartialStreamFailure(error)
  }

  test('createCodexFetch rejects HTTP EOF before visible output as a connection failure', async () => {
    const originalFetch = globalThis.fetch
    const conversationId = 'conv_http_eof_before_output'
    globalThis.fetch = withFetchPreconnect(async () => new Response(
      `data: ${JSON.stringify({ type: 'response.created' })}\n\n`,
      { headers: { 'Content-Type': 'text/event-stream' } },
    ))

    try {
      _markStickyHttpFallbackForTest(conversationId, 'test')
      const request = createCodexFetch(createAccessToken('acct_http_eof'), conversationId)(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'gpt-5.6-luna',
            _openaiInstructionAssembly: { instructions: 'Test.', inputMessages: [] },
          }),
        },
      )
      await expect(request).rejects.toBeInstanceOf(APIConnectionError)
      await expect(request).rejects.toThrow('before response.completed')
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('HTTP EOF after text seals partial output and never emits message_stop', async () => {
    const response = await translateCodexStreamToAnthropic(
      new Response(`data: ${JSON.stringify({
        type: 'response.output_text.delta', delta: 'unfinished sentence',
      })}\n\n`),
      'gpt-5.6-luna',
    )

    const { sse, error } = await readSseUntilError(response)
    expect(sse).toContain('unfinished sentence')
    expect(sse).toContain('content_block_stop')
    expect(sse).not.toContain('message_stop')
    expect(partialStreamFailureOf(error)).toMatchObject({
      transport: 'http',
      cause: 'closed',
      sealedPartialText: true,
      hadClientToolCall: false,
      automaticContinuationEligible: true,
    })
  })

  test('HTTP EOF never seals a partially streamed client tool call', async () => {
    const events = [
      { type: 'response.output_text.delta', delta: 'about to call' },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', call_id: 'call_http_eof', name: 'Read', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"file_path":' },
    ]
    const response = await translateCodexStreamToAnthropic(
      new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')),
      'gpt-5.6-luna',
    )

    const { sse, error } = await readSseUntilError(response)
    expect(partialStreamFailureOf(error)).toMatchObject({
      transport: 'http',
      cause: 'closed',
      hadClientToolCall: true,
      openClientToolCalls: 1,
      automaticContinuationEligible: false,
    })
    expect(sse).toContain('"content_block_stop","index":0')
    expect(sse).not.toContain('"content_block_stop","index":1')
    expect(sse).not.toContain('message_stop')
  })

  test.each(['response.failed', 'response.incomplete'])(
    'HTTP %s stays a terminal provider failure after visible output',
    async type => {
      const events = [
        { type: 'response.output_text.delta', delta: 'provider stopped here' },
        { type, response: {} },
      ]
      const response = await translateCodexStreamToAnthropic(
        new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')),
        'gpt-5.6-luna',
      )

      const { sse, error } = await readSseUntilError(response)
      expect(sse).not.toContain('message_stop')
      expect(partialStreamFailureOf(error)).toMatchObject({
        transport: 'http',
        cause: 'provider_failure',
        automaticContinuationEligible: false,
      })
    },
  )

  test('HTTP source abort remains an abort and releases the reader', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError')
    const source = new Response(new ReadableStream({
      start(controller) {
        controller.error(abortError)
      },
    }))
    const response = await translateCodexStreamToAnthropic(source, 'gpt-5.6-luna')
    const { error } = await readSseUntilError(response)
    expect(error).toBe(abortError)
    expect(partialStreamFailureOf(error)).toBeNull()
    expect(source.body!.locked).toBe(false)
  })

  test.each(['immediately', 'after visible output'])(
    'canceling a createCodexFetch HTTP response %s releases its upstream reader',
    async timing => {
      const originalFetch = globalThis.fetch
      const originalTimeout = process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
      process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '100'
      const conversationId = `conv_http_body_cancel_${timing}`
      let sourceController!: ReadableStreamDefaultController<Uint8Array>
      let cancellationReason: unknown
      let forwardedSignal: AbortSignal | null | undefined
      const source = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          sourceController = controller
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
            type: 'response.output_text.delta', delta: 'started',
          })}\n\n`))
        },
        cancel(reason) {
          cancellationReason = reason
        },
      }))
      globalThis.fetch = (async (_input, init) => {
        forwardedSignal = init?.signal
        return source
      }) as typeof globalThis.fetch

      try {
        _markStickyHttpFallbackForTest(conversationId, 'test')
        const response = await createCodexFetch(
          createAccessToken('acct_http_body_cancel'),
          conversationId,
        )('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'gpt-5.6-luna',
            _openaiInstructionAssembly: { instructions: 'Test.', inputMessages: [] },
          }),
        })
        const reader = response.body!.getReader()
        if (timing === 'after visible output') {
          const decoder = new TextDecoder()
          while (true) {
            const chunk = await reader.read()
            expect(chunk.done).toBe(false)
            if (decoder.decode(chunk.value).includes('text_delta')) break
          }
        }
        await reader.cancel()
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(cancellationReason).toMatchObject({ name: 'AbortError' })
        expect(forwardedSignal?.aborted).toBe(true)
        expect(source.body!.locked).toBe(false)
      } finally {
        sourceController.error(new DOMException('Test cleanup', 'AbortError'))
        globalThis.fetch = originalFetch
        resetCodexCacheContext()
        if (originalTimeout === undefined) delete process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
        else process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = originalTimeout
      }
    },
  )

  test('canceling an HTTP translation releases a stalled source', async () => {
    let cancellationReason: unknown
    const source = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          type: 'response.output_text.delta', delta: 'started',
        })}\n\n`))
      },
      cancel(reason) {
        cancellationReason = reason
      },
    }))

    const response = await translateCodexStreamToAnthropic(source, 'gpt-5.6-luna')
    await response.body!.cancel()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(cancellationReason).toMatchObject({ name: 'AbortError' })
    expect(source.body!.locked).toBe(false)
  })

  test('HTTP response.completed finishes and releases the source without waiting for EOF', async () => {
    const originalTimeout = process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '20'
    let cancellations = 0
    const source = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          `data: ${JSON.stringify(completedWsResponse('resp_http_completed'))}\n\n`,
        ))
      },
      cancel() {
        cancellations++
      },
    }))

    try {
      const response = await translateCodexStreamToAnthropic(source, 'gpt-5.6-luna')
      expect(await response.text()).toContain('message_stop')
      expect(cancellations).toBe(1)
      expect(source.body!.locked).toBe(false)
    } finally {
      if (originalTimeout === undefined) delete process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
      else process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = originalTimeout
    }
  })

  test('createCodexFetch parses no-space and multiline HTTP SSE data across chunk boundaries', async () => {
    const originalFetch = globalThis.fetch
    const conversationId = 'conv_http_sse_framing'
    const encoder = new TextEncoder()
    const chunks = [
      ': keepalive\r',
      '\nevent: response.output_text.delta\r\nid: event-1\rdata',
      ':{"type":"response.output_text.delta",\r\n',
      'data: "delta":"split and joined"}\r\n\r',
      '\nevent: response.completed\nretry: 1000\ndata:{"type":"response.completed","response":\n',
      'data: {"id":"resp_sse_framing","usage":{"input_tokens":4,"output_tokens":3,"input_tokens_details":{"cached_tokens":1}}}}\n\n',
    ]

    globalThis.fetch = withFetchPreconnect(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }), {
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    try {
      _markStickyHttpFallbackForTest(conversationId, 'test')
      const response = await createCodexFetch(
        createAccessToken('acct_http_sse_framing'),
        conversationId,
      )('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          stream: true,
          model: 'gpt-5.6-luna',
          _openaiInstructionAssembly: { instructions: 'Test.', inputMessages: [] },
        }),
      })

      const body = await response.text()
      expect(body).toContain('split and joined')
      expect(body).toContain('event: message_stop')
      expect(body).toContain('"input_tokens":3')
      expect(body).toContain('"cache_read_input_tokens":1')
    } finally {
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('post-visible websocket close seals the open text block before the failure', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'half a sen' }
        throw new CodexWebSocketClosedBeforeCompletedError(1006, 'abnormal')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_seal',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_seal:gpt-5.6-luna',
        conversationId: 'conv_seal_text',
      },
    )

    const { sse, error } = await readSseUntilError(response)
    // The block the user watched arrive has to be closed, or claude.ts never
    // materializes it and the continuation has nothing to continue from.
    expect(sse).toContain('half a sen')
    expect(sse).toContain('content_block_stop')

    const failure = partialStreamFailureOf(error)
    expect(failure).not.toBeNull()
    expect(failure!.transport).toBe('websocket')
    expect(failure!.cause).toBe('closed')
    expect(failure!.sealedPartialText).toBe(true)
    expect(failure!.hadClientToolCall).toBe(false)
    expect(failure!.automaticContinuationEligible).toBe(true)
  })

  test('a started client tool call blocks continuation and is never sealed shut', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'about to call' }
        yield {
          type: 'response.output_item.added',
          output_index: 0,
          item: {
            type: 'function_call',
            call_id: 'call_1',
            name: 'Read',
            arguments: '',
          },
        }
        yield {
          type: 'response.function_call_arguments.delta',
          output_index: 0,
          delta: '{"file_path":',
        }
        throw new CodexWebSocketClosedBeforeCompletedError(1006, 'abnormal')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_tool',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_tool:gpt-5.6-luna',
        conversationId: 'conv_seal_tool',
      },
    )

    const { sse, error } = await readSseUntilError(response)
    const failure = partialStreamFailureOf(error)
    expect(failure).not.toBeNull()
    expect(failure!.hadClientToolCall).toBe(true)
    expect(failure!.openClientToolCalls).toBe(1)
    expect(failure!.automaticContinuationEligible).toBe(false)
    // A half-streamed call must not be handed on looking complete. Index 1 is
    // the tool block; only the text block that preceded it may be closed.
    expect(sse).toContain('"content_block_stop","index":0')
    expect(sse).not.toContain('"content_block_stop","index":1')
  })

  test('a websocket idle timeout produces the typed recoverable marker', async () => {
    // The three idle timeouts in this system (websocket transport, HTTP reader,
    // and the opt-in outer watchdog) all read the same env var. This pins the
    // websocket one's classification without waiting on a real timer.
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'went quiet after' }
        throw new CodexWebSocketIdleTimeoutError(90_000)
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_ws_idle',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_ws_idle:gpt-5.6-luna',
        conversationId: 'conv_ws_idle',
      },
    )

    const { error } = await readSseUntilError(response)
    const failure = partialStreamFailureOf(error)
    expect(failure).not.toBeNull()
    expect(failure!.transport).toBe('websocket')
    expect(failure!.cause).toBe('idle_timeout')
    expect(failure!.automaticContinuationEligible).toBe(true)
  })

  test('a post-visible websocket overload authorizes continuation over sticky HTTP', async () => {
    const metadata = {
      accountId: 'acct_ws_overload',
      model: 'gpt-5.6-luna',
      cacheContextKey: 'acct_ws_overload:gpt-5.6-luna',
      conversationId: 'conv_ws_overload',
    }
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'partial result' }
        throw new CodexWebSocketServerError(
          'server_error',
          'Our servers are currently overloaded. Please try again later.',
        )
      })(),
      'gpt-5.6-luna',
      metadata,
    )

    const { error } = await readSseUntilError(response)
    const failure = partialStreamFailureOf(error)
    expect(failure).not.toBeNull()
    expect(failure!.transport).toBe('websocket')
    expect(failure!.cause).toBe('stream_error')
    expect(failure!.automaticContinuationEligible).toBe(true)
    expect(
      _hasStickyHttpFallbackForTest(
        metadata.conversationId,
        metadata.accountId,
      ),
    ).toBe(true)
    expect((error as Error).message).toContain(
      'will use HTTP fallback on the next turn',
    )
  })

  test('a hosted web search fails closed even with no client tool call', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'searching' }
        yield {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'web_search_call', id: 'ws_1', status: 'completed' },
        }
        throw new CodexWebSocketClosedBeforeCompletedError(1006, 'abnormal')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_search',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_search:gpt-5.6-luna',
        conversationId: 'conv_seal_search',
      },
    )

    const { error } = await readSseUntilError(response)
    const failure = partialStreamFailureOf(error)
    expect(failure).not.toBeNull()
    expect(failure!.hadHostedWebSearch).toBe(true)
    expect(failure!.automaticContinuationEligible).toBe(false)
  })

  test('post-visible response.failed blocks replay without authorizing continuation', async () => {
    const httpFallback = spyOn({ call: async () => ({ events: (async function* () {})(), transportContext: undefined }) }, 'call')
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'partial' }
        yield {
          type: 'response.failed',
          response: {
            error: { code: 'server_error', message: 'upstream blew up' },
          },
        }
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_failed',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_failed:gpt-5.6-luna',
        conversationId: 'conv_post_visible_failed',
      },
      httpFallback as never,
    )

    const { error } = await readSseUntilError(response)
    // Blocking replay is the point: this used to reach the provider-neutral
    // non-streaming fallback and re-send a request whose output was on screen.
    expect(isCodexPartialStreamReplaySkippedError(error)).toBe(true)
    const failure = partialStreamFailureOf(error)
    expect(failure!.cause).toBe('provider_failure')
    expect(failure!.automaticContinuationEligible).toBe(false)
    expect(httpFallback).not.toHaveBeenCalled()
  })

  test('post-visible HTTP-stream failure blocks replay', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'partial over http' }
        throw new Error('Codex stream idle timeout after 90000ms')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_http',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_http:gpt-5.6-luna',
        conversationId: 'conv_post_visible_http',
      },
      undefined,
      { transport: 'http', requestStartedAtMs: 0 },
    )

    const { error } = await readSseUntilError(response)
    expect(isCodexPartialStreamReplaySkippedError(error)).toBe(true)
    const failure = partialStreamFailureOf(error)
    expect(failure!.transport).toBe('http')
    expect(failure!.cause).toBe('idle_timeout')
    expect(failure!.automaticContinuationEligible).toBe(true)
  })

  test('a search interrupted IN FLIGHT fails closed, not just a completed one', async () => {
    // The flag used to be set only at `output_item.done`, so a stream that died
    // mid-search reported no hosted search at all and was judged continuable in
    // exactly the state the flag exists to refuse.
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'looking it up' }
        yield { type: 'response.web_search_call.in_progress', output_index: 0 }
        yield { type: 'response.web_search_call.searching', output_index: 0 }
        throw new CodexWebSocketClosedBeforeCompletedError(1006, 'abnormal')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_search_inflight',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_search_inflight:gpt-5.6-luna',
        conversationId: 'conv_seal_search_inflight',
      },
    )

    const { error } = await readSseUntilError(response)
    const failure = partialStreamFailureOf(error)
    expect(failure).not.toBeNull()
    expect(failure!.hadHostedWebSearch).toBe(true)
    expect(failure!.automaticContinuationEligible).toBe(false)
  })

  test('an account verdict keeps its identity on the cause chain', async () => {
    // Wrapping is what blocks the replay; the wrapped verdict is what the user
    // needs to read. A usage cap described as a dropped connection sends them
    // to their network instead of their account.
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'partial' }
        throw new CodexWebSocketUsageLimitError('usage limit reached', 'usage_limit_reached')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_verdict',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_verdict:gpt-5.6-luna',
        conversationId: 'conv_verdict',
      },
    )

    const { error } = await readSseUntilError(response)
    expect(isCodexPartialStreamReplaySkippedError(error)).toBe(true)
    expect(partialStreamFailureOf(error)!.automaticContinuationEligible).toBe(false)
    expect((error as Error).cause).toBeInstanceOf(CodexAccountCapError)
  })

  test('a signature-only reasoning carrier is not treated as something the user saw', async () => {
    // The carrier emits an EMPTY thinking block to ferry a cache blob; the
    // screen is still blank. Wrapping a break here would also block the
    // provider-neutral non-streaming fallback in `claude.ts`, turning a turn
    // that used to recover silently into a visible failure.
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'reasoning', encrypted_content: 'blob', summary: [] },
        }
        throw new CodexWebSocketClosedBeforeCompletedError(1006, 'abnormal')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_carrier',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_carrier:gpt-5.6-luna',
        conversationId: 'conv_carrier',
      },
    )

    const { error } = await readSseUntilError(response)
    expect(isCodexPartialStreamReplaySkippedError(error)).toBe(false)
    expect((error as Error).name).toBe('CodexWebSocketClosedBeforeCompletedError')
  })

  test('a user abort after visible output stays an abort', async () => {
    const abortError = new Error('The operation was aborted.')
    abortError.name = 'AbortError'
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.output_text.delta', delta: 'cancelled midway' }
        throw abortError
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_abort',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_abort:gpt-5.6-luna',
        conversationId: 'conv_post_visible_abort',
      },
    )

    const { error } = await readSseUntilError(response)
    // Wrapping this would hide the cancellation from claude.ts's abort branch
    // and invite a recovery the user just asked not to happen.
    expect((error as Error).name).toBe('AbortError')
    expect(isCodexPartialStreamReplaySkippedError(error)).toBe(false)
  })

  test.each(['partial', 'parseable', 'finished', 'text', 'search'])(
    'connection limit after %s output does not replay the request or finish an open call',
    async phase => {
      resetCodexCacheContext()
      const conversationId = 'conv_limit_' + phase
      const originalFetch = globalThis.fetch
      let httpAttempts = 0
      globalThis.fetch = withFetchPreconnect(async () => {
        httpAttempts++
        throw new Error('unexpected HTTP replay')
      })
      const item = { type: 'function_call', name: 'REPL', call_id: 'first', arguments: '' }
      const args = phase === 'partial' ? '{"code":"' : '{"code":"return 1","description":"probe"}'
      const events: FakeWsBatchItem[] = []
      if (phase === 'search') {
        events.push({ type: 'response.web_search_call.in_progress' })
      } else if (phase === 'text') {
        events.push({ type: 'response.output_text.delta', delta: 'already shown' })
      } else {
        events.push(
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.function_call_arguments.delta', output_index: 0, delta: args },
        )
        if (phase === 'finished') {
          events.push({ type: 'response.output_item.done', output_index: 0, item: { ...item, arguments: args } })
        }
      }
      events.push({ type: 'error', error: { code: 'websocket_connection_limit_reached' } })
      let sockets = 0
      _setWebSocketFactoryForTest(() => {
        const ws = new FakeWebSocket()
        ws.responseBatches = [sockets++ === 0 ? events : [completedWsResponse()]]
        queueMicrotask(() => ws.triggerOpen())
        return ws as never
      })
      try {
        const response = await createCodexFetch(createAccessToken('acct_limit'), conversationId)(
          'https://api.anthropic.com/v1/messages', {
            method: 'POST',
            body: JSON.stringify({
              stream: true, model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: { instructions: 'Test', inputMessages: [{ role: 'user', content: 'start' }] },
            }),
          },
        )
        const { sse, error } = await readSseUntilError(response)
        expect(sockets).toBe(1)
        expect(httpAttempts).toBe(0)
        const open = phase === 'partial' || phase === 'parseable'
        expect(partialStreamFailureOf(error)).toMatchObject({
          openClientToolCalls: open ? 1 : 0,
          hadClientToolCall: open || phase === 'finished',
          hadHostedWebSearch: phase === 'search',
          automaticContinuationEligible: phase === 'text',
        })
        if (open) expect(sse).not.toContain('content_block_stop')
        if (phase === 'text') expect(sse).toContain('already shown')
      } finally {
        globalThis.fetch = originalFetch
        _setWebSocketFactoryForTest(null)
        clearWebSocketSession(conversationId)
        resetCodexCacheContext()
      }
    },
  )

  test.each(['initial timeout', 'failed HTTP fallback', 'caller abort'])(
    'a queued WebSocket request leaving on %s does not close or send on the active socket',
    async outcome => {
      resetCodexCacheContext()
      const conversationId = 'conv_cancel_queued_' + outcome.replaceAll(' ', '_')
      const socket = installFakeWs()
      socket.responseBatches = [[{ type: 'response.output_text.delta', delta: 'owner started' }]]
      const originalFetch = globalThis.fetch
      const originalIdleTimeout = process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
      const caller = new AbortController()
      const ownerController = new AbortController()
      let httpSends = 0
      globalThis.fetch = withFetchPreconnect(async () => {
        httpSends++
        const events = outcome === 'failed HTTP fallback' ? [
          { type: 'response.failed', response: { error: { code: 'server_error', message: 'Failed HTTP response' } } },
        ] : [
          { type: 'response.output_text.delta', delta: 'HTTP fallback' },
          completedWsResponse('resp_http'),
        ]
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
      })
      const fetch = createCodexFetch(createAccessToken('acct_cancel_queued_request'), conversationId)
      const request = (content: string, signal?: AbortSignal) =>
        fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          signal,
          body: JSON.stringify({
            stream: true,
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: { instructions: 'Test', inputMessages: [{ role: 'user', content }] },
          }),
        })

      try {
        const active = await request('owner', ownerController.signal)
        const activeOutput = readSseUntilError(active)
        const queued = Promise.withResolvers<void>()
        _setLockWaitHooksForTest({
          setTimer: (callback, delayMs) => {
            queued.resolve()
            return setTimeout(callback, delayMs)
          },
        })
        if (outcome !== 'caller abort') process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '25'
        const waiter = request('waiter', caller.signal)
        await queued.promise
        if (outcome === 'caller abort') {
          caller.abort()
          await expect(waiter).rejects.toHaveProperty('name', 'AbortError')
          expect(httpSends).toBe(0)
        } else if (outcome === 'failed HTTP fallback') {
          await expect(waiter).rejects.toThrow('Failed HTTP response')
          expect(httpSends).toBe(1)
        } else {
          expect(await (await waiter).text()).toContain('HTTP fallback')
          expect(httpSends).toBe(1)
        }
        expect(socket.readyState).toBe(FakeWebSocket.OPEN)
        expect(socket.getSentCount()).toBe(1)

        socket.deliver({ type: 'response.output_text.delta', delta: 'owner completed' })
        socket.deliver(completedWsResponse('resp_owner'))
        const owner = await activeOutput
        expect(owner.error).toBeNull()
        expect(owner.sse).toContain('owner completed')

        // The normal fallback cooldown is independent of turn-lock cleanup.
        resetCodexCacheContext()
        socket.responseBatches = [[
          { type: 'response.output_text.delta', delta: 'next turn' },
          completedWsResponse('resp_next'),
        ]]
        expect(await (await request('next')).text()).toContain('next turn')
        expect(socket.getSentCount()).toBe(2)
        expect(httpSends).toBe(outcome === 'caller abort' ? 0 : 1)
      } finally {
        caller.abort()
        ownerController.abort()
        if (originalIdleTimeout === undefined) delete process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS
        else process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = originalIdleTimeout
        globalThis.fetch = originalFetch
        _setLockWaitHooksForTest(null)
        _setWebSocketFactoryForTest(null)
        clearWebSocketSession(conversationId)
        resetCodexCacheContext()
      }
    },
  )

  test('createCodexFetch request abort closes an active websocket turn', async () => {
    resetCodexCacheContext()
    const conversationId = 'conv_request_abort'
    const fakeWs = installFakeWs()
    const abortController = new AbortController()
    fakeWs.responseBatches = [[
      { type: 'response.output_text.delta', delta: 'started' },
    ]]

    try {
      const response = await createCodexFetch(
        createAccessToken('acct_request_abort'),
        conversationId,
      )('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: abortController.signal,
        body: JSON.stringify({
          stream: true,
          model: 'claude-sonnet-4-6',
          _openaiInstructionAssembly: {
            instructions: 'Be precise.',
            inputMessages: [{ role: 'user', content: 'start' }],
          },
        }),
      })

      const body = response.text()
      abortController.abort()
      await expect(body).rejects.toBeInstanceOf(Error)
      expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
    } finally {
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conversationId)
      resetCodexCacheContext()
    }
  })

  test('pre-visible request abort does not activate sticky HTTP fallback', async () => {
    resetCodexCacheContext()
    const conversationId = 'conv_previsible_abort'
    const accountId = 'acct_previsible_abort'
    const fakeWs = installFakeWs()
    const abortController = new AbortController()
    fakeWs.responseBatches = [[{ type: 'response.created' }]]

    try {
      const pending = createCodexFetch(
        createAccessToken(accountId),
        conversationId,
      )('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: abortController.signal,
        body: JSON.stringify({
          stream: true,
          model: 'claude-sonnet-4-6',
          _openaiInstructionAssembly: {
            instructions: 'Be precise.',
            inputMessages: [{ role: 'user', content: 'start' }],
          },
        }),
      })

      await new Promise(resolve => setTimeout(resolve, 0))
      abortController.abort()

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(_hasStickyHttpFallbackForTest(conversationId, accountId)).toBe(false)
      expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
    } finally {
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conversationId)
      resetCodexCacheContext()
    }
  })

  test('canceling the translated response body closes an active websocket turn', async () => {
    resetCodexCacheContext()
    const conversationId = 'conv_body_cancel'
    const fakeWs = installFakeWs()
    fakeWs.responseBatches = [[
      { type: 'response.output_text.delta', delta: 'started' },
    ]]

    try {
      const response = await createCodexFetch(
        createAccessToken('acct_body_cancel'),
        conversationId,
      )('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          stream: true,
          model: 'claude-sonnet-4-6',
          _openaiInstructionAssembly: {
            instructions: 'Be precise.',
            inputMessages: [{ role: 'user', content: 'start' }],
          },
        }),
      })

      await response.body?.cancel()
      await Promise.resolve()
      expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
    } finally {
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conversationId)
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch uses HTTP fallback for immediate zero-event websocket closes', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()
    const fetchCalls: Array<{ input: RequestInfo | URL, init?: RequestInit }> = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ input, init })
      return new Response(
        [
          'event: response.output_text.delta',
          `data: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'http fallback after ws close',
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    // Item 3 rule 1: no per-request prewarm, so the first WS send is the real
    // turn — a zero-event close on it drives the HTTP fallback.
    fakeWs.responseBatches = [
      [{ __close: { code: 1000, reason: 'policy' } }],
    ]

    try {
      const response = await createCodexFetch(accessToken, 'conv_zero_event_close')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [],
            },
          }),
        },
      )

      const body = await response.text()
      expect(body).toContain('http fallback after ws close')
      expect(body).toContain('event: message_stop')
      expect(fetchCalls).toHaveLength(1)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_zero_event_close')
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch surfaces immediate WS usage-limit errors as CodexAccountCapError', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()

    globalThis.fetch = (async () => {
      throw new Error('HTTP fallback should not run for immediate WS cap errors')
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [{ type: 'error', error: { message: 'The usage limit has been reached' } }],
    ]

    try {
      await expect(
        createCodexFetch(accessToken, 'conv_usage_limit')('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [],
            },
          }),
        }),
      ).rejects.toBeInstanceOf(CodexAccountCapError)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_usage_limit')
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch surfaces immediate WS token_invalidated errors as CodexAccountAuthError', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()

    globalThis.fetch = (async () => {
      throw new Error('HTTP fallback should not run for immediate WS auth errors')
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [
        {
          type: 'error',
          error: {
            code: 'token_invalidated',
            message:
              'Your authentication token has been invalidated. Please try signing in again.',
          },
        },
      ],
    ]

    try {
      let thrown: unknown
      try {
        await createCodexFetch(accessToken, 'conv_ws_token_invalidated')(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              stream: true,
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          },
        )
      } catch (error) { thrown = error }
      expect(thrown).toBeInstanceOf(CodexAccountAuthError)
      expect((thrown as CodexAccountAuthError).matchesCredential({ accessToken, credentialGeneration: 2 })).toBe(false)
      expect((thrown as CodexAccountAuthError).matchesCredential({ accessToken: 'rotated-token', credentialGeneration: 1 })).toBe(false)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_ws_token_invalidated')
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch surfaces pre-visible WS response.failed usage limits as CodexAccountCapError', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()

    globalThis.fetch = (async () => {
      throw new Error('HTTP fallback should not run for immediate WS response.failed cap errors')
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [
        {
          type: 'response.failed',
          response: {
            error: {
              code: 'usage_limit_reached',
              message: 'usage limit reached',
            },
          },
        },
      ],
    ]

    try {
      await expect(
        createCodexFetch(accessToken, 'conv_usage_limit_response_failed')(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              stream: true,
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          },
        ),
      ).rejects.toBeInstanceOf(CodexAccountCapError)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_usage_limit_response_failed')
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch surfaces pre-visible WS response.failed after response.created as CodexAccountCapError', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()

    globalThis.fetch = (async () => {
      throw new Error('HTTP fallback should not run for pre-visible WS response.failed cap errors')
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [
        {
          type: 'response.created',
          response: { id: 'resp_previsible_failed' },
        },
        {
          type: 'response.failed',
          response: {
            id: 'resp_previsible_failed',
            error: {
              code: 'usage_limit_reached',
              message: 'usage limit reached',
            },
          },
        },
      ],
    ]

    try {
      await expect(
        createCodexFetch(accessToken, 'conv_usage_limit_precreated')(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              stream: true,
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          },
        ),
      ).rejects.toBeInstanceOf(CodexAccountCapError)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_usage_limit_precreated')
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch surfaces pre-visible non-account WS response.failed without HTTP fallback', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()
    let httpFallbackCalls = 0

    globalThis.fetch = (async () => {
      httpFallbackCalls += 1
      return new Response(
        [
          'event: response.output_text.delta',
          `data: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: 'http fallback should not run',
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 1,
                output_tokens: 1,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [
        {
          type: 'response.failed',
          response: {
            error: {
              code: 'invalid_request_error',
              message: 'bad request from websocket',
            },
          },
        },
      ],
    ]

    try {
      await expect(
        createCodexFetch(accessToken, 'conv_non_cap_response_failed_ws')(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              stream: true,
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          },
        ),
      ).rejects.toThrow(/invalid_request_error.*bad request from websocket/)
      expect(httpFallbackCalls).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_non_cap_response_failed_ws')
      resetCodexCacheContext()
    }
  })

  test('createCodexFetch does not classify ambiguous HTTP failures as Codex account cap or auth errors', async () => {
    const cases = [
      {
        status: 500,
        body: 'internal server error',
        headers: {},
      },
      {
        status: 403,
        body: 'request forbidden by upstream policy',
        headers: {},
      },
      {
        status: 429,
        body: 'rate limit exceeded; retry later',
        headers: {},
      },
      {
        status: 502,
        body: '',
        headers: {
          'x-openai-ide-error-code': 'token_invalidated',
        },
      },
      {
        status: 502,
        body: '',
        headers: {
          'x-openai-authorization-error': '401',
        },
      },
      {
        status: 502,
        body: '',
        headers: {
          'x-openai-authorization-error': '401',
          'x-openai-ide-error-code': 'unknown_auth_error',
        },
      },
    ]

    for (const testCase of cases) {
      resetCodexCacheContext()
      seedCodexAccountPoolForTest({
        activeAccountId: 'acct_http_classification',
        accounts: [
          {
            accountId: 'acct_http_classification',
            accessToken: createAccessToken('acct_http_classification'),
            refreshToken: 'refresh-a',
            expiresAt: Date.now() + 60_000,
            source: 'vault',
            status: 'healthy',
            lastUsedAt: 0,
            credentialGeneration: 0,
            credentialGenerationState: 'legacy_unbound',
          },
          {
            accountId: 'acct_http_backup',
            accessToken: createAccessToken('acct_http_backup'),
            refreshToken: 'refresh-b',
            expiresAt: Date.now() + 60_000,
            source: 'vault',
            status: 'healthy',
            lastUsedAt: 0,
            credentialGeneration: 0,
            credentialGenerationState: 'legacy_unbound',
          },
        ],
      })

      const originalFetch = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(testCase.body, {
          status: testCase.status,
          headers: {
            'Content-Type': 'text/plain',
            ...testCase.headers,
          },
        })) as unknown as typeof globalThis.fetch

      try {
        let thrown: unknown
        const accessToken = createAccessToken('acct_http_classification')
        const response = await createCodexFetch(
          accessToken,
          `conv_ambiguous_${testCase.status}`,
          {
            resolveTokensForRequest: async () => ({
              accessToken,
              refreshToken: 'refresh-a',
              expiresAt: Date.now() + 60_000,
              accountId: 'acct_http_classification',
              credentialGeneration: 1,
              credentialSource: 'config',
              credentialPath: '/test/codex-fetch-adapter-config.json',
              source: 'pool',
            }),
          },
        )(
          'https://api.anthropic.com/v1/messages',
          {
            method: 'POST',
            body: JSON.stringify({
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          },
        ).catch(error => {
          thrown = error
          return null
        })

        expect(thrown).not.toBeInstanceOf(CodexAccountCapError)
        expect(thrown).not.toBeInstanceOf(CodexAccountAuthError)
        if (response) {
          expect(response.status).toBe(testCase.status)
        }
      } finally {
        globalThis.fetch = originalFetch
        resetCodexCacheContext()
        resetCodexAccountPoolForTest()
      }
    }
  })

  test('createCodexFetch classifies true HTTP cap and revoked-token responses precisely', async () => {
    const cases = [
      {
        status: 429,
        body: JSON.stringify({
          error: {
            code: 'usage_limit_reached',
            message: 'Your Codex usage limit has been reached.',
          },
        }),
        expected: CodexAccountCapError,
      },
      {
        status: 401,
        body: JSON.stringify({
          error: {
            code: 'token_revoked',
            message: 'OAuth token has been revoked.',
          },
        }),
        expected: CodexAccountAuthError,
      },
      {
        // Structured token_invalidated (superseded by a re-login). Its message
        // matches none of the legacy substring heuristics, so only the
        // structured error.code match classifies it as an auth error.
        status: 401,
        body: JSON.stringify({
          error: {
            message:
              'Your authentication token has been invalidated. Please try signing in again.',
            type: 'invalid_request_error',
            code: 'token_invalidated',
          },
        }),
        expected: CodexAccountAuthError,
      },
    ]

    for (const testCase of cases) {
      resetCodexCacheContext()
      seedCodexAccountPoolForTest({
        activeAccountId: 'acct_http_classification',
        accounts: [
          {
            accountId: 'acct_http_classification',
            accessToken: createAccessToken('acct_http_classification'),
            refreshToken: 'refresh-a',
            expiresAt: Date.now() + 60_000,
            source: 'vault',
            status: 'healthy',
            lastUsedAt: 0,
            credentialGeneration: 0,
            credentialGenerationState: 'legacy_unbound',
          },
          {
            accountId: 'acct_http_backup',
            accessToken: createAccessToken('acct_http_backup'),
            refreshToken: 'refresh-b',
            expiresAt: Date.now() + 60_000,
            source: 'vault',
            status: 'healthy',
            lastUsedAt: 0,
            credentialGeneration: 0,
            credentialGenerationState: 'legacy_unbound',
          },
        ],
      })

      const originalFetch = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(testCase.body, {
          status: testCase.status,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof globalThis.fetch

      try {
        await expect(
          createCodexFetch(
            createAccessToken('acct_http_classification'),
            `conv_precise_${testCase.status}`,
            {
              resolveTokensForRequest: async () => ({
                accessToken: createAccessToken('acct_http_classification'),
                refreshToken: 'refresh-a',
                expiresAt: Date.now() + 5 * 60_000,
                accountId: 'acct_http_classification',
                credentialGeneration: 1,
                credentialSource: 'config',
                credentialPath: '/test/codex-fetch-adapter-config.json',
                source: 'pool',
              }),
            },
          )('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            body: JSON.stringify({
              model: 'claude-sonnet-4-6',
              _openaiInstructionAssembly: {
                instructions: 'Be precise.',
                inputMessages: [],
              },
            }),
          }),
        ).rejects.toBeInstanceOf(testCase.expected)
      } finally {
        globalThis.fetch = originalFetch
        resetCodexCacheContext()
        resetCodexAccountPoolForTest()
      }
    }
  })

  test.each(['fallback', 'continuation'])('a %s can reuse position zero without inheriting a message phase', async route => {
    async function* answer() {
      yield { type: 'response.output_item.added', output_index: 0, item: { type: 'message', phase: 'final_answer' } }
      yield { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Ready.' }
      yield { type: 'response.completed', response: { id: 'resp_answer' } }
    }
    const response = translateCodexWsStreamToAnthropic((async function* () {
      yield { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'progress', phase: 'commentary' } }
      if (route === 'fallback') throw new CodexWebSocketClosedBeforeCompletedError(1000, 'none')
      yield { type: 'response.completed', response: { id: 'resp_progress', end_turn: false } }
      yield* answer()
    })(), 'gpt-5', undefined, async () => ({ events: answer() }))
    const body = await response.text()
    expect(body).toContain('"phase":"final_answer"')
    expect(body).not.toContain('"phase":"commentary"')
    expect(body).toContain('Ready.')
  })

  test('translateCodexWsStreamToAnthropic switches to HTTP fallback when the WS dies before visible output', async () => {
    const response = translateCodexWsStreamToAnthropic(
      (async function* () {
        yield { type: 'response.created', response: { id: 'resp_ws_turn_1' } }
        yield { type: 'response.output_item.added', output_index: 0, item: { type: 'message', phase: 'commentary' } }
        throw new CodexWebSocketClosedBeforeCompletedError(1000, 'none')
      })(),
      'gpt-5.6-luna',
      {
        accountId: 'acct_test_streaming',
        model: 'gpt-5.6-luna',
        cacheContextKey: 'acct_test_streaming:gpt-5.6-luna',
        conversationId: 'conv_http_fallback',
      },
      async () => ({
        events: (async function* () {
          yield { type: 'response.output_text.delta', output_index: 0, delta: 'http fallback 1' }
          yield {
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          }
        })(),
        transportContext: undefined,
      }),
    )

    const body = await response.text()
    expect(body).toContain('http fallback 1')
    expect(body).not.toContain('"phase"')
    expect(body).toContain('event: message_stop')
  })

  test('createCodexFetch keeps the conversation on HTTP after the websocket becomes unavailable', async () => {
    resetCodexCacheContext()

    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()
    const fetchCalls: Array<{ input: RequestInfo | URL, init?: RequestInit }> = []
    let httpAttempt = 0

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ input, init })
      httpAttempt += 1

      return new Response(
        [
          'event: response.output_text.delta',
          `data: ${JSON.stringify({
            type: 'response.output_text.delta',
            delta: `http fallback ${httpAttempt}`,
          })}`,
          '',
          'event: response.completed',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              usage: {
                input_tokens: 12,
                output_tokens: 3,
                input_tokens_details: { cached_tokens: 0 },
              },
            },
          })}`,
          '',
        ].join('\n'),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      )
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [
      [{ type: 'error', error: { message: 'transient websocket failure' } }],
    ]

    try {
      const codexFetch = createCodexFetch(accessToken, 'conv_http_sticky')

      const firstResponse = await codexFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          stream: true,
          model: 'claude-sonnet-4-6',
          _openaiInstructionAssembly: {
            instructions: 'Be precise.',
            inputMessages: [],
          },
        }),
      })

      const firstBody = await firstResponse.text()
      expect(firstBody).toContain('http fallback 1')
      expect(firstBody).toContain('event: message_stop')
      expect(fetchCalls).toHaveLength(1)
      // Item 3 rule 1: only the real WS turn is sent (no prewarm), and it errors
      // → one WS send, then HTTP fallback.
      expect(fakeWs.getSentCount()).toBe(1)

      const secondResponse = await codexFetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          stream: true,
          model: 'claude-sonnet-4-6',
          _openaiInstructionAssembly: {
            instructions: 'Be precise.',
            inputMessages: [],
          },
        }),
      })

      const secondBody = await secondResponse.text()
      expect(secondBody).toContain('http fallback 2')
      expect(fetchCalls).toHaveLength(2)
      // Sticky HTTP fallback is active for the second turn, so no further WS
      // send happens.
      expect(fakeWs.getSentCount()).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_http_sticky')
      resetCodexCacheContext()
    }
  })

  // Item 3 rule 1: a normal streaming WS turn now sends exactly ONE request
  // (the real turn) — the per-request prewarm that produced the second send was
  // removed. This replaces the old six tests whose responseBatches[0] was a
  // dedicated 'resp_prewarm' seed batch.
  test('createCodexFetch sends a single WS request with no prewarm on the happy path', async () => {
    resetCodexCacheContext()
    const accessToken = createAccessToken('acct_test_streaming')
    const originalFetch = globalThis.fetch
    const fakeWs = installFakeWs()

    globalThis.fetch = (async () => {
      throw new Error('HTTP fallback must not run when the WS turn completes')
    }) as unknown as typeof globalThis.fetch

    fakeWs.responseBatches = [[completedWsResponse('resp_real')]]

    try {
      const response = await createCodexFetch(accessToken, 'conv_no_prewarm')(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          body: JSON.stringify({
            stream: true,
            model: 'claude-sonnet-4-6',
            _openaiInstructionAssembly: {
              instructions: 'Be precise.',
              inputMessages: [],
            },
          }),
        },
      )
      await response.text()
      // Exactly one WS send: the real turn, not a prewarm + real pair.
      expect(fakeWs.getSentCount()).toBe(1)
    } finally {
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession('conv_no_prewarm')
      resetCodexCacheContext()
    }
  })

  test('mapConversationIdToTrackingKey maps a bare session UUID to repl_main_thread', () => {
    // Main-thread conversations have no override, so the conversation ID is a
    // bare session UUID with no `/`. It must resolve to the repl_main_thread
    // tracking key that promptCacheBreakDetection stores main-thread state under.
    expect(
      mapConversationIdToTrackingKey('11111111-2222-3333-4444-555555555555'),
    ).toBe('repl_main_thread')
  })

  test('mapConversationIdToTrackingKey maps a subagent sessionId/agentId to the raw agentId', () => {
    // Subagent overrides are `${sessionId}/${agentId}`; the tracking key is the
    // raw agentId (getTrackingKey returns `agentId || querySource`), NOT
    // `agent:${id}` — that was the prior bug that made the subagent path miss.
    expect(
      mapConversationIdToTrackingKey(
        '11111111-2222-3333-4444-555555555555/agent_abc123',
      ),
    ).toBe('agent_abc123')
  })

  test('mapConversationIdToTrackingKey maps the session-title side query to its querySource', () => {
    expect(
      mapConversationIdToTrackingKey('side/title/99999999-0000-1111-2222-333333333333'),
    ).toBe('generate_session_title')
  })
})

describe('codex tool-result truncation (Item 2)', () => {
  const OVER = CODEX_TOOL_OUTPUT_MAX_CHARS + 5_000

  test('truncateCodexToolOutputText leaves under-cap output untouched', () => {
    const small = 'x'.repeat(CODEX_TOOL_OUTPUT_MAX_CHARS)
    expect(truncateCodexToolOutputText(small)).toBe(small)
    expect(truncateCodexToolOutputText('hello')).toBe('hello')
  })

  test('truncateCodexToolOutputText middle-truncates over-cap output within budget', () => {
    const big = 'A'.repeat(OVER)
    const out = truncateCodexToolOutputText(big)
    // Never exceeds the budget.
    expect(out.length).toBeLessThanOrEqual(CODEX_TOOL_OUTPUT_MAX_CHARS)
    // Keeps a head and a tail from the original.
    expect(out.startsWith('A')).toBe(true)
    expect(out.endsWith('A')).toBe(true)
    // Marker names the retrieval mechanism the model must use.
    expect(out).toContain('truncated')
    expect(out).toContain('offset/limit')
    expect(out).toContain('re-run the originating Bash/Grep command')
    // The elided count is reported.
    expect(out).toContain(`${OVER - CODEX_TOOL_OUTPUT_MAX_CHARS} characters`)
  })

  test('truncateCodexToolOutputText preserves distinct head and tail content', () => {
    const head = 'HEAD_MARKER_LINE\n'
    const tail = '\nTAIL_MARKER_LINE'
    const middle = 'm'.repeat(OVER)
    const out = truncateCodexToolOutputText(head + middle + tail)
    expect(out.startsWith('HEAD_MARKER_LINE')).toBe(true)
    expect(out.endsWith('TAIL_MARKER_LINE')).toBe(true)
  })

  function buildBodyWithToolResult(
    toolName: string,
    resultText: string,
  ): Record<string, unknown> {
    const { codexBody } = translateToCodexBody({
      model: 'gpt-5.6-terra',
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_trunc_1',
                name: toolName,
                input: { file_path: '/tmp/huge.txt' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_trunc_1',
                content: [{ type: 'text', text: resultText }],
              },
            ],
          },
        ],
      },
    })
    return codexBody
  }

  function outputStringFor(codexBody: Record<string, unknown>): string {
    const input = codexBody.input as Array<Record<string, unknown>>
    const fco = input.find(i => i.type === 'function_call_output')
    expect(fco).toBeTruthy()
    const out = (fco as Record<string, unknown>).output
    if (typeof out === 'string') return out
    // array form (input_text parts): flatten text
    return (out as Array<Record<string, string>>)
      .map(p => p.text ?? '')
      .join('')
  }

  test('a >100KB Read tool_result is middle-truncated in the wire request with a retrieval hint', () => {
    const huge = 'L'.repeat(120_000) // ~120KB, well over the 48k cap
    const wire = outputStringFor(buildBodyWithToolResult('Read', huge))
    expect(wire.length).toBeLessThanOrEqual(CODEX_TOOL_OUTPUT_MAX_CHARS)
    expect(wire).toContain('offset/limit')
    expect(wire).toContain('truncated')
  })

  test('the truncated wire form is byte-identical across two translations (prefix stability)', () => {
    const huge = 'Q'.repeat(120_000)
    const a = outputStringFor(buildBodyWithToolResult('Read', huge))
    const b = outputStringFor(buildBodyWithToolResult('Read', huge))
    expect(a).toBe(b)
  })

  test('ToolSearch results are exempt from truncation (schema-bearing)', () => {
    const huge = 'S'.repeat(120_000)
    const wire = outputStringFor(buildBodyWithToolResult('ToolSearch', huge))
    // Untouched: full length, no marker.
    expect(wire.length).toBe(huge.length)
    expect(wire).not.toContain('truncated')
  })

  test('an orphaned tool_result (no matching tool_use in this pass) is exempt — fail safe', () => {
    // The openai path doesn't run ensureToolResultPairing, so a resumed/teleported
    // transcript can carry a tool_result whose tool_use isn't in the message set.
    // toolName is then undefined; we must NOT truncate (it could be an orphaned
    // schema-bearing ToolSearch payload — dropping its middle breaks tool loading).
    const huge = 'O'.repeat(120_000)
    const { codexBody } = translateToCodexBody({
      model: 'gpt-5.6-terra',
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_orphan_1',
                content: [{ type: 'text', text: huge }],
              },
            ],
          },
        ],
      },
    })
    const wire = outputStringFor(codexBody)
    expect(wire.length).toBe(huge.length)
    expect(wire).not.toContain('truncated')
  })

  test('image tool_result blocks are never truncated (multimodal array preserved)', () => {
    const { codexBody } = translateToCodexBody({
      model: 'gpt-5.6-terra',
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_img_1',
                name: 'vision_tool',
                input: {},
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_img_1',
                content: [
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/png',
                      data: 'ZmFrZQ==',
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    const input = codexBody.input as Array<Record<string, unknown>>
    const fco = input.find(i => i.type === 'function_call_output') as Record<
      string,
      unknown
    >
    // Output stays an array (image preserved), never coerced/truncated to string.
    expect(Array.isArray(fco.output)).toBe(true)
    expect((fco.output as Array<Record<string, string>>)[0].type).toBe(
      'input_image',
    )
  })

  test('a multimodal tool_result with text and image translates to input_text and input_image', () => {
    const { codexBody } = translateToCodexBody({
      model: 'gpt-5.6-terra',
      _openaiInstructionAssembly: {
        instructions: 'test instructions',
        inputMessages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_img_2',
                name: 'GenerateImage',
                input: { prompt: 'cat' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_img_2',
                content: [
                  {
                    type: 'text',
                    text: 'Generated image: /tmp/cat.png\nModel: gpt-image-2.5-flare',
                  },
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/png',
                      data: 'ZmFrZQ==',
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    const input = codexBody.input as Array<Record<string, unknown>>
    const fco = input.find(i => i.type === 'function_call_output') as Record<
      string,
      unknown
    >
    expect(Array.isArray(fco.output)).toBe(true)
    const outputs = fco.output as Array<Record<string, string>>
    expect(outputs).toHaveLength(2)
    expect(outputs[0]).toEqual({
      type: 'input_text',
      text: 'Generated image: /tmp/cat.png\nModel: gpt-image-2.5-flare',
    })
    expect(outputs[1]).toEqual({
      type: 'input_image',
      image_url: 'data:image/png;base64,ZmFrZQ==',
    })
  })

  test('an under-cap tool_result passes through unchanged in the wire request', () => {
    const small = 'ok result'
    const wire = outputStringFor(buildBodyWithToolResult('Read', small))
    expect(wire).toBe(small)
  })
})

// `codex_send_path` / `codex_stream_surface` are written when a stream ENDS, so
// a provider request that hangs forever writes nothing at all and absence of a
// record cannot distinguish "no request was made" from "a request never
// finished" (docs/reports/2026-08-10-overnight-turn-hang-investigation.md, A3;
// docs/migration/decisions/OBSERVABILITY-MINIMUM.md §2). These tests drive the
// real dispatch through createCodexFetch; nothing hand-feeds the marker.
describe('codex request-start diagnostic', () => {
  const streamingBody = JSON.stringify({
    stream: true,
    model: 'claude-sonnet-4-6', // maps to gpt-6-luna
    _openaiInstructionAssembly: { instructions: 'Be precise.', inputMessages: [] },
  })

  function completedSseResponse(): Response {
    return new Response(
      [
        'event: response.output_text.delta',
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'http ok' })}`,
        '',
        'event: response.completed',
        `data: ${JSON.stringify({
          type: 'response.completed',
          response: { usage: { input_tokens: 4, output_tokens: 2 } },
        })}`,
        '',
      ].join('\n'),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )
  }

  test('a websocket request that has produced nothing has already named itself', async () => {
    const accountId = 'acct_request_start_ws'
    const accessToken = createAccessToken(accountId)
    const conv = 'conv_request_start_ws'
    const startSpy = spyOn(sessionStorage, 'recordCodexRequestStart').mockImplementation(
      () => {},
    )
    const surfaceSpy = spyOn(sessionStorage, 'recordCodexStreamSurface').mockImplementation(
      () => {},
    )
    const fakeWs = installFakeWs()
    // Opens, accepts the turn, then delivers nothing — the shape of the hang.
    fakeWs.responseBatches = [[]]

    try {
      const pending = createCodexFetch(accessToken, conv)(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: streamingBody },
      )
      let settled = false
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )

      for (let i = 0; i < 100 && fakeWs.getSentCount() === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      expect(fakeWs.getSentCount()).toBe(1)
      expect(settled).toBe(false)

      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(startSpy.mock.calls[0]![0]).toEqual({
        mode: 'websocket',
        conversation_id_prefix: conv.slice(0, 8),
        account_id_prefix: accountId.slice(0, 8),
        model: 'gpt-6-luna',
      })
      // The end-of-stream record is exactly what a hung request never writes.
      expect(surfaceSpy).not.toHaveBeenCalled()

      // Reporting the start does not unstick anything: the request only
      // finishes because the test feeds it, and it stays one record.
      fakeWs.deliver({ type: 'response.output_text.delta', delta: 'late' })
      fakeWs.deliver(completedWsResponse('resp_request_start'))
      const response = await pending
      await response.text()
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(surfaceSpy).toHaveBeenCalledTimes(1)
    } finally {
      startSpy.mockRestore()
      surfaceSpy.mockRestore()
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conv)
      resetCodexCacheContext()
    }
  })

  test('a request forced onto HTTP names the http transport', async () => {
    const accountId = 'acct_request_start_http'
    const accessToken = createAccessToken(accountId)
    const conv = 'conv_request_start_http'
    const originalFetch = globalThis.fetch
    const startSpy = spyOn(sessionStorage, 'recordCodexRequestStart').mockImplementation(
      () => {},
    )
    globalThis.fetch = (async () => completedSseResponse()) as unknown as typeof globalThis.fetch

    try {
      _markStickyHttpFallbackForTest(conv, 'test', accountId)
      const response = await createCodexFetch(accessToken, conv)(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: streamingBody },
      )
      await response.text()

      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(startSpy.mock.calls[0]![0]).toEqual({
        mode: 'http',
        conversation_id_prefix: conv.slice(0, 8),
        account_id_prefix: accountId.slice(0, 8),
        model: 'gpt-6-luna',
      })
    } finally {
      startSpy.mockRestore()
      globalThis.fetch = originalFetch
      resetCodexCacheContext()
    }
  })

  test('a websocket attempt that falls back to HTTP still records one start', async () => {
    const accountId = 'acct_request_start_fallback'
    const accessToken = createAccessToken(accountId)
    const conv = 'conv_request_start_fallback'
    const originalFetch = globalThis.fetch
    const startSpy = spyOn(sessionStorage, 'recordCodexRequestStart').mockImplementation(
      () => {},
    )
    let httpCalls = 0
    globalThis.fetch = (async () => {
      httpCalls++
      return completedSseResponse()
    }) as unknown as typeof globalThis.fetch
    const fakeWs = installFakeWs()
    fakeWs.responseBatches = [[{ __close: { code: 1006, reason: 'ws gone' } }]]

    try {
      const response = await createCodexFetch(accessToken, conv)(
        'https://api.anthropic.com/v1/messages',
        { method: 'POST', body: streamingBody },
      )
      const body = await response.text()
      expect(httpCalls).toBe(1)
      expect(body).toContain('event: message_stop')

      // One request, one marker — the transport switch is reported by the
      // end-of-stream record's transport_path, not by a second start.
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(startSpy.mock.calls[0]![0]).toMatchObject({ mode: 'websocket' })
    } finally {
      startSpy.mockRestore()
      globalThis.fetch = originalFetch
      _setWebSocketFactoryForTest(null)
      clearWebSocketSession(conv)
      resetCodexCacheContext()
    }
  })
})

// First coverage for this function. It is reached on every Codex-session
// request whose model string is not `gpt-*` (`getProviderForModel` forces a
// provider only for that prefix, so everything else rides the session
// provider), which makes it the thing that decides which GPT actually serves a
// subagent pinned to a Claude tier.
describe('mapClaudeModelToCodex', () => {
  const sol = currentCodexRelease('sol')
  const luna = currentCodexRelease('luna')
  const terra = currentCodexRelease('terra')

  test('rejects an exact Opus 5.5 pin instead of substituting a GPT model', () => {
    for (const model of ['claude-opus-5-5', 'claude-opus-5-5[1m]']) {
      expect(() => mapClaudeModelToCodex(model)).toThrow('cannot run through OpenAI')
    }
  })
  test('maps the top Claude tier to current Sol', () => {
    // The regression this locks: `opus` used to land on Terra, the MIDDLE rung,
    // so naming the most capable model got you less than naming nothing (which
    // inherits the session default, Sol).
    for (const model of ['opus', 'claude-opus-5', 'claude-opus-4-6[1m]']) {
      expect(mapClaudeModelToCodex(model)).toBe(sol.wireId ?? sol.id)
    }
  })

  test('maps the cheaper Claude tiers to Luna', () => {
    for (const model of ['sonnet', 'claude-sonnet-5', 'haiku', 'claude-haiku-4-5']) {
      expect(mapClaudeModelToCodex(model)).toBe(luna.wireId ?? luna.id)
    }
  })

  // Deliberately NOT Sol. A caller that named no model is almost always a cheap
  // auxiliary call, so making this "consistent" with the top rung would move
  // that traffic onto the frontier model.
  test('keeps both fallbacks mid tier', () => {
    for (const model of [null, '', 'some-unrecognized-model']) {
      expect(mapClaudeModelToCodex(model)).toBe(terra.wireId ?? terra.id)
    }
  })

  test('maps current selections to their provider IDs', () => {
    for (const release of [currentCodexRelease('astra'), sol, terra, luna]) {
      expect(mapClaudeModelToCodex(release.id)).toBe(release.wireId ?? release.id)
    }
  })

  test('remaps retired GPT models before checking recognized Codex models', () => {
    for (const [release, retired] of [
      [sol, ['gpt-6-sol', 'gpt-5.6-sol']],
      [luna, ['gpt-5.6-luna', 'gpt-5.4', 'gpt-5.3-codex', 'gpt-5.4-mini']],
      [terra, ['gpt-5.5', 'gpt-5.6-terra']],
    ] as const) {
      for (const id of retired) {
        expect(mapClaudeModelToCodex(id)).toBe(release.wireId ?? release.id)
      }
    }
  })
})
