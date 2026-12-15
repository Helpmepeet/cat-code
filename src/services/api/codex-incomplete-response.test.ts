import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  _setWebSocketFactoryForTest,
  clearWebSocketSession,
} from './codex-websocket-transport.js'
import {
  CodexResponseIncompleteError,
  createCodexFetch,
  resetCodexCacheContext,
  translateCodexWsStreamToAnthropic,
} from './codex-fetch-adapter.js'
import {
  findCodexPartialStreamFailure,
  isCodexPartialStreamReplaySkippedError,
} from './errorUtils.js'

import { createCodexCredentialHandle } from './codexCredentialUse.js'
import { createCodexCredentialLifecycle } from './codexCredentialLifecycle.js'

const CONVERSATION_ID = 'conv_ws_incomplete_regression'

function withFetchPreconnect(
  implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
): typeof fetch {
  return Object.assign(implementation, { preconnect: fetch.preconnect })
}

type WsListener = (...args: unknown[]) => void

const emptyOutputCutoff = {
  type: 'response.incomplete',
  response: {
    id: 'resp_incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    usage: { input_tokens: 24, output_tokens: 12 },
  },
}

class IncompleteWebSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3

  readyState: number = IncompleteWebSocket.OPEN
  sendCalls = 0
  private readonly listeners = new Map<string, WsListener[]>()

  constructor(private readonly events: Record<string, unknown>[] = [emptyOutputCutoff]) {}

  triggerOpen(): void {
    for (const listener of this.listeners.get('open') ?? []) listener()
  }

  on(type: string, listener: WsListener): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  off(type: string, listener: WsListener): void {
    const listeners = this.listeners.get(type) ?? []
    this.listeners.set(type, listeners.filter(candidate => candidate !== listener))
  }

  send(): void {
    this.sendCalls += 1
    queueMicrotask(() => {
      for (const event of this.events) {
        const data = JSON.stringify(event)
        for (const listener of this.listeners.get('message') ?? []) listener(data)
      }
    })
  }

  close(): void {
    this.readyState = IncompleteWebSocket.CLOSED
  }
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

async function prepareCredential(directory: string, accountId: string) {
  const lifecycle = createCodexCredentialLifecycle({ directory: join(directory, 'lifecycle') })
  await lifecycle.withTransaction(
    accountId,
    { operationKind: 'login', operationId: 'incomplete-response-fixture' },
    permit => {
      const prepared = lifecycle.prepareLogin(permit)
      if (prepared.status !== 'applied') throw new Error('Failed to prepare fixture credential')
      const committed = lifecycle.commitLogin(permit, {
        expectedGeneration: prepared.record.credentialGeneration,
      })
      if (committed.status !== 'applied') throw new Error('Failed to commit fixture credential')
    },
  )
  return {
    lifecycle,
    credential: createCodexCredentialHandle({
      accountId,
      accessToken: createAccessToken(accountId),
      refreshToken: 'synthetic-refresh-token',
      expiresAt: Date.now() + 60 * 60_000,
      credentialGeneration: 1,
      credentialSource: 'config',
      credentialPath: join(directory, 'config.json'),
    }),
  }
}

const streamingCompactRequest = {
  method: 'POST',
  body: JSON.stringify({
    stream: true,
    model: 'gpt-5.6-luna',
    _openaiInstructionAssembly: {
      instructions: 'Be precise.',
      inputMessages: [],
    },
  }),
}

async function readUntilError(response: Response): Promise<{
  sse: string
  error: unknown
}> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let sse = ''

  try {
    while (true) {
      const next = await reader.read()
      if (next.done) return { sse, error: null }
      sse += decoder.decode(next.value, { stream: true })
    }
  } catch (error) {
    return { sse, error }
  } finally {
    reader.releaseLock()
  }
}

afterEach(() => {
  _setWebSocketFactoryForTest(null)
  clearWebSocketSession(CONVERSATION_ID)
  resetCodexCacheContext()
})

test('createCodexFetch surfaces a pre-visible websocket incomplete response without HTTP replay', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-incomplete-response-'))
  const accountId = 'acct_ws_incomplete'
  const socket = new IncompleteWebSocket()
  _setWebSocketFactoryForTest(() => {
    queueMicrotask(() => socket.triggerOpen())
    return socket as never
  })

  const originalFetch = globalThis.fetch
  let httpRequests = 0
  globalThis.fetch = withFetchPreconnect(async () => {
    httpRequests += 1
    throw new Error('HTTP fallback must not replay an incomplete response')
  })

  try {
    const { lifecycle, credential } = await prepareCredential(directory, accountId)
    await expect(
      createCodexFetch(
        credential,
        CONVERSATION_ID,
        { credentialUse: { lifecycle } },
      )('https://api.anthropic.com/v1/messages', streamingCompactRequest),
    ).rejects.toMatchObject({
      name: 'CodexResponseIncompleteError',
      reason: 'max_output_tokens',
    })
    expect(socket.sendCalls).toBe(1)
    expect(httpRequests).toBe(0)
    expect(socket.readyState).toBe(IncompleteWebSocket.CLOSED)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(directory, { recursive: true, force: true })
  }
})

