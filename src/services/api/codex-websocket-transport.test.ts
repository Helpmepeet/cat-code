import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import * as debug from '../../utils/debug.js'

import {
  _setLockWaitHooksForTest,
  _setWebSocketFactoryForTest,
  CodexWebSocketClosedBeforeCompletedError,
  CodexWebSocketIdleTimeoutError,
  CodexWebSocketServerError,
  CodexWebSocketUsageLimitError,
  _clearRetiredCodexWebSocketCredentialsForTest,
  clearWebSocketSession,
  closeSocketPreservingState,
  ensureWebSocketSession,
  reconcileCanonicalDelta,
  registerSendPathLogger,
  retireCodexWebSocketSessions,
  streamTurnViaWebSocket,
  streamTurnViaWebSocketLocked,
  type CodexWebSocketCredentialContext,
} from './codex-websocket-transport.js'
import {
  createCodexCredentialHandle,
} from './codexCredentialUse.js'
import { translateToCodexBody } from './codex-fetch-adapter.js'
import type { CodexCredentialLifecycle } from './codexCredentialLifecycle.js'

// ── Fake WebSocket ────────────────────────────────────────────────────────────

type WsListener = (...args: unknown[]) => void

class FakeWebSocket {
  static OPEN = 1
  static CLOSED = 3

  readyState: number = FakeWebSocket.OPEN

  private listeners = new Map<string, WsListener[]>()
  private sent: string[] = []

  // Script of messages to deliver after send(), in order.
  responses: Array<Record<string, unknown>> = []

  triggerOpen() {
    for (const fn of this.listeners.get('open') ?? []) fn()
  }

  triggerUpgrade(headers: Record<string, string | string[]>) {
    for (const fn of this.listeners.get('upgrade') ?? []) fn({ headers })
  }

  triggerError(error?: unknown) {
    for (const fn of this.listeners.get('error') ?? []) fn(error)
    this.readyState = FakeWebSocket.CLOSED
  }

  // Push a message to all 'message' listeners.
  deliver(payload: Record<string, unknown>) {
    const data = JSON.stringify(payload)
    for (const fn of this.listeners.get('message') ?? []) fn(data)
  }

  deliverError(err: Record<string, unknown>) {
    this.deliver({ type: 'error', error: err })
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
    this.listeners.set(type, list.filter(f => f !== fn))
  }

  send(data: string) {
    this.sent.push(data)
    // Auto-deliver queued responses after send.
    for (const msg of this.responses.splice(0)) {
      Promise.resolve().then(() => this.deliver(msg))
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  getSent(): Array<Record<string, unknown>> {
    return this.sent.map(s => JSON.parse(s))
  }
}

// ── Test helpers ─────────────────────────────────────────────────────────────

const CONV_ID = 'test-conv-id-1111-2222-3333-444444444444'
const AUTH = { Authorization: 'Bearer tok' }

let fakeWs: FakeWebSocket
let fakeWsFactoryReady: Promise<void> = Promise.resolve()

function createCredentialContext(
  accountId: string,
  credentialGeneration: number,
  lifecycleGeneration: () => number = () => credentialGeneration,
): CodexWebSocketCredentialContext {
  const credential = createCodexCredentialHandle({
    accountId,
    accessToken: `access-${accountId}-${credentialGeneration}`,
    refreshToken: `refresh-${accountId}-${credentialGeneration}`,
    expiresAt: Date.now() + 60 * 60_000,
    credentialGeneration,
    credentialSource: 'config',
    credentialPath: '/test/codex-websocket-config.json',
  })
  const lifecycle = {
    read(account: string) {
      return {
        status: 'valid' as const,
        record: {
          version: 1 as const,
          accountId: account,
          credentialGeneration: lifecycleGeneration(),
          state: 'credentialed' as const,
          operationId: 'websocket-test',
          operationKind: 'login' as const,
          changedAt: '2026-09-12T00:00:00.000Z',
        },
      }
    },
    async withTransaction<T>(
      _account: string,
      _options: unknown,
      callback: (permit: never) => T | Promise<T>,
    ): Promise<T> {
      return callback({} as never)
    },
  } as unknown as CodexCredentialLifecycle
  return {
    credential,
    credentialUse: { lifecycle },
  }
}

function installFakeWs(autoOpen = true): FakeWebSocket {
  fakeWs = new FakeWebSocket()
  let markFactoryReady!: () => void
  fakeWsFactoryReady = new Promise(resolve => {
    markFactoryReady = resolve
  })
  _setWebSocketFactoryForTest(() => {
    markFactoryReady()
    if (autoOpen) {
      // Trigger open after the production path has attached its listeners.
      Promise.resolve().then(() => fakeWs.triggerOpen())
    }
    return fakeWs as never
  })
  return fakeWs
}

function completedEvent(responseId = 'resp_abc123', inputTokens = 10, cachedTokens = 0) {
  return {
    type: 'response.completed',
    response: {
      id: responseId,
      usage: {
        input_tokens: inputTokens,
        output_tokens: 2,
        input_tokens_details: { cached_tokens: cachedTokens },
      },
    },
  }
}

async function collectEvents(gen: AsyncGenerator<Record<string, unknown>>) {
  const events: Record<string, unknown>[] = []
  for await (const ev of gen) events.push(ev)
  return events
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  clearWebSocketSession(CONV_ID)
  _clearRetiredCodexWebSocketCredentialsForTest()
})

afterEach(() => {
  clearWebSocketSession(CONV_ID)
  _clearRetiredCodexWebSocketCredentialsForTest()
  _setWebSocketFactoryForTest(null)
})

describe('streamTurnViaWebSocket', () => {

  test('same account and credential generation reuses the socket', async () => {
    const sockets: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })
    const context = createCredentialContext('acct-generation', 1)

    await ensureWebSocketSession(CONV_ID, AUTH, context)
    await ensureWebSocketSession(CONV_ID, AUTH, context)

    expect(sockets).toHaveLength(1)
  })

  test('same account and new credential generation drops the old socket baseline', async () => {
    const sockets: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })
    const generationOne = createCredentialContext('acct-generation', 1)
    const generationTwo = createCredentialContext('acct-generation', 2)

