import { PROTOCOL_VERSION } from '../../shared/protocol.js'
import { expect, test } from 'bun:test'
import type { ServerFrame } from '../../shared/protocol.js'
import {
  HISTORY_REPLAY_TRUNCATION_REQUEST_ID,
  PREVIEW_REPLAY_TRUNCATION_REQUEST_ID,
  REPLAY_BUFFER_TRUNCATION_REQUEST_ID,
} from '../../shared/protocol.js'
import {
  createRawMessageLogState,
  DEFAULT_MAX_RAW_MESSAGE_BYTES,
  reduceRawMessageLog,
  reduceServerFrame,
  reduceServerFrameWithLimits,
  reduceServerFramesWithLimits,
  selectRawMessageLog,
} from './rawMessageLog.js'
import { batch } from './serverFrameBatch.js'
import { MAX_HISTORY_REPLAY_FRAMES } from '../../shared/limits.js'

test('captures the ready session and appends every raw SDKMessage in arrival order', () => {
  let state = createRawMessageLogState()

  state = reduceServerFrame(state, {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  state = reduceServerFrame(state, {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    event: {
      type: 'message',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'hel' },
        },
        parent_tool_use_id: null,
        session_id: 'session-1',
        uuid: '00000000-0000-4000-8000-000000000001',
      },
    },
  })
  state = reduceServerFrame(state, {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    event: {
      type: 'message',
      message: {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'lo' },
        },
        parent_tool_use_id: null,
        session_id: 'session-1',
        uuid: '00000000-0000-4000-8000-000000000002',
      },
    },
  })

  const active = selectRawMessageLog(state, 'session-1')
  expect(active.inputEnabled).toBe(true)
  expect(active.messages).toHaveLength(2)
  expect(active.messages.map(message => message.type)).toEqual([
    'stream_event',
    'stream_event',
  ])
})