test.each(['http', 'websocket'] as const)('reports a text-free compact cutoff and retries once over %s', async transport => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-compact-cutoff-'))
  const accountId = 'acct_compact_cutoff'
  const shorterId = `${CONVERSATION_ID}_shorter`
  const completedSummary = [
    { type: 'response.output_text.delta', delta: '<summary>Short result.</summary>' },
    { type: 'response.completed', response: { id: 'resp_shorter' } },
  ]
  const sockets: IncompleteWebSocket[] = []
  let wsDials = 0
  let httpRequests = 0
  _setWebSocketFactoryForTest(() => {
    wsDials++
    if (transport === 'http') throw new Error('WebSocket unavailable in HTTP fixture')
    const socket = new IncompleteWebSocket(sockets.length ? completedSummary : [emptyOutputCutoff])
    sockets.push(socket)
    queueMicrotask(() => socket.triggerOpen())
    return socket as never
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = withFetchPreconnect(async () => {
    httpRequests++
    if (transport === 'websocket') throw new Error('HTTP unavailable in WebSocket fixture')
    const events = httpRequests === 1 ? [emptyOutputCutoff] : completedSummary
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })

  try {
    const { lifecycle, credential } = await prepareCredential(directory, accountId)
    const options = { credentialUse: { lifecycle }, compactOutputRecovery: true }
    const cutoff = await createCodexFetch(credential, CONVERSATION_ID, options)(
      'https://api.anthropic.com/v1/messages', streamingCompactRequest,
    )
    const sse = await cutoff.text()
    expect(sse).not.toContain('content_block_start')
    expect(sse).toContain('"stop_reason":"max_tokens"')
    expect(sse).toContain(`"codex_output_limit_transport":"${transport}"`)
    expect(sse).toContain('"output_tokens":12')

    const shorter = await createCodexFetch(credential, shorterId, {
      ...options,
      singleAttempt: true,
      compactRetryTransport: transport,
    })('https://api.anthropic.com/v1/messages', streamingCompactRequest)
    expect(await shorter.text()).toContain('<summary>Short result.</summary>')
    expect(wsDials).toBe(transport === 'http' ? 1 : 2)
    expect(httpRequests).toBe(transport === 'http' ? 2 : 0)
    expect(sockets.map(socket => socket.sendCalls)).toEqual(transport === 'websocket' ? [1, 1] : [])
  } finally {
    clearWebSocketSession(shorterId)
    globalThis.fetch = originalFetch
    rmSync(directory, { recursive: true, force: true })
  }
})

test('post-visible websocket incomplete response seals text and blocks replay or continuation', async () => {
  let httpFallbackCalls = 0
  const response = translateCodexWsStreamToAnthropic(
    (async function* () {
      yield { type: 'response.output_text.delta', delta: 'partial answer' }
      yield {
        type: 'response.incomplete',
        response: {
          incomplete_details: { reason: 'content_filter' },
        },
      }
    })(),
    'gpt-5.6-luna',
    {
      accountId: 'acct_ws_incomplete',
      model: 'gpt-5.6-luna',
      cacheContextKey: 'acct_ws_incomplete:gpt-5.6-luna',
      conversationId: CONVERSATION_ID,
    },
    async () => {
      httpFallbackCalls += 1
      return { events: (async function* () {})() }
    },
    { transport: 'websocket', requestStartedAtMs: 0 },
  )

  const { sse, error } = await readUntilError(response)
  expect(sse).toContain('partial answer')
  expect(sse).toContain('content_block_stop')
  expect(sse).not.toContain('message_stop')
  expect(isCodexPartialStreamReplaySkippedError(error)).toBe(true)
  expect(error).toMatchObject({
    cause: expect.any(CodexResponseIncompleteError),
  })
  expect(findCodexPartialStreamFailure(error)).toMatchObject({
    transport: 'websocket',
    cause: 'provider_failure',
    sealedPartialText: true,
    automaticContinuationEligible: false,
  })
  expect(httpFallbackCalls).toBe(0)
})

test('websocket incomplete response never completes or replays a partial tool call', async () => {
  let httpFallbackCalls = 0
  const response = translateCodexWsStreamToAnthropic(
    (async function* () {
      yield { type: 'response.output_text.delta', delta: 'checking' }
      yield {
        type: 'response.output_item.added',
        output_index: 0,
        item: {
          type: 'function_call',
          call_id: 'call_incomplete',
          name: 'Read',
          arguments: '',
        },
      }
      yield {
        type: 'response.function_call_arguments.delta',
        output_index: 0,
        delta: '{"file_path":',
      }
      yield {
        type: 'response.incomplete',
        response: {
          incomplete_details: { reason: 'max_output_tokens' },
        },
      }
    })(),
    'gpt-5.6-luna',
    {
      accountId: 'acct_ws_incomplete',
      model: 'gpt-5.6-luna',
      cacheContextKey: 'acct_ws_incomplete:gpt-5.6-luna',
      conversationId: CONVERSATION_ID,
      compactOutputRecovery: true,
    },
    async () => {
      httpFallbackCalls += 1
      return { events: (async function* () {})() }
    },
    { transport: 'websocket', requestStartedAtMs: 0 },
  )

  const { sse, error } = await readUntilError(response)
  expect(isCodexPartialStreamReplaySkippedError(error)).toBe(true)
  expect(findCodexPartialStreamFailure(error)).toMatchObject({
    cause: 'provider_failure',
    hadClientToolCall: true,
    openClientToolCalls: 1,
    automaticContinuationEligible: false,
  })
  expect(sse).not.toContain('"content_block_stop","index":1')
  expect(sse).not.toContain('message_stop')
  expect(sse).not.toContain('codex_output_limit_transport')
  expect(httpFallbackCalls).toBe(0)
})