    await ensureWebSocketSession(CONV_ID, AUTH, generationOne)
    sockets[0]!.responses = [completedEvent('resp_generation_one')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'one' }] },
        AUTH,
        1,
        generationOne,
      ),
    )

    await ensureWebSocketSession(CONV_ID, AUTH, generationTwo)
    expect(sockets).toHaveLength(2)
    sockets[1]!.responses = [completedEvent('resp_generation_two')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        {
          instructions: 'sys',
          input: [
            { role: 'user', content: 'one' },
            { role: 'user', content: 'two' },
          ],
        },
        AUTH,
        2,
        generationTwo,
      ),
    )
    expect(sockets[1]!.getSent()[0]!.previous_response_id).toBeUndefined()
  })

  test('a retained generation cannot send after lifecycle generation advances', async () => {
    let lifecycleGeneration = 1
    const generationOne = createCredentialContext(
      'acct-generation',
      1,
      () => lifecycleGeneration,
    )
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH, generationOne)

    lifecycleGeneration = 3
    await expect(
      collectEvents(
        streamTurnViaWebSocket(
          CONV_ID,
          { instructions: 'sys', input: [{ role: 'user', content: 'stale' }] },
          AUTH,
          1,
          generationOne,
        ),
      ),
    ).rejects.toThrow()
    expect(fakeWs.getSent()).toHaveLength(0)
  })

  test('credential mismatch fails before an authenticated socket handshake starts', async () => {
    const generationOne = createCredentialContext('acct-generation', 1, () => 2)
    let socketFactoryCalls = 0
    _setWebSocketFactoryForTest(() => {
      socketFactoryCalls += 1
      return new FakeWebSocket() as never
    })

    await expect(
      ensureWebSocketSession(CONV_ID, AUTH, generationOne),
    ).rejects.toThrow()
    expect(socketFactoryCalls).toBe(0)
  })

  test('retirement invalidates and closes a pending socket open', async () => {
    const generationOne = createCredentialContext('acct-generation', 1)
    installFakeWs(false)
    const opening = ensureWebSocketSession(CONV_ID, AUTH, generationOne)
    await fakeWsFactoryReady

    retireCodexWebSocketSessions({
      accountId: 'acct-generation',
      credentialGeneration: 1,
    })

    await expect(opening).rejects.toThrow()
    expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
  })

  test('retirement closes an idle socket and prevents its reuse', async () => {
    const generationOne = createCredentialContext('acct-generation', 1)
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH, generationOne)

    retireCodexWebSocketSessions({
      accountId: 'acct-generation',
      credentialGeneration: 1,
    })

    expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
    await expect(
      ensureWebSocketSession(CONV_ID, AUTH, generationOne),
    ).rejects.toThrow()
  })

  test('retirement during an active stream delivers completion and discards continuation', async () => {
    const generationOne = createCredentialContext('acct-generation', 1)
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH, generationOne)
    fakeWs.responses = [{ type: 'response.created' }]

    const turn = streamTurnViaWebSocket(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'active' }] },
      AUTH,
      1,
      generationOne,
    )
    const created = await turn.next()
    expect(created.value?.type).toBe('response.created')

    retireCodexWebSocketSessions({
      accountId: 'acct-generation',
      credentialGeneration: 1,
    })
    fakeWs.deliver(completedEvent('resp_retired'))

    const completed = await turn.next()
    expect(completed.done).toBe(false)
    expect(completed.value?.type).toBe('response.completed')
    expect((await turn.next()).done).toBe(true)
    expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
  })

  test('aborting during final credential validation cancels the pending send', async () => {
    const caller = new AbortController()
    let cancelOnRead = false
    const context = createCredentialContext('acct-generation', 1, () => {
      if (cancelOnRead) caller.abort()
      return 1
    })
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH, context)
    cancelOnRead = true
    const turn = streamTurnViaWebSocket(
      CONV_ID, { instructions: 'sys', input: [{ role: 'user', content: 'cancel' }] },
      AUTH, 1, context, caller.signal,
    )
    await expect(turn.next()).rejects.toHaveProperty('name', 'AbortError')
    expect(fakeWs.getSent()).toHaveLength(0)
  })

  test('queued old-generation work obtains the lock but performs no send after retirement', async () => {
    const generationOne = createCredentialContext('acct-generation', 1)
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH, generationOne)
    fakeWs.responses = [{ type: 'response.created' }]

    const active = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'active' }] },
      AUTH,
      1,
      generationOne,
    )
    expect((await active.next()).value?.type).toBe('response.created')
    const queued = collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'queued' }] },
        AUTH,
        1,
        generationOne,
      ),
    )

    retireCodexWebSocketSessions({
      accountId: 'acct-generation',
      credentialGeneration: 1,
    })
    fakeWs.deliver(completedEvent('resp_active'))
    expect((await active.next()).value?.type).toBe('response.completed')
    expect((await active.next()).done).toBe(true)
    await expect(queued).rejects.toThrow()
    expect(fakeWs.getSent()).toHaveLength(1)
  })

  test('delayed retirement for an old generation leaves the fresh socket intact', async () => {
    const sockets: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })
    const generationThree = createCredentialContext('acct-generation', 3)
    await ensureWebSocketSession(CONV_ID, AUTH, generationThree)

    retireCodexWebSocketSessions({
      accountId: 'acct-generation',
      credentialGeneration: 1,
    })

    expect(sockets[0]!.readyState).toBe(FakeWebSocket.OPEN)
    sockets[0]!.responses = [completedEvent('resp_generation_three')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'fresh' }] },
        AUTH,
        1,
        generationThree,
      ),
    )
    expect(sockets[0]!.getSent()).toHaveLength(1)
  })

  test('fresh login generation waits for an old stream to drain and cannot use its socket', async () => {
    const sockets: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      sockets.push(ws)
      if (sockets.length === 1) {
        ws.responses = [{ type: 'response.created' }]
      } else {
        ws.responses = [completedEvent('resp_generation_three')]
      }
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })
    const generationOne = createCredentialContext('acct-generation', 1)
    const generationThree = createCredentialContext('acct-generation', 3)
    await ensureWebSocketSession(CONV_ID, AUTH, generationOne)

    const active = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'old' }] },
      AUTH,
      1,
      generationOne,
    )
    expect((await active.next()).value?.type).toBe('response.created')

    const freshTurn = collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'fresh' }] },
        AUTH,
        1,
        generationThree,
      ),
    )
    retireCodexWebSocketSessions({
      accountId: 'acct-generation',
      credentialGeneration: 1,
    })

    sockets[0]!.deliver(completedEvent('resp_generation_one'))
    expect((await active.next()).value?.type).toBe('response.completed')
    expect((await active.next()).done).toBe(true)

    const freshEvents = await freshTurn
    expect(freshEvents.some(event => event.type === 'response.completed')).toBe(true)
    expect(sockets).toHaveLength(2)
    expect(sockets[0]!.getSent()).toHaveLength(1)
    expect(sockets[1]!.getSent()).toHaveLength(1)
    expect(sockets[0]!.readyState).toBe(FakeWebSocket.CLOSED)
  })

  // ── Happy path ──────────────────────────────────────────────────────────

  test('sharing the parent cache key and session header keeps socket continuations separate', async () => {
    const fork = `${CONV_ID}/acompact-fork`
    const opened: Array<{ socket: FakeWebSocket; headers: Record<string, string> }> = []
    _setWebSocketFactoryForTest((_url, { headers }) => {
      const socket = new FakeWebSocket()
      opened.push({ socket, headers })
      queueMicrotask(() => socket.triggerOpen())
      return socket as never
    })
    const user = { role: 'user', content: 'Review' }
    const answer = { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'Reviewed', annotations: [] }], status: 'completed' }
    const body = { instructions: 'Keep reviewing', input: [user], prompt_cache_key: CONV_ID }
    try {
      for (const id of [CONV_ID, fork]) {
        const headers = { ...AUTH, session_id: CONV_ID, 'conversation-id': id }
        await ensureWebSocketSession(id, headers)
        const { socket } = opened.at(-1)!
        socket.responses = [{ type: 'response.output_item.done', item: answer },
          completedEvent(id === fork ? 'summary_id' : 'main_id')]
        await collectEvents(streamTurnViaWebSocket(id, body, headers, 1))
      }
      expect(opened).toHaveLength(2)
      expect(opened[1]!.headers).toMatchObject({
        session_id: CONV_ID, 'x-client-request-id': fork, 'conversation-id': fork,
      })
      expect(opened[1]!.socket.getSent()[0]!.previous_response_id).toBeUndefined()
      clearWebSocketSession(fork)
      const main = opened[0]!.socket
      main.responses = [completedEvent('next_id')]
      const input = [user, answer, { role: 'user', content: 'Correction' }]
      await collectEvents(streamTurnViaWebSocket(CONV_ID, { ...body, input }, AUTH, 3))
      expect(main.getSent()[1]!.previous_response_id).toBe('main_id')
      expect(opened).toHaveLength(2)
    } finally {
      clearWebSocketSession(fork)
    }
  })

  test('full send on first turn — no previous_response_id', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.responses = [completedEvent('resp_001')]
    const body = { instructions: 'hi', input: [{ role: 'user', content: 'hello' }], reasoning: { effort: 'high' } }
    const events = await collectEvents(streamTurnViaWebSocket(CONV_ID, body, AUTH, 1))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(1)
    expect(sent[0]!.previous_response_id).toBeUndefined()
    expect(sent[0]!.input).toEqual([{ role: 'user', content: 'hello' }])
    expect(events.find(e => e.type === 'response.completed')).toBeDefined()
  })

  test('captures upgrade turn-state but does not echo it in the request body', async () => {
    installFakeWs(false)
    const opened = ensureWebSocketSession(CONV_ID, AUTH)
    await fakeWsFactoryReady
    fakeWs.triggerUpgrade({ 'x-codex-turn-state': 'turn-state-123' })
    fakeWs.triggerOpen()
    await opened

    fakeWs.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [] },
        AUTH,
        0,
      ),
    )

    expect(fakeWs.getSent()[0]!['x-codex-turn-state']).toBeUndefined()
  })

  test('does not anchor continuation on a provider-authored configuration update', async () => {
    installFakeWs()
    const first = { role: 'user', content: 'Question' }
    const configuration = { type: 'configuration_update', reasoning: { effort: 'disabled' } }
    fakeWs.responses = [
      { type: 'response.output_item.done', item: configuration },
      completedEvent('resp_provider_configuration'),
    ]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { input: [first] }, AUTH, 1))

    installFakeWs()
    fakeWs.responses = [completedEvent('resp_followup')]
    const replay = [first, configuration]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { input: replay }, AUTH, replay.length))
    expect(fakeWs.getSent()[0]?.previous_response_id).toBeUndefined()
    expect(fakeWs.getSent()[0]?.input).toEqual(replay)
  })

  // Item 3 rule 1: the per-request prewarm was removed. A locked turn now sends
  // exactly ONE request (the real turn) — no generate=false prewarm seed ahead
  // of it. (The three old tests here pinned the prewarm+real double-send that was
  // the 156-prewarm-per-conversation pathology.)
  test('streamTurnViaWebSocketLocked sends exactly one request (no prewarm)', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.responses = [completedEvent('resp_real')]
    await collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'real prompt' }] },
        AUTH,
        1,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(1)
    // The single send is the real turn, not a generate=false prewarm.
    expect(sent[0]!.generate).toBeUndefined()
    expect(sent[0]!.previous_response_id).toBeUndefined()
    expect(sent[0]!.input).toEqual([{ role: 'user', content: 'real prompt' }])
  })

  test('second turn sends delta with previous_response_id', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'world', annotations: [] }],
          status: 'completed',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } }, AUTH, 1))

    const turn2Input = [
      { role: 'user', content: 'hello' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'world', annotations: [] }],
        status: 'completed',
      },
      { role: 'user', content: 'next' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } }, AUTH, 3))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    // Second turn should use incremental delta
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    expect(sent[1]!.input).toEqual([{ role: 'user', content: 'next' }])
  })

  test('discovering a deferred tool preserves the real transport signature and continuation', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const search = {
      name: 'ToolSearch',
      description: 'Find tools',
      input_schema: { type: 'object', properties: {} },
    }
    const deferred = {
      name: 'mcp__notes__read',
      description: 'Read a note',
      input_schema: { type: 'object', properties: {} },
      defer_loading: true,
    }
    const initial = [{ role: 'user', content: 'Read the note.' }]
    const searchCall = {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'call_find_note',
        name: 'ToolSearch',
        input: { query: 'notes' },
      }],
    }
    const searchResult = {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'call_find_note',
        content: [{ type: 'tool_reference', tool_name: deferred.name }],
      }],
    }
    const translate = (messages: unknown[], tools: unknown[]) =>
      translateToCodexBody({
        model: 'gpt-6.1-sol',
        tools,
        _openaiInstructionAssembly: {
          instructions: 'Help with notes.',
          inputMessages: messages,
        },
      }).codexBody

    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'call_find_note',
          name: 'ToolSearch',
          arguments: '{"query":"notes"}',
        },
      },
      completedEvent('resp_discovery'),
    ]
    await collectEvents(streamTurnViaWebSocket(
      CONV_ID, translate(initial, [search]), AUTH, initial.length,
    ))

    const discovered = [...initial, searchCall, searchResult]
    fakeWs.responses = [completedEvent('resp_loaded')]
    await collectEvents(streamTurnViaWebSocket(
      CONV_ID, translate(discovered, [search, deferred]), AUTH, discovered.length,
    ))

    const sent = fakeWs.getSent()
    expect(sent[1]!.previous_response_id).toBe('resp_discovery')
    expect(sent[1]!.tools).toEqual(sent[0]!.tools)
    expect((sent[1]!.input as Record<string, unknown>[]).map(item => item.type))
      .toEqual(['function_call_output', 'additional_tools'])

    // Updating a declaration must not silently keep the old server-side schema.
    fakeWs.responses = [completedEvent('resp_updated')]
    await collectEvents(streamTurnViaWebSocket(
      CONV_ID,
      translate([...discovered, { role: 'user', content: 'Continue.' }], [
        search,
        { ...deferred, description: 'Updated note tool' },
      ]),
      AUTH,
      discovered.length + 1,
    ))
    expect(fakeWs.getSent()[2]!.previous_response_id).toBeUndefined()
  })

  test('second turn normalizes prior function-call output items before continuation matching', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          id: 'item_fn_1',
          type: 'function_call',
          call_id: 'call_weather',
          name: 'weather_tool',
          arguments: '{"city":"Paris"}',
          status: 'completed',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } },
        AUTH,
        1,
      ),
    )

    const turn2Input = [
      { role: 'user', content: 'hello' },
      {
        type: 'function_call',
        call_id: 'call_weather',
        name: 'weather_tool',
        arguments: '{"city":"Paris"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_weather',
        output: 'sunny',
      },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } },
        AUTH,
        3,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    expect(sent[1]!.input).toEqual([
      {
        type: 'function_call_output',
        call_id: 'call_weather',
        output: 'sunny',
      },
    ])
  })

  test('second turn preserves prior web_search_call output items for continuation matching', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'search the web' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          id: 'ws_123',
          type: 'web_search_call',
          status: 'completed',
          action: {
            type: 'search',
            query: 'OpenAI web_search',
            sources: [
              {
                type: 'url',
                title: 'OpenAI docs',
                url: 'https://platform.openai.com/docs/guides/tools-web-search',
              },
            ],
          },
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(streamTurnViaWebSocket(
      CONV_ID,
      { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } },
      AUTH,
      1,
    ))

    const priorWebSearchCall = {
      id: 'ws_123',
      type: 'web_search_call',
      status: 'completed',
      action: {
        type: 'search',
        query: 'OpenAI web_search',
        sources: [
          {
            type: 'url',
            title: 'OpenAI docs',
            url: 'https://platform.openai.com/docs/guides/tools-web-search',
          },
        ],
      },
    }
    const turn2Input = [
      { role: 'user', content: 'search the web' },
      priorWebSearchCall,
      { role: 'user', content: 'next' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(streamTurnViaWebSocket(
      CONV_ID,
      { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } },
      AUTH,
      3,
    ))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    expect(sent[1]!.input).toEqual([{ role: 'user', content: 'next' }])
  })

  test('canonical reconciliation tolerates omitted reasoning before tool call output', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'read file' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'reasoning',
          summary: [],
          encrypted_content: 'opaque_reasoning_blob',
        },
      },
      {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: 'call_read',
          name: 'Read',
          arguments: '{"file_path":"src/foo.ts"}',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } },
        AUTH,
        1,
      ),
    )

    const turn2Input = [
      { role: 'user', content: 'read file' },
      {
        type: 'function_call',
        call_id: 'call_read',
        name: 'Read',
        arguments: '{"file_path":"src/foo.ts"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_read',
        output: 'const x = 1',
      },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } },
        AUTH,
        3,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    expect(sent[1]!.input).toEqual([
      {
        type: 'function_call_output',
        call_id: 'call_read',
        output: 'const x = 1',
      },
    ])
  })

  test('canonical reconciliation tolerates omitted reasoning before assistant message output', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'reasoning',
          summary: [],
          encrypted_content: 'opaque_reasoning_blob',
        },
      },
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Hi.', annotations: [] }],
          status: 'completed',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } },
        AUTH,
        1,
      ),
    )

    const turn2Input = [
      { role: 'user', content: 'hello' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hi.', annotations: [] }],
        status: 'completed',
      },
      { role: 'user', content: 'next' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } },
        AUTH,
        3,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    expect(sent[1]!.input).toEqual([{ role: 'user', content: 'next' }])
  })

  test('canonical reconciliation falls back when reasoning is replayed with different content', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'reasoning',
          summary: [],
          encrypted_content: 'reasoning_a',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'hello' }], reasoning: { effort: 'high' } },
        AUTH,
        1,
      ),
    )

    const turn2Input = [
      { role: 'user', content: 'hello' },
      {
        type: 'reasoning',
        summary: [],
        encrypted_content: 'reasoning_b',
      },
      { role: 'user', content: 'next' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } },
        AUTH,
        3,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBeUndefined()
    expect(sent[1]!.input).toEqual(turn2Input)
  })

  test.each([
    { label: 'empty text with reasoning replay', content: [{ type: 'output_text', text: '', annotations: [] }], replayReasoning: true, replayEmpty: false, followUp: true },
    { label: 'empty content without reasoning replay', content: [], replayReasoning: false, replayEmpty: false, followUp: true },
    { label: 'zero delta after omitted empty output', content: [], replayReasoning: false, replayEmpty: false, followUp: false },
    { label: 'explicitly replayed empty output', content: [{ type: 'output_text', text: '', annotations: [] }], replayReasoning: true, replayEmpty: true, followUp: true },
  ])('keeps continuation after $label', async ({ content, replayReasoning, replayEmpty, followUp }) => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'opaque_reasoning_blob' }
    const emptyMessage = { type: 'message', role: 'assistant', content, status: 'completed' }
    fakeWs.responses = [
      { type: 'response.output_item.done', item: reasoning },
      { type: 'response.output_item.done', item: emptyMessage },
      completedEvent('resp_empty'),
    ]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn1Input }, AUTH, turn1Input.length))

    const nextMessage = { role: 'user', content: 'next' }
    const turn2Input = [
      ...turn1Input,
      ...(replayReasoning ? [reasoning] : []),
      ...(replayEmpty ? [emptyMessage] : []),
      ...(followUp ? [nextMessage] : []),
    ]
    fakeWs.responses = [completedEvent('resp_next')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input }, AUTH, turn2Input.length))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBe('resp_empty')
    expect(sent[1]!.input).toEqual(followUp ? [nextMessage] : [])
  })

  test.each([
    { label: 'non-empty text', content: [{ type: 'output_text', text: 'world', annotations: [] }] },
    { label: 'whitespace text', content: [{ type: 'output_text', text: ' ', annotations: [] }] },
    { label: 'refusal', content: [{ type: 'refusal', refusal: 'Cannot help.' }] },
    { label: 'annotated empty text', content: [{ type: 'output_text', text: '', annotations: [{ type: 'url_citation', url: 'https://example.com' }] }] },
  ])('falls back to full send when prior $label is missing from next input', async ({ content }) => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          role: 'assistant',
          content,
          status: 'completed',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'hello' }], reasoning: { effort: 'high' } },
        AUTH,
        1,
      ),
    )

    const turn2Input = [
      { role: 'user', content: 'hello' },
      { role: 'user', content: 'next' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } },
        AUTH,
        2,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBeUndefined()
    expect(sent[1]!.input).toEqual(turn2Input)
  })

  test('canonical reconciliation: stays incremental even when freshly translated prefix has normalization drift', async () => {
    // This test verifies the Phase 2 fix: even when normalizeMessagesForAPI rewrites
    // the canonical prefix items (e.g., merges assistant blocks, injects a tag),
    // the canonical-length reconciliation still produces a correct incremental send.
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'world', annotations: [] }],
          status: 'completed',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } }, AUTH, 1))

    // Turn 2: simulate normalization drift in the user-message prefix portion.
    // The user message gets an [id:...] snip tag appended (like appendMessageTagToUserMessage
    // does). The output item from the server must be replayed verbatim — only
    // the sent-input portion is subject to drift from normalizeMessagesForAPI.
    const turn2Input = [
      // Drifted from canonical: [id:...] tag appended to user message content (sent-input portion)
      { role: 'user', content: 'hello [id:abc123]' },
      // Output item replayed verbatim — exactly as stored in lastResponseOutputItems
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'world', annotations: [] }],
        status: 'completed',
      },
      // Genuinely new item
      { role: 'user', content: 'next' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } }, AUTH, 3))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    // Must still use incremental despite prefix drift
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    // Delta should be only the new item
    expect(sent[1]!.input).toEqual([{ role: 'user', content: 'next' }])
  })

  test('canonical reconciliation: full-sends when tool-result content was replaced in place', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const callId = 'call_large_result'
    const turn1Input = [
      { role: 'user', content: 'fetch it' },
      { type: 'function_call', call_id: callId, name: 'WebFetch', arguments: '{}' },
      { type: 'function_call_output', call_id: callId, output: 'original large result' },
    ]
    fakeWs.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn1Input },
        AUTH,
        turn1Input.length,
      ),
    )

    const turn2Input = [
      { role: 'user', content: 'fetch it' },
      { type: 'function_call', call_id: callId, name: 'WebFetch', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: callId,
        output: '[Old tool result content cleared]',
      },
      { role: 'user', content: 'continue' },
    ]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: turn2Input },
        AUTH,
        turn2Input.length,
      ),
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBeUndefined()
    expect(sent[1]!.input).toEqual(turn2Input)
  })

  test('canonical reconciliation: compares multimodal tool outputs structurally', () => {
    const previousInput = [{
      type: 'function_call_output',
      call_id: 'call_image',
      output: [
        { type: 'input_text', text: 'same' },
        { type: 'input_image', image_url: 'data:image/png;base64,abc' },
      ],
    }]
    const unchangedInput = [
      JSON.parse(JSON.stringify(previousInput[0]!)) as Record<string, unknown>,
      { role: 'user', content: 'continue' },
    ]

    expect(
      reconcileCanonicalDelta(unchangedInput, previousInput, []),
    ).toEqual({
      delta: [{ role: 'user', content: 'continue' }],
      mismatchReason: null,
    })

    const changedInput = JSON.parse(JSON.stringify(unchangedInput)) as Array<Record<string, unknown>>
    const changedOutput = changedInput[0]!.output as Array<Record<string, unknown>>
    changedOutput[0]!.text = 'changed'
    expect(
      reconcileCanonicalDelta(changedInput, previousInput, []),
    ).toMatchObject({ delta: null })
  })

  test('canonical reconciliation: falls back to full send when input is shorter than canonical baseline', async () => {
    // Canonical baseline = 1 sent input + 1 output item = 2 items.
    // If next turn's input only has 1 item total (shorter than baseline), must full-send.
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    fakeWs.responses = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'world', annotations: [] }],
          status: 'completed',
        },
      },
      completedEvent('resp_001'),
    ]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } }, AUTH, 1))

    // Only 1 item — shorter than the canonical baseline of 2
    const turn2Input = [{ role: 'user', content: 'fresh start' }]
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input, reasoning: { effort: 'high' } }, AUTH, 1))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBeUndefined()
    expect(sent[1]!.input).toEqual(turn2Input)
  })

  test('canonical reconciliation: succeeds with zero-item delta when no new items beyond baseline', async () => {
    // If the next turn's input is exactly the same length as the baseline,
    // delta = [] (empty), which is valid and still uses incremental mode.
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    const turn1Input = [{ role: 'user', content: 'hello' }]
    fakeWs.responses = [completedEvent('resp_001')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } }, AUTH, 1))

    // Baseline = 1 sent input + 0 output items = 1. Input also has 1 item.
    // This should produce delta = [] and use previous_response_id.
    fakeWs.responses = [completedEvent('resp_002')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn1Input, reasoning: { effort: 'high' } }, AUTH, 1))

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(2)
    expect(sent[1]!.previous_response_id).toBe('resp_001')
    expect(sent[1]!.input).toEqual([])
  })

  // ── Stale previous_response_id ──────────────────────────────────────────

  test('retries as full send when server rejects previous_response_id', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    // Seed a prior response_id by completing turn 1.
    fakeWs.responses = [completedEvent('resp_001')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [{ role: 'user', content: 'q' }] }, AUTH, 1))

    // Turn 2: first attempt gets "not found", second attempt succeeds as full send.
    let callCount = 0
    const originalSend = fakeWs.send.bind(fakeWs)
    fakeWs.send = (data: string) => {
      fakeWs['sent'].push(data)
      callCount++
      if (callCount === 1) {
        // First send: deliver the "not found" error
        Promise.resolve().then(() =>
          fakeWs.deliver({
            type: 'error',
            error: { message: 'Previous response with id resp_001 not found.' },
          })
        )
      } else {
        // Second send (retry): deliver success
        Promise.resolve().then(() => fakeWs.deliver(completedEvent('resp_002')))
      }
    }

    const turn2Input = [{ role: 'user', content: 'q' }, { role: 'user', content: 'follow' }]
    const events = await collectEvents(
      streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input }, AUTH, 2)
    )

    const sent = fakeWs.getSent()
    expect(sent).toHaveLength(3) // turn1 + two attempts for turn2
    // Retry attempt should be a full send (no previous_response_id)
    expect(sent[2]!.previous_response_id).toBeUndefined()
    expect(sent[2]!.input).toEqual(turn2Input)
    expect(events.find(e => e.type === 'response.completed')).toBeDefined()
  })

  // ── Connection limit ────────────────────────────────────────────────────

  test('a stale response ID after tool output must not resend the turn', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    const input = [{ role: 'user', content: 'first' }]
    fakeWs.responses = [completedEvent()]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { input }, AUTH, 1))
    const error = { type: 'error', error: { message: 'Previous response not found' } }
    fakeWs.responses = [
      { type: 'response.output_item.added', item: { type: 'custom_tool_call', call_id: 'a' } },
      error,
    ]
    const send = fakeWs.send.bind(fakeWs)
    fakeWs.send = data => {
      send(data)
      fakeWs.responses = [completedEvent('unexpected_retry')]
    }
    await expect(collectEvents(streamTurnViaWebSocket(
      CONV_ID, { input: [...input, { role: 'user', content: 'next' }] }, AUTH, 2,
    ))).rejects.toThrow('Previous response not found')
    expect(fakeWs.getSent()).toHaveLength(2)
    expect(fakeWs.readyState).toBe(FakeWebSocket.CLOSED)
  })

  test('reconnects and retries when server hits 60-min connection limit', async () => {
    const fakeSessions: FakeWebSocket[] = []

    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      fakeSessions.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })

    await ensureWebSocketSession(CONV_ID, AUTH)
    const ws1 = fakeSessions[0]!

    // Turn 1: complete normally.
    ws1.responses = [completedEvent('resp_001')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [{ role: 'user', content: 'hi' }] }, AUTH, 1))

    // Turn 2: first attempt hits connection limit, second (new WS) succeeds.
    let attempt = 0
    ws1.send = (data: string) => {
      ws1['sent'].push(data)
      attempt++
      Promise.resolve().then(() => {
        ws1.deliver({ type: 'response.created' })
        ws1.deliver({ type: 'response.in_progress' })
        ws1.deliverError({ code: 'websocket_connection_limit_reached', message: 'Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.' })
      })
    }

    // ws2 will be created on reconnect.
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      fakeSessions.push(ws)
      ws.responses = [completedEvent('resp_002')]
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })

    const turn2Input = [{ role: 'user', content: 'hi' }, { role: 'user', content: 'next' }]
    const events = await collectEvents(
      streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input }, AUTH, 2)
    )

    expect(fakeSessions.length).toBeGreaterThan(1) // new WS was created
    expect(events.find(e => e.type === 'response.completed')).toBeDefined()
  })

  test('does not reconnect or resend a single-attempt request after a connection limit', async () => {
    const sockets: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      ws.responses = [{ type: 'error', error: { code: 'websocket_connection_limit_reached' } }]
      sockets.push(ws)
      queueMicrotask(() => ws.triggerOpen())
      return ws as never
    })
    const context = { ...createCredentialContext('acct-single-attempt', 1), singleAttempt: true }
    await expect(collectEvents(streamTurnViaWebSocketLocked(
      CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0, context,
    ))).rejects.toThrow('websocket_connection_limit_reached')
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.getSent()).toHaveLength(1)
  })

  // ── WS close before response.completed ─────────────────────────────────

  test('throws CodexWebSocketClosedBeforeCompletedError when WS closes before any events', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    // Deliver close event with no events — treated as an ambiguous transport close.
    fakeWs.send = (data: string) => {
      fakeWs['sent'].push(data)
      Promise.resolve().then(() => fakeWs.triggerClose())
    }

    await expect(
      collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0))
    ).rejects.toBeInstanceOf(CodexWebSocketClosedBeforeCompletedError)
  })

  // ── Effort change ───────────────────────────────────────────────────────

  test('falls back to full send when effort changes between turns', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.responses = [completedEvent('resp_001')]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [{ role: 'user', content: 'q' }], reasoning: { effort: 'high' } }, AUTH, 1))

    fakeWs.responses = [completedEvent('resp_002')]
    const turn2Input = [{ role: 'user', content: 'q' }, { role: 'user', content: 'q2' }]
    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: turn2Input, reasoning: { effort: 'low' } }, AUTH, 2))

    const sent = fakeWs.getSent()
    expect(sent[1]!.previous_response_id).toBeUndefined()
    expect(sent[1]!.input).toEqual(turn2Input)
  })

  // ── Non-retriable errors ────────────────────────────────────────────────

  test('propagates non-retriable WS errors to caller', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.send = (data: string) => {
      fakeWs['sent'].push(data)
      Promise.resolve().then(() =>
        fakeWs.deliverError({ code: 'rate_limit_exceeded', message: 'Rate limit exceeded' })
      )
    }

    await expect(
      collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0))
    ).rejects.toThrow('Rate limit exceeded')
  })

  test('classifies usage-limit WS errors for pool failover', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.send = (data: string) => {
      fakeWs['sent'].push(data)
      Promise.resolve().then(() =>
        fakeWs.deliverError({ message: 'The usage limit has been reached' })
      )
    }

    await expect(
      collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0))
    ).rejects.toBeInstanceOf(CodexWebSocketUsageLimitError)
  })

  // ── WS connect failure → falls back to HTTP ─────────────────────────────

  test('ensureWebSocketSession throws on connect failure', async () => {
    fakeWs = new FakeWebSocket()
    _setWebSocketFactoryForTest(() => {
      // Trigger error after the production path has attached its listeners.
      Promise.resolve().then(() => fakeWs.triggerError())
      return fakeWs as never
    })

    await expect(ensureWebSocketSession(CONV_ID, AUTH)).rejects.toThrow('WebSocket connect error')
  })

  test('reopens the WS session when the account changes', async () => {
    const fakeSessions: FakeWebSocket[] = []

    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      fakeSessions.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })

    await ensureWebSocketSession(CONV_ID, {
      Authorization: 'Bearer tok-a',
      'chatgpt-account-id': 'acct-a',
    })
    await ensureWebSocketSession(CONV_ID, {
      Authorization: 'Bearer tok-b',
      'chatgpt-account-id': 'acct-b',
    })

    expect(fakeSessions).toHaveLength(2)
    expect(fakeSessions[0]?.readyState).toBe(FakeWebSocket.CLOSED)
    expect(fakeSessions[1]?.readyState).toBe(FakeWebSocket.OPEN)
  })

  // Item 3 rule 4: account rotation is NOT a transient reconnect. `sessions` is
  // keyed by conversationId only, so chaining account A's previous_response_id
  // from account B would mis-chain. On an account change the baseline is dropped
  // and the new account's first request is a clean full send.
  test('drops continuation state when the account changes (rule 4)', async () => {
    const fakeSessions: FakeWebSocket[] = []

    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      fakeSessions.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })

    const authA = {
      Authorization: 'Bearer tok-a',
      'chatgpt-account-id': 'acct-a',
    }
    const authB = {
      Authorization: 'Bearer tok-b',
      'chatgpt-account-id': 'acct-b',
    }

    await ensureWebSocketSession(CONV_ID, authA)
    fakeSessions[0]!.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        authA,
        1,
      ),
    )

    await ensureWebSocketSession(CONV_ID, authB)
    fakeSessions[1]!.responses = [completedEvent('resp_002')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        {
          instructions: 'sys',
          input: [
            { role: 'user', content: 'first' },
            { role: 'user', content: 'second' },
          ],
        },
        authB,
        2,
      ),
    )

    expect(fakeSessions).toHaveLength(2)
    // Baseline dropped on rotation: no previous_response_id, full input resent.
    expect(fakeSessions[1]!.getSent()[0]!.previous_response_id).toBeUndefined()
    expect(fakeSessions[1]!.getSent()[0]!.input).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
    ])
  })

  test('account_id_prefix is populated in send-path entry when account header is present', async () => {
    const authWithAccount = { Authorization: 'Bearer tok', 'chatgpt-account-id': 'acct-0c9b1d6d' }
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, authWithAccount)

    fakeWs.responses = [completedEvent()]

    let capturedEntry: Record<string, unknown> | null = null
    registerSendPathLogger((entry) => {
      capturedEntry = entry as unknown as Record<string, unknown>
    })

    await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, authWithAccount, 0))

    expect(capturedEntry).not.toBeNull()
    expect(capturedEntry!['account_id_prefix']).toBe('acct-0c9')
  })

  test('WS close after events yields plain transport error, not CodexWebSocketUsageLimitError', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.send = (data: string) => {
      fakeWs['sent'].push(data)
      // Deliver an event first, then close on the next microtask tick so the
      // generator has a chance to yield the event before the close fires.
      Promise.resolve().then(() => {
        fakeWs.deliver({ type: 'response.created' })
      }).then(() => {
        fakeWs.triggerClose()
      })
    }

    const err = await collectEvents(
      streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0)
    ).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(CodexWebSocketUsageLimitError)
    expect(err).toBeInstanceOf(CodexWebSocketClosedBeforeCompletedError)
    expect((err as Error).message).toContain('websocket closed by server before response.completed')
  })

  test('metadata alone cannot extend a partial response past its idle deadline', async () => {
    const socket = installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    socket.responses = [{ type: 'response.output_text.delta', delta: 'Started' }]
    const turn = streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0)
    const start = globalThis.setTimeout
    const cancel = globalThis.clearTimeout
    const timers = new Map<number, () => void>()
    let id = 0
    globalThis.setTimeout = ((fn: () => void) => {
      timers.set(++id, fn)
      return id
    }) as unknown as typeof setTimeout
    globalThis.clearTimeout = ((key: number) => { timers.delete(key) }) as unknown as typeof clearTimeout
    try {
      expect((await turn.next()).value).toMatchObject({ delta: 'Started' })
      const next = async (type: string) => {
        socket.deliver({ type, delta: 'more' })
        expect((await turn.next()).value).toMatchObject({ type })
        expect(timers.size).toBe(1)
      }
      for (const type of ['response.output_text.delta', 'response.reasoning_text.delta', 'response.function_call_arguments.delta']) {
        const previous = id
        await next(type)
        expect(timers.has(previous)).toBe(false)
      }
      const deadline = id
      for (const type of ['codex.rate_limits', 'response.metadata', 'codex.response.metadata']) {
        await next(type)
        expect(timers.has(deadline)).toBe(true)
      }
      timers.get(deadline)!()
      await expect(turn.next()).rejects.toBeInstanceOf(CodexWebSocketIdleTimeoutError)
      expect(socket.getSent()).toHaveLength(1)
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED)
      expect(timers.size).toBe(0)
    } finally {
      await turn.return(undefined)
      globalThis.setTimeout = start
      globalThis.clearTimeout = cancel
    }
  })

  test('idle timeout surfaces timeout error instead of a synthetic close error', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})

    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const originalClose = fakeWs.close.bind(fakeWs)

    fakeWs.close = () => {
      fakeWs.triggerClose()
    }

    globalThis.setTimeout = (((cb: TimerHandler) => {
      Promise.resolve().then(() => {
        if (typeof cb === 'function') {
          cb()
        }
      })
      return 1 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    globalThis.clearTimeout = ((() => {}) as typeof clearTimeout)

    fakeWs.send = (data: string) => {
      fakeWs['sent'].push(data)
    }

    try {
      const err = await collectEvents(
        streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0),
      ).catch((e: unknown) => e)

      expect(err).toBeInstanceOf(CodexWebSocketIdleTimeoutError)
      expect((err as Error).message).toBe('idle timeout waiting for websocket')
      expect(log.mock.calls.map(([line]) => line).filter(line =>
        line.startsWith(debug.WEBSOCKET_STREAM_INTERRUPTED_PREFIX),
      )).toEqual([
        debug.WEBSOCKET_STREAM_INTERRUPTED_PREFIX + ' conv=test-con reason=idle_timeout ' +
        'frames_received=0 last_frame_at_ms=none last_frame_type=none ' +
        'events_yielded=0 last_yield_at_ms=none last_yield_type=none',
      ])
    } finally {
      log.mockRestore()
      fakeWs.close = originalClose
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    }
  })

  test.each([
    ['response.output_text.done', 'response.output_text.done'],
    ['private event type\nforged log line', 'other'],
  ])('logs the queued frame and adapter handoff separately (%s)', async (type, loggedType) => {
    const socket = installFakeWs()
    socket.responses = [{ type: 'response.output_text.delta', delta: 'private reply text' }]
    const abort = new AbortController()
    const turn = streamTurnViaWebSocket(
      CONV_ID, { instructions: 'private prompt', input: [] }, AUTH, 0, abort.signal,
    )
    const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
    const clock = spyOn(Date, 'now').mockReturnValue(1000)
    try {
      expect((await turn.next()).value?.type).toBe('response.output_text.delta')
      expect(log.mock.calls.some(([line]) => line.startsWith(debug.WEBSOCKET_STREAM_INTERRUPTED_PREFIX))).toBe(false)
      clock.mockReturnValue(1020)
      socket.deliver({ type, text: 'private terminal text' })
      abort.abort()
      await turn.return(undefined)
      const summaries = log.mock.calls.map(([line]) => line).filter(line =>
        line.startsWith(debug.WEBSOCKET_STREAM_INTERRUPTED_PREFIX),
      )
      expect(summaries).toEqual([
        debug.WEBSOCKET_STREAM_INTERRUPTED_PREFIX + ' conv=test-con reason=aborted ' +
        'frames_received=2 last_frame_at_ms=1020 last_frame_type=' + loggedType + ' ' +
        'events_yielded=1 last_yield_at_ms=1000 last_yield_type=response.output_text.delta',
      ])
      expect(socket.readyState).toBe(FakeWebSocket.CLOSED)
    } finally {
      await turn.return(undefined)
      clock.mockRestore()
      log.mockRestore()
    }
  })

  test('does not log an interruption for a completed response', async () => {
    const socket = installFakeWs()
    socket.responses = [completedEvent()]
    const log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
    try {
      await collectEvents(streamTurnViaWebSocket(CONV_ID, { instructions: 'sys', input: [] }, AUTH, 0))
      expect(log.mock.calls.some(([line]) => line.startsWith(debug.WEBSOCKET_STREAM_INTERRUPTED_PREFIX))).toBe(false)
    } finally {
      log.mockRestore()
    }
  })

  // ── Item 3: state-preserving lifecycle ─────────────────────────────────────

  // Installs a factory that hands out a fresh auto-opening FakeWebSocket each
  // time openSession() connects, so a socket swap (reconnect-preserve) after
  // closeSocketPreservingState reopens onto a new socket.
  function installMultiFakeWs(): FakeWebSocket[] {
    const fakeSessions: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      fakeSessions.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })
    return fakeSessions
  }

  // Rule 2a: a transient mid-stream socket error kills the physical socket (so
  // its late events cannot bleed into the next turn) but KEEPS the continuation
  // baseline, so the next turn reconnects and continues incrementally.
  test('transient socket error closes the socket but preserves the baseline (rule 2a)', async () => {
    const sessionsList = installMultiFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    // Turn 1 completes and records a baseline.
    sessionsList[0]!.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )

    // Turn 2 hits an onerror mid-stream (transport 'error' event on the socket).
    sessionsList[0]!.send = (data: string) => {
      sessionsList[0]!['sent'].push(data)
      Promise.resolve().then(() => sessionsList[0]!.triggerError({ message: 'boom' }))
    }
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        {
          instructions: 'sys',
          input: [
            { role: 'user', content: 'first' },
            { role: 'user', content: 'second' },
          ],
        },
        AUTH,
        2,
      ),
    ).catch(() => undefined)

    // The physical socket was closed...
    expect(sessionsList[0]!.readyState).toBe(FakeWebSocket.CLOSED)

    // ...but the baseline survives: reconnect onto a fresh socket (the closed
    // socket forces the reconnect-preserve branch), then the next turn sends an
    // incremental delta anchored on resp_001 (not a full send).
    await ensureWebSocketSession(CONV_ID, AUTH)
    expect(sessionsList).toHaveLength(2)
    sessionsList[1]!.responses = [completedEvent('resp_003')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )
    const resumed = sessionsList[1]!.getSent()[0]!
    expect(resumed.previous_response_id).toBe('resp_001')
  })

  test('response.incomplete ends the turn and preserves the last completed baseline', async () => {
    const sessionsList = installMultiFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    sessionsList[0]!.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )

    sessionsList[0]!.responses = [{
      type: 'response.incomplete',
      response: {
        id: 'resp_incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
      },
    }]
    const abortController = new AbortController()
    const turn = streamTurnViaWebSocket(
      CONV_ID,
      {
        instructions: 'sys',
        input: [
          { role: 'user', content: 'first' },
          { role: 'user', content: 'second' },
        ],
      },
      AUTH,
      2,
      abortController.signal,
    )

    expect((await turn.next()).value?.type).toBe('response.incomplete')
    const nextEvent = turn.next()
    const terminal = await Promise.race([
      nextEvent,
      new Promise<'still-waiting'>(resolve =>
        setTimeout(() => resolve('still-waiting'), 20),
      ),
    ])
    if (terminal === 'still-waiting') {
      abortController.abort()
      await nextEvent.catch(() => undefined)
    }
    expect(terminal).not.toBe('still-waiting')
    expect(terminal).toMatchObject({ done: true })
    expect(sessionsList[0]!.readyState).toBe(FakeWebSocket.CLOSED)

    await ensureWebSocketSession(CONV_ID, AUTH)
    sessionsList[1]!.responses = [completedEvent('resp_003')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )
    expect(sessionsList[1]!.getSent()[0]!.previous_response_id).toBe('resp_001')
  })

  // Rule 2b: a chained-request server error that is NOT 'not found' must still
  // reset the baseline, so the next send is a clean full send rather than a
  // poisoned incremental that would loop through sticky HTTP fallback forever.
  test('non-"not found" server error closes the socket and resets the baseline (rule 2b)', async () => {
    const sessionsList = installMultiFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    // Turn 1 records a baseline.
    sessionsList[0]!.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )

    // Turn 2: server rejects the chained request with a generic (non-TTL) error.
    sessionsList[0]!.send = (data: string) => {
      sessionsList[0]!['sent'].push(data)
      Promise.resolve().then(() =>
        sessionsList[0]!.deliverError({ code: 'server_error', message: 'internal error' }),
      )
    }
    const err = await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        {
          instructions: 'sys',
          input: [
            { role: 'user', content: 'first' },
            { role: 'user', content: 'second' },
          ],
        },
        AUTH,
        2,
      ),
    ).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CodexWebSocketServerError)
    expect((err as CodexWebSocketServerError).code).toBe('server_error')
    expect((err as Error).message).toBe('Codex WS error: internal error')
    expect(sessionsList[0]!.readyState).toBe(FakeWebSocket.CLOSED)

    // The next turn reconnects on a fresh physical socket. The baseline reset
    // survives that reconnect, so this is a FULL request with no response anchor.
    await ensureWebSocketSession(CONV_ID, AUTH)
    expect(sessionsList).toHaveLength(2)
    sessionsList[1]!.responses = [completedEvent('resp_003')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        {
          instructions: 'sys',
          input: [
            { role: 'user', content: 'first' },
            { role: 'user', content: 'second' },
          ],
        },
        AUTH,
        2,
      ),
    )
    const lastSend = sessionsList[1]!.getSent()[0]!
    expect(lastSend.previous_response_id).toBeUndefined()
    expect(lastSend.input).toEqual([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
    ])
  })

  test('request abort closes the socket and releases the conversation turn lock', async () => {
    const sessionsList = installMultiFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    sessionsList[0]!.send = (data: string) => {
      sessionsList[0]!['sent'].push(data)
      Promise.resolve().then(() =>
        sessionsList[0]!.deliver({ type: 'response.created' }),
      )
    }

    const abortController = new AbortController()
    const turn = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
      AUTH,
      1,
      abortController.signal,
    )
    await turn.next()
    const pending = turn.next()
    abortController.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(sessionsList[0]!.readyState).toBe(FakeWebSocket.CLOSED)

    // A fresh turn can acquire the same conversation lock immediately.
    await ensureWebSocketSession(CONV_ID, AUTH)
    sessionsList[1]!.responses = [completedEvent('resp_after_abort')]
    await collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'second' }] },
        AUTH,
        1,
      ),
    )
    expect(sessionsList[1]!.getSent()).toHaveLength(1)
  })

  test('queued request aborts without waiting for the active conversation turn', async () => {
    const sessionsList = installMultiFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    sessionsList[0]!.send = (data: string) => {
      sessionsList[0]!['sent'].push(data)
      Promise.resolve().then(() =>
        sessionsList[0]!.deliver({ type: 'response.created' }),
      )
    }

    const active = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'active' }] },
      AUTH,
      1,
    )
    await active.next()

    const abortController = new AbortController()
    const queued = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'queued' }] },
      AUTH,
      1,
      abortController.signal,
    )
    const pending = queued.next()
    abortController.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(sessionsList[0]!.readyState).toBe(FakeWebSocket.OPEN)
    await active.return(undefined)
  })

  test('request abort interrupts websocket connection setup', async () => {
    const socket = installFakeWs(false)
    const abortController = new AbortController()
    const pending = collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'cold start' }] },
        AUTH,
        1,
        abortController.signal,
      ),
    )

    await new Promise(resolve => setTimeout(resolve, 0))
    abortController.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(socket.readyState).toBe(FakeWebSocket.CLOSED)
  })

  // Rule 5: an aborted turn (consumer abandons iteration) leaves the socket open
  // and the server still streaming. The generator's finally must close that
  // socket (preserving the baseline) so the dead turn's late response.completed
  // cannot land in the next turn's handler and poison the baseline.
  test('aborted turn closes the socket without poisoning the next baseline (rule 5)', async () => {
    const sessionsList = installMultiFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    // Turn 1 records a baseline.
    sessionsList[0]!.responses = [completedEvent('resp_001')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )

    // Turn 2: deliver one event, then the consumer abandons iteration after the
    // first yield (simulating Esc-abort) WITHOUT reaching response.completed.
    sessionsList[0]!.send = (data: string) => {
      sessionsList[0]!['sent'].push(data)
      Promise.resolve().then(() => sessionsList[0]!.deliver({ type: 'response.created' }))
    }
    const gen = streamTurnViaWebSocket(
      CONV_ID,
      {
        instructions: 'sys',
        input: [
          { role: 'user', content: 'first' },
          { role: 'user', content: 'second' },
        ],
      },
      AUTH,
      2,
    )
    await gen.next() // consume the first yielded event
    await gen.return(undefined) // abandon the turn (runs the generator finally)

    // The dead socket is closed...
    expect(sessionsList[0]!.readyState).toBe(FakeWebSocket.CLOSED)

    // ...even if the dead turn's late response.completed arrives now, it hits a
    // closed socket whose listeners were detached and cannot overwrite the
    // baseline. Reconnect, then the next turn still chains resp_001 from turn 1.
    sessionsList[0]!.deliver(completedEvent('resp_ghost'))
    await ensureWebSocketSession(CONV_ID, AUTH)
    expect(sessionsList).toHaveLength(2)
    sessionsList[1]!.responses = [completedEvent('resp_003')]
    await collectEvents(
      streamTurnViaWebSocket(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'first' }] },
        AUTH,
        1,
      ),
    )
    expect(sessionsList[1]!.getSent()[0]!.previous_response_id).toBe('resp_001')
  })
})