test('records transport errors without adding non-message events to the raw log', () => {
  let state = createRawMessageLogState()

  state = reduceServerFrame(state, {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  state = reduceServerFrame(state, {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    event: { type: 'abort.status', abort: { status: 'requested' } },
  })
  state = reduceServerFrame(state, {
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    code: 'internal_error',
    message: 'turn failed',
    retryable: false,
  })

  const active = selectRawMessageLog(state, 'session-1')
  expect(active.messages).toEqual([])
  expect(active.error).toBe('turn failed')
})

test('notice dismissal stays session-scoped, retains diagnostics, and allows repeated errors', () => {
  const error: ServerFrame = {
    kind: 'error', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1',
    code: 'internal_error', message: 'Acceptance could not be confirmed.', retryable: false,
  }
  let state = reduceServerFrame(createRawMessageLogState(), error)
  state = reduceServerFrame(state, {
    type: 'notice-dismissed', sessionId: 'session-1', notice: error.message,
  })
  expect(selectRawMessageLog(state, 'session-1')).toMatchObject({
    error: error.message, dismissedNotice: error.message,
  })
  state = reduceServerFrame(state, { ...error, sessionId: 'session-2' })
  expect(selectRawMessageLog(state, 'session-2').dismissedNotice).toBeNull()
  expect(selectRawMessageLog(state, 'session-1').dismissedNotice).toBe(error.message)
  state = reduceServerFrame(state, { ...error, message: 'A different failure.' })
  expect(selectRawMessageLog(state, 'session-1').dismissedNotice).toBeNull()
  expect(reduceServerFrame(state, {
    type: 'notice-dismissed', sessionId: 'session-1', notice: error.message,
  })).toBe(state)
  state = reduceServerFrame(state, error)
  state = reduceServerFrame(state, {
    type: 'notice-dismissed', sessionId: 'session-1', notice: error.message,
  })
  state = reduceServerFrame(state, error)
  expect(selectRawMessageLog(state, 'session-1').dismissedNotice).toBeNull()
  state = reduceServerFrame(state, { type: 'session-removed', sessionId: 'session-1' })
  expect(state.sessions['session-1']).toBeUndefined()
})

test('preview-only notice dismissal does not require a live raw log', () => {
  const state = reduceServerFrame(createRawMessageLogState(), {
    type: 'notice-dismissed', sessionId: 'preview', notice: 'Earlier images are unavailable.',
  })
  expect(selectRawMessageLog(state, 'preview')).toMatchObject({
    error: null, dismissedNotice: 'Earlier images are unavailable.',
  })
})

test('transcript reset replaces the raw log so replay cannot dedupe discarded rows', () => {
  const sessionId = 'session-reset'
  const uuid = '11111111-1111-4111-8111-111111111111'
  const messageFrame = (content: string, replay = false): ServerFrame =>
    ({
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      ...(replay ? { replay: true as const } : {}),
      event: {
        type: 'message',
        message: {
          type: 'user',
          uuid,
          session_id: 'engine-reset',
          parent_tool_use_id: null,
          message: { role: 'user', content },
        },
      },
    }) as ServerFrame
  let state = reduceServerFrame(createRawMessageLogState(), {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    engineSessionId: 'engine-reset',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  state = reduceServerFrame(state, messageFrame('discarded'))
  state = reduceServerFrame(state, {
    kind: 'transcript.reset',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
  })
  state = reduceServerFrame(state, messageFrame('retained replay', true))

  const log = selectRawMessageLog(state, sessionId)
  expect(log.inputEnabled).toBe(true)
  expect(log.messages).toHaveLength(1)
  expect(log.messages[0]).toMatchObject({
    message: { content: 'retained replay' },
  })
  expect(log.truncated).toBe(false)
  expect(log.error).toBeNull()
})

test('transcript retention boundaries do not reach the live error line', () => {
  // They ride `kind:'error'` to reuse the channel, but retention is working as
  // designed and there is nothing to act on. The history-replay boundary remains
  // available to the preview/restore surface through the transcript cache.
  const ready: ServerFrame = {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  }
  let suppressed = reduceServerFrame(createRawMessageLogState(), ready)
  suppressed = reduceServerFrame(suppressed, {
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    // app/main/replayBuffer.ts:76, N = DEFAULT_MAX_BUFFERED_FRAMES (8,000).
    requestId: REPLAY_BUFFER_TRUNCATION_REQUEST_ID,
    code: 'internal_error',
    message: 'Only the 8000 most recent messages are shown.',
    retryable: false,
  })
  expect(selectRawMessageLog(suppressed, 'session-1').error).toBeNull()

  // The history-replay sibling is also omitted from this live error store.
  let restored = reduceServerFrame(createRawMessageLogState(), ready)
  restored = reduceServerFrame(restored, {
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    requestId: HISTORY_REPLAY_TRUNCATION_REQUEST_ID,
    code: 'internal_error',
    message: 'Earlier restored history was omitted.',
    retryable: false,
  })
  expect(selectRawMessageLog(restored, 'session-1').error).toBeNull()

  // A real internal_error with no request id is untouched.
  let state = reduceServerFrame(createRawMessageLogState(), ready)
  state = reduceServerFrame(state, {
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    code: 'internal_error',
    message: 'turn failed',
    retryable: false,
  })
  expect(selectRawMessageLog(state, 'session-1').error).toBe('turn failed')
})

test('an evicted image preview shows its unavailable notice', () => {
  let state = reduceServerFrame(createRawMessageLogState(), {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready', protocolVersion: 1, inputEnabled: true,
      activeTurn: false, abort: { status: 'idle' }, goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  state = reduceServerFrame(state, {
    kind: 'error', protocolVersion: PROTOCOL_VERSION, sessionId: 'session-1',
    requestId: PREVIEW_REPLAY_TRUNCATION_REQUEST_ID,
    code: 'internal_error',
    message: 'Some earlier generated image previews are no longer available.',
    retryable: false,
  })
  expect(selectRawMessageLog(state, 'session-1').error).toBe(
    'Some earlier generated image previews are no longer available.',
  )
})

test('keys logs by ready session and rejects frames for an unattached session', () => {
  let state = createRawMessageLogState()
  state = reduceServerFrame(state, {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  state = reduceServerFrame(state, {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-2',
    event: {
      type: 'message',
      message: { type: 'result', subtype: 'success' },
    },
  })

  expect(Object.keys(state.sessions)).toEqual(['session-1'])
  expect(selectRawMessageLog(state, 'session-1').messages).toEqual([])
})

test('session removal releases the raw message log', () => {
  let state = reduceServerFrame(createRawMessageLogState(), {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'removed',
    engineSessionId: 'engine-removed',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  state = reduceServerFrame(state, {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'removed',
    event: { type: 'message', message: { type: 'result', subtype: 'success' } },
  })

  state = reduceServerFrame(state, {
    type: 'session-removed',
    sessionId: 'removed',
  })

  expect(state.sessions).toEqual({})
})

test('bounds raw retention by serialized UTF-8 bytes and exposes truncation', () => {
  let state = createRawMessageLogState()
  state = reduceServerFrame(state, {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })

  const first = {
    type: 'result' as const,
    subtype: 'success' as const,
    result: '界'.repeat(20),
  }
  const second = {
    type: 'result' as const,
    subtype: 'success' as const,
    result: 'kept',
  }
  const secondBytes = Buffer.byteLength(JSON.stringify(second), 'utf8')
  state = reduceServerFrameWithLimits(
    state,
    {
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: 'session-1',
      event: { type: 'message', message: first },
    },
    { maxMessages: 10, maxBytes: secondBytes },
  )
  state = reduceServerFrameWithLimits(
    state,
    {
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: 'session-1',
      event: { type: 'message', message: second },
    },
    { maxMessages: 10, maxBytes: secondBytes },
  )

  const active = selectRawMessageLog(state, 'session-1')
  expect(active.messages).toEqual([second])
  expect(active.retainedBytes).toBe(secondBytes)
  expect(active.truncated).toBe(true)
})

test('in-run restore: raw message log does not duplicate replayed history (SF-1)', () => {
  // Same appSessionId, store never torn down, replay carries the same uuids
  // (F1/F2 same-source). The transcript projector dedupes; the raw log must
  // too — pre-fix this appended the whole history again (2 ≠ 1).
  const sessionId = 'session-restore'
  const ready = (): ServerFrame => ({
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    engineSessionId: 'engine-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  const message = (uuid: string, replay?: true) =>
    ({
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      ...(replay ? { replay: true as const } : {}),
      event: {
        type: 'message',
        message: {
          type: 'assistant',
          uuid,
          session_id: 'engine-1',
          parent_tool_use_id: null,
          message: {
            id: `msg_${uuid}`,
            role: 'assistant',
            content: [{ type: 'text', text: 'pineapple' }],
          },
        },
      },
    }) as never

  let state = createRawMessageLogState()
  state = reduceServerFrame(state, ready())
  state = reduceServerFrame(state, message('00000000-0000-4000-8000-0000000000aa'))
  // Crash → restore reuses the appSessionId; the resumed sidecar replays.
  state = reduceServerFrame(state, ready())
  state = reduceServerFrame(
    state,
    message('00000000-0000-4000-8000-0000000000aa', true),
  )
  expect(selectRawMessageLog(state, sessionId).messages).toHaveLength(1)

  // A replayed message NOT already retained still lands (evicted pre-crash, or
  // the reload path where the store is fresh). What that does to ORDER on a log
  // that has already evicted is pinned by the two convergence tests below.
  state = reduceServerFrame(
    state,
    message('00000000-0000-4000-8000-0000000000bb', true),
  )
  expect(selectRawMessageLog(state, sessionId).messages).toHaveLength(2)

  // Live (non-replay) frames are never deduped — the raw view shows arrivals.
  state = reduceServerFrame(state, message('00000000-0000-4000-8000-0000000000bb'))
  expect(selectRawMessageLog(state, sessionId).messages).toHaveLength(3)
})

test('in-run restore of an EVICTED log converges on the correct chronological tail', () => {
  // The capped-log half of SF-1, and the reason it needs no guard. An evicted
  // uuid is not retained, so it passes the dedupe and re-appends BEHIND newer
  // rows; eviction then cuts from the front, which is momentarily the newer end.
  // That inversion is transient: replay arrives oldest-first, so the last frames
  // processed are the true newest ones and the window lands back on the right
  // tail. Pinned here because it is not obvious from reading the reducer, and
  // because `contextUsage.ts` scans this array backwards for the newest
  // `compact_boundary` — a PERSISTENT inversion would floor out every real
  // anchor and pin the gauge at 0%.
  const sessionId = 'session-capped'
  const frame = (uuid: string, replay?: true): ServerFrame =>
    ({
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      ...(replay ? { replay: true as const } : {}),
      event: {
        type: 'message',
        message: {
          type: 'assistant',
          uuid,
          session_id: 'engine-1',
          parent_tool_use_id: null,
          message: {
            id: `msg_${uuid}`,
            role: 'assistant',
            content: [{ type: 'text', text: uuid }],
          },
        },
      },
    }) as never
  const limits = { maxMessages: 2, maxBytes: 1024 * 1024 }
  const uuidOf = (message: unknown): unknown =>
    (message as { uuid?: unknown }).uuid

  let state = reduceServerFrame(createRawMessageLogState(), {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    engineSessionId: 'engine-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  for (const uuid of ['aaa', 'bbb', 'ccc']) {
    state = reduceServerFrameWithLimits(state, frame(uuid), limits)
  }
  const capped = selectRawMessageLog(state, sessionId)
  expect(capped.messages.map(uuidOf)).toEqual(['bbb', 'ccc'])
  expect(capped.truncated).toBe(true)

  // Crash → restore replays the FULL history, oldest first. 'aaa' was evicted,
  // so it is not deduped by uuid.
  for (const uuid of ['aaa', 'bbb', 'ccc']) {
    state = reduceServerFrameWithLimits(state, frame(uuid, true), limits)
  }

  const restored = selectRawMessageLog(state, sessionId)
  expect(restored.messages.map(uuidOf)).toEqual(['bbb', 'ccc'])
})

test('a replay cut short mid-burst is the one case that leaves the log inverted', () => {
  // The transient from the test above, frozen. Only reachable if the replay
  // stops partway (the connection drops mid-burst): 'aaa' has re-landed at the
  // end and the newer 'bbb' was evicted for it. The next completed replay
  // restores order, so this is bounded, not corruption — recorded so a future
  // reader knows the inversion was measured rather than assumed.
  const sessionId = 'session-partial'
  const frame = (uuid: string, replay?: true): ServerFrame =>
    ({
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId,
      ...(replay ? { replay: true as const } : {}),
      event: {
        type: 'message',
        message: {
          type: 'assistant',
          uuid,
          session_id: 'engine-1',
          parent_tool_use_id: null,
          message: {
            id: `msg_${uuid}`,
            role: 'assistant',
            content: [{ type: 'text', text: uuid }],
          },
        },
      },
    }) as never
  const limits = { maxMessages: 2, maxBytes: 1024 * 1024 }
  const uuidOf = (message: unknown): unknown =>
    (message as { uuid?: unknown }).uuid

  let state = reduceServerFrame(createRawMessageLogState(), {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    engineSessionId: 'engine-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  for (const uuid of ['aaa', 'bbb', 'ccc']) {
    state = reduceServerFrameWithLimits(state, frame(uuid), limits)
  }
  state = reduceServerFrameWithLimits(state, frame('aaa', true), limits)

  expect(selectRawMessageLog(state, sessionId).messages.map(uuidOf)).toEqual([
    'ccc',
    'aaa',
  ])
})

test('the turn boundary moves inputEnabled and leaves the message log alone', () => {
  // The composer gate (`selectComposerGate`) reads BOTH this copy of
  // `inputEnabled` and `connectionState`'s. They must move together, or the
  // composer ends up half-enabled mid-turn.
  let state = reduceServerFrame(createRawMessageLogState(), {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })

  const turnStatus = (activeTurn: boolean) =>
    ({
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: 'session-1',
      event: { type: 'turn.status', activeTurn },
    }) as unknown as ServerFrame

  state = reduceServerFrame(state, turnStatus(true))
  expect(selectRawMessageLog(state, 'session-1').inputEnabled).toBe(false)
  // A turn boundary is not a message: the raw debug view must not gain a row.
  expect(selectRawMessageLog(state, 'session-1').messages).toEqual([])

  state = reduceServerFrame(state, turnStatus(false))
  expect(selectRawMessageLog(state, 'session-1').inputEnabled).toBe(true)
  expect(selectRawMessageLog(state, 'session-1').messages).toEqual([])
})

test('a turn frame before the ready frame is a no-op', () => {
  const state = createRawMessageLogState()
  expect(
    reduceServerFrame(state, {
      kind: 'event',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: 'ghost',
      event: { type: 'turn.status', activeTurn: true },
    } as unknown as ServerFrame),
  ).toBe(state)
})

/* Slash-command replay identity (bug, 2026-08-08). This store dedupes replayed
 * frames by uuid independently of the transcript projector, so the producer fix
 * (src/utils/processUserInput/processSlashCommand.tsx `case 'local'` carrying
 * the submitted uuid onto the persisted breadcrumb) has to hold here too. */

function slashMessageFrame(
  content: string,
  uuid: string,
  replay?: true,
): ServerFrame {
  return {
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    ...(replay ? { replay: true } : {}),
    event: {
      type: 'message',
      message: {
        type: 'user',
        message: { role: 'user', content },
        parent_tool_use_id: null,
        session_id: 'engine-session-1',
        uuid,
      },
    },
  } as ServerFrame
}

test('a replayed slash breadcrumb sharing the submit uuid is not logged twice', () => {
  const uuid = '00000000-0000-4000-8000-0000000009f1'
  let state = createRawMessageLogState()
  state = reduceServerFrame(state, {
    kind: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    engineSessionId: 'engine-session-1',
    payload: {
      type: 'app.ready',
      protocolVersion: 1,
      inputEnabled: true,
      activeTurn: false,
      abort: { status: 'idle' },
      goalSnapshot: null,
      pendingPermissionRequests: [],
    },
  })
  // Live echo, then the resumed sidecar's persisted breadcrumb for the same
  // submission. Different CONTENT, same identity.
  state = reduceServerFrame(state, slashMessageFrame('/compact', uuid))
  state = reduceServerFrame(
    state,
    slashMessageFrame(
      '<command-name>/compact</command-name>\n' +
        '<command-message>compact</command-message>\n' +
        '<command-args></command-args>',
      uuid,
      true,
    ),
  )

  const log = selectRawMessageLog(state, 'session-1')
  const held = log.messages.filter(
    message =>
      typeof message === 'object' &&
      message !== null &&
      (message as { uuid?: string }).uuid === uuid,
  )
  expect(held).toHaveLength(1)
})

function readyFrame(sessionId: string): ServerFrame {
  return {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId,
    engineSessionId: `engine-${sessionId}`,
    payload: {
      type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [],
    },
  }
}

function resultFrame(sessionId: string, uuid: string | undefined, result: string, replay = false) {
  return {
    kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId,
    ...(replay && { replay: true }),
    event: { type: 'message', message: { type: 'result', subtype: 'success', uuid, result } },
  } as const satisfies ServerFrame
}

function resetFrame(sessionId: string): ServerFrame {
  return { kind: 'transcript.reset', protocolVersion: PROTOCOL_VERSION, sessionId }
}

function errorFrame(sessionId: string, message: string, requestId?: string): ServerFrame {
  return { kind: 'error', protocolVersion: PROTOCOL_VERSION, sessionId, code: 'internal_error', message, retryable: false, requestId }
}

test('a mixed delivery matches sequential reduction and preserves untouched snapshots', () => {
  let previous = [readyFrame('kept'), readyFrame('main'), errorFrame('main', 'failed'),
    resultFrame('kept', 'same', 'untouched'), resultFrame('main', 'same', 'before reset'),
  ].reduce(reduceServerFrame, createRawMessageLogState())
  previous = reduceRawMessageLog(previous, { type: 'notice-dismissed', sessionId: 'main', notice: 'failed' })
  for (const session of Object.values(previous.sessions)) {
    Object.freeze(session.messages)
    Object.freeze(session.messageBytes)
    Object.freeze(session)
  }
  Object.freeze(previous.sessions)
  Object.freeze(previous)

  const held = resultFrame('main', 'same', 'after reset', true)
  const other = resultFrame('other', 'same', 'session-scoped ID', true)
  const frames: ServerFrame[] = [
    resultFrame('unknown', 'same', 'ignored before ready', true),
    resetFrame('unknown'),
    { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'main', event: { type: 'turn.status', activeTurn: true } } as ServerFrame,
    resultFrame('main', 'same', 'suppressed before reset', true),
    resultFrame('main', undefined, 'discarded before reset', true),
    errorFrame('other', 'display preview warning', PREVIEW_REPLAY_TRUNCATION_REQUEST_ID),
    other,
    resetFrame('main'),
    held,
    resultFrame('main', 'same', 'suppressed after reset', true),
    resultFrame('main', '', 'retained empty ID', true),
    resultFrame('main', undefined, 'retained missing ID', true),
    resultFrame('main', '', 'another empty ID', true),
    resultFrame('main', undefined, 'another missing ID', true),
    errorFrame('main', 'ignored boundary', REPLAY_BUFFER_TRUNCATION_REQUEST_ID),
    errorFrame('other', 'ignored history boundary', HISTORY_REPLAY_TRUNCATION_REQUEST_ID),
    readyFrame('main'),
  ]
  for (let end = 0; end <= frames.length; end++) {
    const partial = frames.slice(0, end)
    expect(reduceRawMessageLog(previous, batch(partial))).toEqual(partial.reduce(reduceServerFrame, previous))
  }

  const next = reduceRawMessageLog(previous, batch(frames))
  expect(next.sessions.kept).toBe(previous.sessions.kept)
  expect(next.sessions.main?.messages[0]).toBe(held.event.message)
  expect(next.sessions.main).toMatchObject({ inputEnabled: true, error: null, dismissedNotice: null })
  expect(next.sessions.other).toMatchObject({ inputEnabled: false, error: 'display preview warning', messages: [other.event.message] })
  expect(reduceRawMessageLog(next, batch([
    resultFrame('main', 'same', 'duplicate only', true),
    resultFrame('other', 'same', 'duplicate only', true),
  ]))).toBe(next)
  expect(reduceRawMessageLog(next, { type: 'session-removed', sessionId: 'main' }).sessions.main).toBeUndefined()
})

test('eviction counts both live copies and allows replay once the last copy leaves', () => {
  const limits = { maxMessages: 3, maxBytes: 10000 }
  const previous = [readyFrame('s'), resultFrame('s', 'r', 'first live copy'),
    resultFrame('s', 'r', 'second live copy'), resultFrame('s', 'c', 'earlier message'),
  ].reduce(reduceServerFrame, createRawMessageLogState())
  const d = resultFrame('s', 'd', 'evicts first copy')
  const e = resultFrame('s', 'e', 'evicts second copy')
  const r = resultFrame('s', 'r', 'readmitted after eviction', true)
  const frames = [
    ...Array.from({ length: 9 }, () => resultFrame('s', 'r', 'already held', true)),
    d, resultFrame('s', 'r', 'still held once', true), e, r,
  ]
  for (let end = 1; end <= frames.length; end++) {
    const partial = frames.slice(0, end)
    expect(reduceServerFramesWithLimits(previous, partial, limits)).toEqual(
      partial.reduce((state, frame) => reduceServerFrameWithLimits(state, frame, limits), previous),
    )
  }
  expect(reduceServerFramesWithLimits(previous, frames, limits).sessions.s).toMatchObject({
    truncated: true, messages: [d.event.message, e.event.message, r.event.message],
  })
})

test('single-message appends reach and pass the raw message count cap', () => {
  const frames = Array.from({ length: 7999 }, (_, i) => resultFrame('s', String(i), `message ${i}`))
  const initial = reduceRawMessageLog(createRawMessageLogState(), batch([readyFrame('s'), ...frames]))
  const before = initial.sessions.s!
  const beforeMessages = frames.map(frame => frame.event.message)
  const byteLength = (message: unknown) => Buffer.byteLength(JSON.stringify(message), 'utf8')
  const beforeBytes = beforeMessages.map(byteLength)
  Object.freeze(before.messages)
  Object.freeze(before.messageBytes)

  const first = resultFrame('s', '7999', 'at cap')
  const atCap = reduceServerFrame(initial, first)
  const full = atCap.sessions.s!
  const fullMessages = [...beforeMessages, first.event.message]
  const fullBytes = [...beforeBytes, byteLength(first.event.message)]
  expect(full).toMatchObject({
    messages: fullMessages,
    messageBytes: fullBytes,
    retainedBytes: fullBytes.reduce((sum, size) => sum + size, 0),
    truncated: false,
  })
  expect(full.messages).toHaveLength(8000)
  expect(full.messageBytes).toHaveLength(8000)
  expect(full.messages[0]).toBe(before.messages[0])
  expect(full.messages.at(-1)).toBe(first.event.message)
  Object.freeze(full.messages)
  Object.freeze(full.messageBytes)

  const second = resultFrame('s', '8000', 'past cap')
  const capped = reduceServerFrame(atCap, second).sessions.s!
  const cappedBytes = [...fullBytes.slice(1), byteLength(second.event.message)]
  expect(capped).toMatchObject({
    messages: [...fullMessages.slice(1), second.event.message],
    messageBytes: cappedBytes,
    retainedBytes: cappedBytes.reduce((sum, size) => sum + size, 0),
    truncated: true,
  })
  expect(capped.messages).toHaveLength(8000)
  expect(capped.messageBytes).toHaveLength(8000)
  expect(capped.messages[0]).toBe(full.messages[1])
  expect(capped.messages.at(-1)).toBe(second.event.message)
  expect(before.messages).toEqual(beforeMessages)
  expect(before.messageBytes).toEqual(beforeBytes)
  expect(full.messages).toEqual(fullMessages)
  expect(full.messageBytes).toEqual(fullBytes)
})

test('one large live result keeps the exact byte-limited suffix and its replay identities', () => {
  const frames = Array.from({ length: 100 }, (_, index) => resultFrame('s', String(index), 'part'))
  const initial = reduceRawMessageLog(createRawMessageLogState(), batch([readyFrame('s'), ...frames]))
  const prior = initial.sessions.s!
  Object.freeze(prior.messages)
  Object.freeze(prior.messageBytes)
  const result = resultFrame('s', 'large', '界'.repeat(2400))
  const bytes = Buffer.byteLength(JSON.stringify(result.event.message))
  const sizes = [...prior.messageBytes.slice(-2), bytes]
  const limits = { maxBytes: sizes.reduce((a, b) => a + b), maxMessages: 100 }
  const next = reduceServerFrameWithLimits(initial, result, limits)
  expect(next.sessions.s).toMatchObject({
    messages: [...prior.messages.slice(-2), result.event.message],
    messageBytes: sizes, retainedBytes: limits.maxBytes, truncated: true,
  })
  expect(reduceServerFrameWithLimits(next, { ...frames[99]!, replay: true }, limits)).toBe(next)
  const returned = reduceServerFrameWithLimits(next, { ...frames[0]!, replay: true }, limits)
  expect(returned.sessions.s!.messages.at(-1)).toBe(frames[0]!.event.message)
  for (const cap of [{ ...limits, maxBytes: bytes - 1 }, { ...limits, maxMessages: 0 }]) {
    expect(reduceServerFrameWithLimits(initial, result, cap).sessions.s).toMatchObject({
      messages: [], messageBytes: [], retainedBytes: 0, truncated: true,
    })
  }
})

test('a maximum-size attachment and its repeated replay preserve the full raw history', () => {
  const frames = Array.from({ length: MAX_HISTORY_REPLAY_FRAMES }, (_, i) => resultFrame('s', `result-${i}`, `message ${i}`, true))
  const delivery = [readyFrame('s'), ...frames]
  const initial = createRawMessageLogState()
  const next = reduceRawMessageLog(initial, batch(delivery))
  expect(next).toEqual(delivery.reduce(reduceServerFrame, initial))
  expect(next.sessions.s?.messages).toHaveLength(MAX_HISTORY_REPLAY_FRAMES)
  expect(reduceRawMessageLog(next, batch(frames))).toBe(next)
})

test('UTF-8 retention trims before the next replay, including oversized messages', () => {
  const older = resultFrame('s', 'older', '界'.repeat(DEFAULT_MAX_RAW_MESSAGE_BYTES / 4))
  const oversized = resultFrame('s', 'oversized', '界'.repeat(DEFAULT_MAX_RAW_MESSAGE_BYTES / 2), true)
  const replayOlder = resultFrame('s', 'older', 'evicted older ID returns', true)
  const frames = [
    readyFrame('s'), older,
    ...Array.from({ length: 9 }, () => resultFrame('s', 'older', 'duplicate', true)),
    oversized, replayOlder,
  ]
  const initial = createRawMessageLogState()
  const next = reduceRawMessageLog(initial, batch(frames))
  expect(next).toEqual(frames.reduce(reduceServerFrame, initial))
  const bytes = Buffer.byteLength(JSON.stringify(replayOlder.event.message), 'utf8')
  expect(next.sessions.s).toMatchObject({
    truncated: true, messages: [replayOlder.event.message], messageBytes: [bytes], retainedBytes: bytes,
  })
})

test('UTF-8 accounting matches serialized bytes across encoder buffer boundaries', () => {
  const ascii = resultFrame('s', 'ascii', 'ASCII with controls\n\t\0"\\'.repeat(4000))
  const empty = resultFrame('s', 'mixed', '')
  // Place a four-byte emoji one byte before the end of the scratch buffer.
  const prefixBytes = Buffer.byteLength(JSON.stringify(empty.event.message)) - 2
  const mixed = resultFrame('s', 'mixed',
    'a'.repeat(64 * 1024 - prefixBytes - 1) + '😀' +
    'ภาษาไทย😀\n\r\t\0"\\\ud800x\udfff'.repeat(8000),
  )
  const frames = [ascii, mixed]
  const messages = frames.map(frame => frame.event.message)
  const sizes = messages.map(message => Buffer.byteLength(JSON.stringify(message)))
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const initial = reduceServerFrame(createRawMessageLogState(), readyFrame('s'))
  const limits = { maxMessages: 10, maxBytes: total + 1 }
  const sequential = frames.reduce(
    (state, frame) => reduceServerFrameWithLimits(state, frame, limits), initial,
  )
  const batched = reduceServerFramesWithLimits(initial, frames, limits)
  for (const state of [sequential, batched]) {
    expect(state.sessions.s).toMatchObject({
      messages, messageBytes: sizes, retainedBytes: total, truncated: false,
    })
  }

  const belowLimit = { maxMessages: 10, maxBytes: total - 1 }
  const trimmed = frames.reduce(
    (state, frame) => reduceServerFrameWithLimits(state, frame, belowLimit), initial,
  )
  expect(trimmed.sessions.s).toMatchObject({
    messages: [mixed.event.message], messageBytes: [sizes[1]],
    retainedBytes: sizes[1], truncated: true,
  })
  expect(reduceServerFramesWithLimits(initial, frames, belowLimit)).toEqual(trimmed)
})