// The per-conversation turn lock is awaited BEFORE anything is sent, so the
// stream idle watchdog (armed after ws.send) does not cover it: a turn parked
// here is silent and indistinguishable from one that never started
// (docs/reports/2026-08-10-overnight-turn-hang-investigation.md, candidate 2).
// The wait stays unbounded on purpose; these tests only pin the report.
describe('conversation turn lock stall diagnostic', () => {
  type FakeTimer = { fn: () => void; ms: number; cleared: boolean }

  let timers: FakeTimer[]
  let reports: Array<{ prefix: string; waitedMs: number }>
  let clockMs: number

  const tick = () => new Promise(resolve => setTimeout(resolve, 0))

  function installLockFakeWs(): FakeWebSocket[] {
    const fakeSessions: FakeWebSocket[] = []
    _setWebSocketFactoryForTest(() => {
      const ws = new FakeWebSocket()
      fakeSessions.push(ws)
      Promise.resolve().then(() => ws.triggerOpen())
      return ws as never
    })
    return fakeSessions
  }

  // Holds the socket open on `response.created` so the turn keeps the lock
  // until the test delivers a completion.
  function holdOpenOnSend(ws: FakeWebSocket): void {
    ws.send = (data: string) => {
      ;(ws as unknown as { sent: string[] }).sent.push(data)
      Promise.resolve().then(() => ws.deliver({ type: 'response.created' }))
    }
  }

  beforeEach(() => {
    timers = []
    reports = []
    clockMs = 0
    _setLockWaitHooksForTest({
      now: () => clockMs,
      setTimer: (fn, ms) => {
        const timer: FakeTimer = { fn, ms, cleared: false }
        timers.push(timer)
        return timer
      },
      clearTimer: handle => {
        ;(handle as FakeTimer).cleared = true
      },
      report: (prefix, waitedMs) => {
        reports.push({ prefix, waitedMs })
      },
    })
  })

  afterEach(() => {
    _setLockWaitHooksForTest(null)
  })

  test('an uncontended turn clears its wait timer and reports nothing', async () => {
    installFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)

    fakeWs.responses = [completedEvent('resp_solo')]
    await collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'solo' }] },
        AUTH,
        1,
      ),
    )

    expect(timers).toHaveLength(1)
    expect(timers[0]!.ms).toBe(30_000)
    expect(timers[0]!.cleared).toBe(true)
    expect(reports).toEqual([])
  })

  test('a turn stalled on the lock reports the conversation prefix and elapsed wait', async () => {
    const sessionsList = installLockFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    const ws = sessionsList[0]!
    holdOpenOnSend(ws)

    const activeDone = collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'active' }] },
        AUTH,
        1,
      ),
    )
    await tick()
    expect(timers[0]!.cleared).toBe(true)

    const queuedDone = collectEvents(
      streamTurnViaWebSocketLocked(
        CONV_ID,
        { instructions: 'sys', input: [{ role: 'user', content: 'queued' }] },
        AUTH,
        1,
      ),
    )
    await tick()

    const waitTimer = timers[1]!
    expect(waitTimer.ms).toBe(30_000)
    expect(waitTimer.cleared).toBe(false)

    clockMs = 31_500
    waitTimer.fn()
    expect(reports).toEqual([
      { prefix: CONV_ID.slice(0, 8), waitedMs: 31_500 },
    ])

    // Releasing the lock settles the wait, which must clear the timer.
    ws.deliver(completedEvent('resp_active'))
    await activeDone
    await tick()
    expect(waitTimer.cleared).toBe(true)

    ws.deliver(completedEvent('resp_queued'))
    await queuedDone
    expect(reports).toHaveLength(1)
  })

  test('aborting while stalled on the lock clears the wait timer', async () => {
    const sessionsList = installLockFakeWs()
    await ensureWebSocketSession(CONV_ID, AUTH)
    const ws = sessionsList[0]!
    holdOpenOnSend(ws)

    const active = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'active' }] },
      AUTH,
      1,
    )
    await active.next()

    const abortController = new AbortController()
    const queued = streamTurnViaWebSocketLocked(
      CONV_ID,
      { instructions: 'sys', input: [{ role: 'user', content: 'queued' }] },
      AUTH,
      1,
      abortController.signal,
    )
    const pending = queued.next()
    await tick()

    const waitTimer = timers[1]!
    expect(waitTimer.cleared).toBe(false)

    abortController.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    expect(waitTimer.cleared).toBe(true)
    expect(reports).toEqual([])

    await active.return(undefined)
  })
})
