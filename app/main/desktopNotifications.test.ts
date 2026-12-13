import { describe, expect, test } from 'bun:test'
import { createDesktopNotifications, type DesktopNotificationHandle } from './desktopNotifications.js'
import { sessionDescriptorFixture } from '../shared/sessionDescriptor.fixture.js'
import type { ServerFrame } from '../shared/protocol.js'
import type { SessionDescriptor } from '../shared/hostApi.js'
import type { TurnRetryResult } from '../shared/notificationNavigation.js'
import { createTranscriptState, projectServerFrames, selectNestedTranscriptRows } from '../renderer/src/transcriptProjector.js'
import { retryableTurn } from '../renderer/src/turnFailure.js'
import { PROTOCOL_VERSION } from '../shared/protocol.js'
import { buildPermissionOptions } from '../renderer/src/permissionPromptModel.js'
import { turnFailureCopy } from '../renderer/src/turnFailure.js'
import type { PendingQuestion, ResolvedQuestion } from '../shared/nonblockingQuestions.js'

const pendingQuestion = (toolUseId = 'question-tool', questionIndex = 0): PendingQuestion => ({
  toolUseId, questionIndex, sourceMessageUuid: 'question-message',
  question: 'Which approach?', options: [{ label: 'First', description: 'First approach' }], multiSelect: false,
})

function cardRows(frames: ServerFrame[]) {
  const ready: ServerFrame = {
    kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', engineSessionId: 'engine-a',
    payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false, abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] },
  }
  return selectNestedTranscriptRows(projectServerFrames(createTranscriptState(), [ready, ...frames]), 'a')
}

function harness(descriptor: Partial<SessionDescriptor> = {}, sendSuccess = true, sendRetry?: () => TurnRetryResult) {
  const handles: Array<{ options: any; closed: boolean; emit: (event: string, ...args: any[]) => void }> = []
  const sent: any[] = [], opened: any[] = []
  const sessionReads: string[] = [], badgeWrites: string[] = []
  const descriptors = new Map<string, SessionDescriptor | undefined>()
  let badge = '', focused = false, retryBlocked = false
  const prefs = { notify: 'all' as 'all' | 'waiting' | 'off', dockBadge: true }
  const coordinator = createDesktopNotifications({
    getSession: id => {
      sessionReads.push(id)
      return descriptors.has(id) ? descriptors.get(id) : sessionDescriptorFixture({ appSessionId: id, cwd: '/projects/cat-code', title: 'Fix tests', ...descriptor })
    },
    isAppFocused: () => focused, getPreferences: () => prefs,
    isRetryBlocked: () => retryBlocked,
    createNotification: options => {
      const listeners = new Map<string, (...args: any[]) => void>()
      const h = { options, closed: false, emit: (event: string, ...args: any[]) => listeners.get(event)?.({}, ...args) }
      handles.push(h)
      return { on(event, cb) { listeners.set(event, cb); return this }, show() {}, close() { h.closed = true; h.emit('close') } } as DesktopNotificationHandle
    },
    setBadge: text => { badge = text; badgeWrites.push(text) }, openSession: (...args) => { opened.push(args) }, send: (...args) => { sent.push(args); return sendSuccess },
    ...(sendRetry ? { sendRetry: (...args) => { sent.push(args); return sendRetry() } } : {}),
  })
  const frame = (value: any, id = 'a') => coordinator.receive(id, { sessionId: id, ...value } as ServerFrame)
  const event = (value: any, replay = false, id = 'a') => frame({ kind: 'event', event: value, ...(replay ? { replay: true } : {}) }, id)
  const request = (id = 'r', tool = 'Bash', input: any = { command: 'pwd' }) => ({ requestId: id, request: { subtype: 'can_use_tool' as const, tool_use_id: `tool-${id}`, tool_name: tool, input, permission_suggestions: [] } })
  const permission = (id = 'r', tool = 'Bash', input?: any) => event({ type: 'permission.requested', request: request(id, tool, input) })
  let serial = 0
  const message = (message: any, replay = false) => event({ type: 'message', message: message && { uuid: `frame-${++serial}`, ...(message.type === 'result' ? { is_error: false } : {}), ...message } }, replay)
  return { coordinator, frame, event, request, permission, message, handles, sent, opened, prefs, sessionReads, badgeWrites, descriptors, badge: () => badge, focus: (value: boolean) => { focused = value }, blockRetry: (value: boolean) => { retryBlocked = value } }
}

describe('desktop notifications', () => {
  test('offscreen nonblocking question badges during and after the turn, and viewing does not resolve it', () => {
    const h = harness()
    h.event({ type: 'turn.status', activeTurn: true })
    h.event({ type: 'question.snapshot', snapshot: { pending: [pendingQuestion()], resolved: [] } })
    expect(h.badge()).toBe('1')
    expect(h.handles).toHaveLength(1)
    h.message({ type: 'result', subtype: 'success' })
    h.event({ type: 'turn.status', activeTurn: false })
    expect(h.badge()).toBe('1')
    expect(h.handles).toHaveLength(1)
    h.coordinator.onScreenChanged('a')
    expect(h.badge()).toBe('')
    expect(h.handles[0]!.closed).toBe(true)
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('1')
    expect(h.handles).toHaveLength(1)
    expect(h.sent).toHaveLength(0)
  })
  test.each(['answered', 'dismissed'] as const)('nonblocking question %s snapshot clears its badge and fences its notice', state => {
    const h = harness()
    h.event({ type: 'turn.status', activeTurn: true })
    const question = pendingQuestion()
    h.event({ type: 'question.snapshot', snapshot: { pending: [question], resolved: [] } })
    const old = h.handles[0]!
    const resolved: ResolvedQuestion = { ...question, state, ...(state === 'answered' ? { answer: 'First' } : {}) }
    h.event({ type: 'question.snapshot', snapshot: { pending: [], resolved: [resolved] } })
    expect(h.badge()).toBe('')
    expect(old.closed).toBe(true)
    old.emit('click')
    expect(h.opened).toHaveLength(0)
    h.coordinator.onScreenChanged('a')
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('')
  })
  test('multiple nonblocking questions and permissions count once per session', () => {
    const h = harness()
    const questions = [pendingQuestion(), pendingQuestion('question-tool', 1), pendingQuestion('other-tool')]
    const snapshot = (pending: PendingQuestion[], id = 'a') => h.event({ type: 'question.snapshot', snapshot: { pending, resolved: [] } }, false, id)
    snapshot(questions)
    h.permission()
    expect(h.badge()).toBe('1')
    snapshot([pendingQuestion()], 'b')
    expect(h.badge()).toBe('2')
    snapshot(questions.slice(1))
    expect(h.badge()).toBe('2')
    h.event({ type: 'permission.resolved', request: h.request() })
    expect(h.badge()).toBe('2')
    snapshot([])
    expect(h.badge()).toBe('1')
    snapshot([], 'b')
    expect(h.badge()).toBe('')
  })
  test.each(['lifecycle', 'removed', 'parked', 'spawning', 'exited', 'disconnected', 'dispose'] as const)('nonblocking question %s cleanup retires badge and pending state', cleanup => {
    const h = harness()
    h.event({ type: 'turn.status', activeTurn: true })
    h.event({ type: 'question.snapshot', snapshot: { pending: [pendingQuestion()], resolved: [] } })
    const old = h.handles[0]!
    expect(h.badge()).toBe('1')
    if (cleanup === 'dispose') h.coordinator.dispose()
    else if (cleanup === 'lifecycle') h.frame({ kind: 'lifecycle', status: 'exited' })
    else if (cleanup === 'removed') h.coordinator.receiveHostEvent({ type: 'session-removed', appSessionId: 'a' })
    else h.coordinator.receiveHostEvent({ type: 'session-status', session: sessionDescriptorFixture({ appSessionId: 'a', cwd: '/projects/cat-code', status: cleanup === 'parked' ? 'disconnected' : cleanup, parked: cleanup === 'parked' }) })
    expect(h.badge()).toBe('')
    expect(old.closed).toBe(true)
    old.emit('click')
    expect(h.opened).toHaveLength(0)
    h.event({ type: 'turn.status', activeTurn: true })
    h.coordinator.onScreenChanged('a')
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('')
  })
  test.each(['all', 'waiting', 'off'] as const)('nonblocking questions respect on-screen suppression and independent Dock preference with notifications %s', notify => {
    const h = harness()
    h.prefs.notify = notify
    h.coordinator.onScreenChanged('a')
    h.event({ type: 'turn.status', activeTurn: true })
    h.event({ type: 'question.snapshot', snapshot: { pending: [pendingQuestion()], resolved: [] } })
    expect(h.badge()).toBe('')
    expect(h.handles).toHaveLength(0)
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('1')
    expect(h.handles).toHaveLength(0)
    h.prefs.dockBadge = false
    h.coordinator.preferencesChanged()
    expect(h.badge()).toBe('')
    h.prefs.dockBadge = true
    h.coordinator.preferencesChanged()
    expect(h.badge()).toBe('1')
    h.focus(true)
    h.coordinator.focusChanged()
    expect(h.badge()).toBe('1')

    const offscreen = harness()
    offscreen.prefs.notify = notify
    offscreen.prefs.dockBadge = false
    offscreen.event({ type: 'turn.status', activeTurn: true })
    offscreen.event({ type: 'question.snapshot', snapshot: { pending: [pendingQuestion()], resolved: [] } })
    expect(offscreen.handles).toHaveLength(notify === 'off' ? 0 : 1)
    expect(offscreen.badge()).toBe('')
    offscreen.prefs.dockBadge = true
    offscreen.coordinator.preferencesChanged()
    expect(offscreen.badge()).toBe('1')
  })
  test.each(['Bash', 'AskUserQuestion', 'ExitPlanMode'])('on-screen %s stays pending and counts again off screen without replay', tool => {
    const h = harness()
    h.coordinator.onScreenChanged('a')
    h.permission('r', tool)
    expect(h.handles).toHaveLength(0)
    expect(h.badge()).toBe('')
    expect(h.sent).toHaveLength(0)
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('1')
    expect(h.handles).toHaveLength(0)
    h.event({ type: 'permission.resolved', request: h.request('r', tool) })
    expect(h.badge()).toBe('')
  })
  test('on-screen selection closes and fences old handles, ignores unknown ids, and leaves other sessions audible', () => {
    const h = harness()
    h.permission()
    const old = h.handles[0]!
    h.coordinator.onScreenChanged('a')
    expect(old.closed).toBe(true)
    old.emit('click')
    old.emit('action', 0)
    old.emit('reply', 'answer')
    expect(h.opened).toHaveLength(0)
    expect(h.sent).toHaveLength(0)
    h.descriptors.set('unknown', undefined)
    h.coordinator.onScreenChanged('unknown')
    h.permission('second')
    expect(h.handles).toHaveLength(1)
    h.event({ type: 'permission.requested', request: h.request('other') }, false, 'b')
    expect(h.handles).toHaveLength(2)
    expect(h.badge()).toBe('1')
    h.coordinator.onScreenChanged('b')
    expect(h.badge()).toBe('1')
    expect(h.handles[1]!.closed).toBe(true)
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('2')
    expect(h.handles).toHaveLength(2)
  })
  test('viewing a failure acknowledges it permanently but a new failure counts again', () => {
    const h = harness()
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    expect(h.badge()).toBe('1')
    h.coordinator.onScreenChanged('a')
    expect(h.badge()).toBe('')
    expect(h.handles[0]!.closed).toBe(true)
    h.coordinator.onScreenChanged(null)
    expect(h.badge()).toBe('')
    expect(h.handles).toHaveLength(1)
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    expect(h.badge()).toBe('1')
    expect(h.handles).toHaveLength(2)
  })
  test.each(['success', 'error_during_execution'])('on-screen %s before turn closure never replays or badges after navigation', subtype => {
    for (const selectBeforeResult of [true, false]) {
      const h = harness()
      h.event({ type: 'turn.status', activeTurn: true })
      if (selectBeforeResult) h.coordinator.onScreenChanged('a')
      h.message({ type: 'result', subtype, is_error: subtype !== 'success' })
      if (!selectBeforeResult) h.coordinator.onScreenChanged('a')
      expect(h.badge()).toBe('')
      h.coordinator.onScreenChanged(null)
      h.event({ type: 'turn.status', activeTurn: false })
      expect(h.handles).toHaveLength(0)
      expect(h.badge()).toBe('')
    }
  })
  test('on-screen failures remain retryable without changing focus suppression', () => {
    const h = harness()
    h.coordinator.onScreenChanged('a')
    h.message({ type: 'user', message: { content: 'Task' } })
    h.message({ type: 'result', uuid: 'failed', subtype: 'error_during_execution', is_error: true })
    expect(h.badge()).toBe('')
    expect(h.coordinator.retry('a', 'a:failed:result')).toBe(true)
    expect(h.sent).toHaveLength(1)
    h.coordinator.onScreenChanged(null)
    h.focus(true)
    h.permission()
    expect(h.handles).toHaveLength(0)
    expect(h.badge()).toBe('1')
  })
  test('streaming reads only its session and waiting sessions without rewriting the native badge', () => {
    const h = harness()
    const stream = (id: string) => h.event({ type: 'message', message: { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'next' } } } }, false, id)
    for (const id of ['a', 'b', 'c', 'd']) stream(id)
    h.sessionReads.length = 0
    for (let i = 0; i < 12; i++) stream(['a', 'b', 'c', 'd'][i % 4]!)
    expect(h.sessionReads).toHaveLength(12)
    expect(h.badgeWrites).toEqual([''])

    h.permission()
    expect(h.badgeWrites).toEqual(['', '1'])
    h.sessionReads.length = 0
    for (let i = 0; i < 12; i++) stream('b')
    expect(h.sessionReads).toEqual(Array.from({ length: 12 }, () => ['b', 'a']).flat())
    expect(h.badgeWrites).toEqual(['', '1'])
    h.coordinator.focusChanged()
    h.coordinator.preferencesChanged()
    expect(h.badgeWrites).toEqual(['', '1'])
    h.event({ type: 'permission.resolved', request: h.request() })
    expect(h.badgeWrites).toEqual(['', '1', ''])
  })
  test.each(['removed', 'parked', 'spawning', 'exited', 'disconnected'] as const)('host %s retires waiting state and old actions before a fresh session notice', status => {
    const h = harness()
    h.permission()
    const old = h.handles.at(-1)!
    if (status === 'removed') h.coordinator.receiveHostEvent({ type: 'session-removed', appSessionId: 'a' })
    else h.coordinator.receiveHostEvent({ type: 'session-status', session: sessionDescriptorFixture({ appSessionId: 'a', cwd: '/projects/cat-code', status: status === 'parked' ? 'disconnected' : status, parked: status === 'parked' }) })
    expect(old.closed).toBe(true)
    expect(h.badge()).toBe('')
    old.emit('action', 0)
    expect(h.sent).toHaveLength(0)

    h.descriptors.set('a', sessionDescriptorFixture({ appSessionId: 'a', status: 'ready', cwd: '/projects/moved', title: 'New title' }))
    h.permission('new-request')
    expect(h.handles.at(-1)!.options.subtitle).toBe('moved · New title')
    expect(h.badgeWrites).toEqual(['1', '', '1'])
    h.handles.at(-1)!.emit('action', 0)
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0][1].requestId).toBe('new-request')
  })
  test('current session absence prevents stale banner actions and Retry', () => {
    const h = harness()
    h.message({ type: 'user', message: { content: 'Task' } })
    h.message({ type: 'result', uuid: 'failed', subtype: 'error_during_execution', is_error: true })
    const old = h.handles.at(-1)!
    h.descriptors.set('a', undefined)
    old.emit('action', 0)
    old.emit('click')
    expect(h.coordinator.retry('a', 'a:failed:result')).toBe(false)
    expect(h.sent).toHaveLength(0)
    expect(h.opened).toHaveLength(0)
    h.coordinator.focusChanged()
    expect(h.badge()).toBe('')
  })
  test('composer-blocked retries are absent, rechecked, and refreshed without another sound', () => {
    const h = harness()
    h.blockRetry(true)
    h.message({ type: 'user', message: { content: 'Original input' } })
    h.message({ type: 'result', uuid: 'blocked-result', subtype: 'error_during_execution', is_error: true })
    expect(h.handles.at(-1)!.options.actions).toEqual([])
    expect(h.coordinator.retry('a', 'a:blocked-result:result')).toBe(false)
    h.blockRetry(false)
    h.coordinator.retryBlockedChanged()
    const allowed = h.handles.at(-1)!
    expect(allowed.options.actions).toEqual([{ type: 'button', text: 'Retry' }])
    expect(allowed.options.silent).toBe(true)
    h.blockRetry(true)
    h.coordinator.retryBlockedChanged()
    expect(allowed.closed).toBe(true)
    allowed.emit('action', 0)
    expect(h.handles.at(-1)!.options.actions).toEqual([])
    expect(h.sent).toHaveLength(0)
    h.blockRetry(false)
    expect(h.coordinator.retry('a', 'a:blocked-result:result')).toBe(true)
    expect(h.sent).toHaveLength(1)
  })
  test.each(['assistant', 'stream'] as const)('recovered overload does not mask a later usage failure after %s output', output => {
    const h = harness()
    const frames: ServerFrame[] = []
    const receive = (message: unknown) => {
      const frame = { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', event: { type: 'message', message } } as ServerFrame
      frames.push(frame)
      h.frame(frame)
    }
    receive({ type: 'system', subtype: 'api_retry', uuid: 'retry', error: { message: 'Overloaded' }, error_status: 529, attempt: 1, retry_delay_ms: 1 })
    if (output === 'assistant') {
      receive({ type: 'assistant', uuid: 'recovered', message: { id: 'response', role: 'assistant', content: [{ type: 'text', text: 'Recovered' }] } })
    } else {
      receive({ type: 'stream_event', uuid: 'start', event: { type: 'message_start', message: { id: 'response' } } })
      receive({ type: 'stream_event', uuid: 'block', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      receive({ type: 'stream_event', uuid: 'delta', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Recovered' } } })
    }
    receive({ type: 'assistant', uuid: 'limit', error: 'rate_limit', message: { id: 'failure', role: 'assistant', content: [{ type: 'text', text: 'Usage limit reached' }] } })
    receive({ type: 'result', uuid: 'failed', subtype: 'error_during_execution', is_error: true, errors: [] })
    const result = cardRows(frames).reverse().find(row => row.kind === 'result')!
    expect(result.kind).toBe('result')
    if (result.kind !== 'result') throw new Error('Missing projected result')
    const card = turnFailureCopy(result)
    expect(card.title).toBe('Usage limit reached')
    expect(h.handles.at(-1)!.options.title).toBe(card.title)
    expect(h.handles.at(-1)!.options.body).toBe(card.detail)
    expect(h.handles.at(-1)!.options.actions).toEqual([{ type: 'button', text: 'Open Accounts' }])
  })
  test('result-only failure details classify identically on the card and native banner', () => {
    const h = harness()
    const frame = {
      kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'a',
      event: { type: 'message', message: { type: 'result', uuid: 'limit', subtype: 'error_during_execution', is_error: true, errors: ['Usage limit reached'] } },
    } as ServerFrame
    h.frame(frame)
    const result = cardRows([frame]).find(row => row.kind === 'result')!
    if (result.kind !== 'result') throw new Error('Missing projected result')
    const card = turnFailureCopy(result)
    expect(card.title).toBe('This turn could not finish')
    expect(h.handles.at(-1)!.options.title).toBe(card.title)
    expect(h.handles.at(-1)!.options.body).toBe(card.detail)
    expect(h.handles.at(-1)!.options.actions).toEqual([])
  })
  test('a result does not enable Retry or Finished reply before authoritative turn closure', () => {
    for (const subtype of ['success', 'error_during_execution']) {
      const h = harness()
      const frames = [
        { kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', engineSessionId: 'engine',
          payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false, abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] } },
        { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', event: { type: 'message', message: { type: 'user', uuid: 'user', message: { role: 'user', content: 'Repeat this' } } } },
        { kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', event: { type: 'message', message: { type: 'result', uuid: 'result', subtype, is_error: subtype !== 'success' } } },
      ] as ServerFrame[]
      h.frame(frames[0])
      h.event({ type: 'turn.status', activeTurn: true })
      h.frame(frames[1])
      h.frame(frames[2])
      const candidate = retryableTurn(selectNestedTranscriptRows(projectServerFrames(createTranscriptState(), frames), 'a'))
      expect(h.handles).toHaveLength(0)
      if (candidate) expect(h.coordinator.retry('a', candidate.resultId)).toBe(false)
      h.event({ type: 'turn.status', activeTurn: false })
      expect(h.handles).toHaveLength(1)
      if (candidate) h.handles[0]!.emit('action', 0)
      else h.handles[0]!.emit('reply', 'Follow up')
      expect(h.sent).toHaveLength(1)
    }
  })
  test('counts waiting sessions, not requests, even while focused; prefs are independent', () => {
    const h = harness(); h.permission(); h.permission('s')
    expect(h.badge()).toBe('1'); expect(h.handles[0]!.closed).toBe(true)
    h.event({ type: 'permission.requested', request: h.request() }, false, 'b')
    expect(h.badge()).toBe('2')
    h.focus(true); h.coordinator.focusChanged(); expect(h.handles.at(-1)!.closed).toBe(true)
    h.prefs.notify = 'off'; h.permission('t'); expect(h.handles.length).toBe(3); expect(h.badge()).toBe('2')
    h.prefs.dockBadge = false; h.coordinator.preferencesChanged(); expect(h.badge()).toBe('')
  })
  test('foreground suppresses every session and notice kind without suppressing pending input', () => {
    const h = harness()
    h.focus(true)
    h.permission()
    h.event({ type: 'permission.requested', request: h.request('other') }, false, 'b')
    h.permission('question', 'AskUserQuestion', { questions: [{ question: 'Which?', options: [], multiSelect: false }] })
    h.permission('plan', 'ExitPlanMode', { plan: 'Do it' })
    h.message({ type: 'result', subtype: 'success' })
    h.message({ type: 'user', message: { content: 'Task' } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    h.message({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'Usage limit reached' }] } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    expect(h.handles).toHaveLength(0)
    expect(h.badge()).toBe('2')

    h.focus(false)
    h.coordinator.focusChanged()
    h.coordinator.retryBlockedChanged()
    h.coordinator.preferencesChanged()
    expect(h.handles).toHaveLength(0)
    h.permission('new-background-request')
    expect(h.handles).toHaveLength(1)
    expect(h.handles[0]!.options.silent).toBe(false)
  })
  test('returning to the app closes all banners and fences their actions without a blur replay', () => {
    const h = harness()
    h.permission()
    h.event({ type: 'permission.requested', request: h.request('other') }, false, 'b')
    expect(h.handles).toHaveLength(2)
    h.focus(true)
    h.coordinator.focusChanged()
    for (const handle of h.handles) {
      expect(handle.closed).toBe(true)
      handle.emit('action', 0)
      handle.emit('click')
    }
    expect(h.sent).toHaveLength(0)
    expect(h.opened).toHaveLength(0)
    expect(h.badge()).toBe('2')
    h.focus(false)
    h.coordinator.focusChanged()
    expect(h.handles).toHaveLength(2)
    h.event({ type: 'permission.resolved', request: h.request() })
    h.event({ type: 'permission.resolved', request: h.request('other') }, false, 'b')
    expect(h.badge()).toBe('')
    h.message({ type: 'result', subtype: 'success' })
    expect(h.handles).toHaveLength(3)
    expect(h.handles[2]!.options.silent).toBe(true)
  })
  test('ready is authoritative without banners and replay cannot overwrite live status', () => {
    const h = harness(); h.frame({ kind: 'ready', payload: { pendingPermissionRequests: [h.request()], activeTurn: false, abort: { status: 'idle' } } })
    expect(h.badge()).toBe('1'); expect(h.handles).toHaveLength(0)
    h.event({ type: 'permission.resolved', request: h.request() }, true)
    h.message({ type: 'result', subtype: 'success' }, true); expect(h.badge()).toBe('1')
    h.frame({ kind: 'ready', payload: { pendingPermissionRequests: [], activeTurn: false, abort: { status: 'idle' } } }); expect(h.badge()).toBe('')
  })
  test('resolution closes only its banner; stale replacements and generations never send', () => {
    const h = harness(); h.permission(); const old = h.handles[0]!
    h.permission('s'); old.emit('action', 0); expect(h.sent).toHaveLength(0)
    h.event({ type: 'permission.resolved', request: h.request('s') }); expect(h.badge()).toBe('1')
    h.handles[1]!.emit('reply', 'deny'); expect(h.sent).toHaveLength(0)
    h.permission(); const last = h.handles.at(-1)!
    h.frame({ kind: 'lifecycle', status: 'exited' }); h.permission(); last.emit('action', 0); expect(h.sent).toHaveLength(0)
    h.coordinator.dispose(); h.handles.at(-1)!.emit('action', 0); expect(h.sent).toHaveLength(0); expect(h.badge()).toBe('')
  })
  test('permission option indices and single-use actions follow card semantics', () => {
    const h = harness()
    const request = { ...h.request(), request: { ...h.request().request, permission_suggestions: [{ type: 'setMode' as const, mode: 'acceptEdits' as const, destination: 'session' as const }] } }
    h.event({ type: 'permission.requested', request })
    expect(h.handles[0]!.options.actions).toEqual(buildPermissionOptions(request.request).map(o => ({ type: 'button', text: o.pre + (o.code ?? '') + (o.post ?? '') })))
    const n = h.handles[0]!; n.emit('action', -1); n.emit('action', 1.1); expect(h.sent).toHaveLength(0)
    n.emit('action', 1); n.emit('action', 1)
    expect(h.sent).toHaveLength(1); expect(h.sent[0][1].response.applySuggestions).toEqual([0])
    h.permission('plan', 'ExitPlanMode', { plan: 'Do it' }); h.handles.at(-1)!.emit('action', 1)
    expect(h.sent.at(-1)[1]).toEqual({ type: 'notification.planApprove', requestId: 'plan', optionIndex: 1 })
  })
  test.each(['one_action', 'script_review'] as const)('chat-only approval opens the chat to review the complete %s', approval_scope => {
    const h = harness()
    const pending = h.request()
    h.event({ type: 'permission.requested', request: { ...pending, request: {
      ...pending.request, human_only: true, approval_scope, approval_presentation: 'chat',
    } } })
    const notification = h.handles[0]!
    expect(notification.options.actions).toEqual([])
    expect(notification.options.body).toContain(approval_scope === 'script_review' ? 'review the Script' : 'review the action')
    notification.emit('action', 0)
    expect(h.sent).toHaveLength(0)
    notification.emit('click')
    expect(h.opened).toEqual([['a']])
  })
  test('scope does not choose where to answer an approval', () => {
    const h = harness()
    const pending = h.request()
    h.event({ type: 'permission.requested', request: { ...pending, request: {
      ...pending.request, human_only: true, approval_scope: 'one_action', title: 'Choose whether to run',
    } } })
    expect(h.handles[0]!.options.actions).toEqual([{ type: 'button', text: 'Allow once' }, { type: 'button', text: 'Decline' }])
    h.handles[0]!.emit('action', 0)
    expect(h.sent[0][1].response).toMatchObject({ behavior: 'allow', updatedInput: {} })
  })
  test('question options and custom reply are atomic; multi-question and multiselect open only', () => {
    const h = harness(); const question = { question: 'Which?', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }
    h.permission('q', 'AskUserQuestion', { questions: [question] }); expect(h.handles.at(-1)!.options.hasReply).toBe(true)
    h.handles.at(-1)!.emit('action', 1); expect(h.sent.at(-1)[1].answers).toEqual([{ optionIndices: [1] }])
    h.permission('q2', 'AskUserQuestion', { questions: [question] }); h.handles.at(-1)!.emit('reply', 'Other'); expect(h.sent.at(-1)[1].answers).toEqual([{ optionIndices: [], other: 'Other' }])
    for (const questions of [[question, question], [{ ...question, multiSelect: true }]]) {
      h.permission('multi', 'AskUserQuestion', { questions }); expect(h.handles.at(-1)!.options.actions).toEqual([]); expect(h.handles.at(-1)!.options.hasReply).toBe(false)
      h.handles.at(-1)!.emit('click'); expect(h.opened.at(-1)[0]).toBe('a')
    }
  })
  test('finished uses duration/final text, silent reply; waiting preferences suppress it', () => {
    const h = harness(); h.message({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }] } }); h.message({ type: 'result', subtype: 'success', duration_ms: 2300 })
    expect(h.handles[0]!.options.body).toBe('2s · Done'); expect(h.handles[0]!.options.silent).toBe(true); expect(h.badge()).toBe('')
    h.handles[0]!.emit('reply', 'Continue'); expect(h.sent[0][1].prompt).toBe('Continue')
    h.prefs.notify = 'waiting'; h.message({ type: 'result', subtype: 'success' }); expect(h.handles).toHaveLength(1)
    h.permission(); expect(h.handles.at(-1)!.options.silent).toBe(false)
  })
  test('images have no Retry and usage action alone opens Accounts', () => {
    const h = harness()
    h.message({ type: 'user', message: { content: [{ type: 'text', text: 'Look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    expect(h.handles.at(-1)!.options.actions).toEqual([])
    h.message({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'Usage limit reached' }] } }); h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    h.handles.at(-1)!.emit('click'); expect(h.opened.at(-1)).toEqual(['a'])
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    h.handles.at(-1)!.emit('action', 0); expect(h.opened.at(-1)).toEqual(['a', true]); expect(h.sent).toHaveLength(0)
  })
  test('interrupted, aborted and lifecycle never finish; active turn fences Retry', () => {
    const h = harness(); h.message({ type: 'user', message: { content: 'hello' } }); h.message({ type: 'result', subtype: 'error_during_execution', is_error: true }); const retry = h.handles[0]!
    h.event({ type: 'turn.status', activeTurn: true }); retry.emit('action', 0); expect(h.sent).toHaveLength(0); expect(h.badge()).toBe('')
    h.event({ type: 'abort.status', abort: { status: 'requested' } }); h.message({ type: 'result', subtype: 'success' }); expect(h.handles).toHaveLength(1)
    h.event({ type: 'turn.status', activeTurn: true }); h.message({ type: 'result', subtype: 'interrupted' }); expect(h.handles).toHaveLength(1)
  })
  test('native failures preserve waiting and fence callbacks; host removal clears state', () => {
    const h = harness(); h.permission()
    const failed = h.handles[0]!; failed.emit('failed', 'unavailable')
    expect(failed.closed).toBe(true); expect(h.badge()).toBe('1')
    failed.emit('action', 0); expect(h.sent).toHaveLength(0)
    h.coordinator.receiveHostEvent({ type: 'session-removed', appSessionId: 'a' })
    expect(h.badge()).toBe('')
  })
  test('unsafe retry opens the session without inventing a prompt', () => {
    const h = harness()
    h.message({ type: 'user', message: { content: [null] } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    expect(h.handles[0]!.options.actions).toEqual([])
    h.handles[0]!.emit('click')
    expect(h.sent).toHaveLength(0); expect(h.opened[0][0]).toBe('a')
  })
  test('six event designs have exact titles, subtitles and controls', () => {
    const h = harness()
    const controls = () => {
      const o = h.handles.at(-1)!.options
      expect(o.subtitle).toBe('cat-code · Fix tests')
      return { title: o.title, actions: o.actions ?? [], reply: o.hasReply ?? false, placeholder: o.replyPlaceholder }
    }
    const request = h.request()
    h.event({ type: 'permission.requested', request })
    expect(controls()).toEqual({ title: 'Needs approval', actions: buildPermissionOptions(request.request).map(o => ({ type: 'button', text: o.pre + (o.code ?? '') + (o.post ?? '') })), reply: false, placeholder: undefined })
    h.permission('q', 'AskUserQuestion', { questions: [{ question: 'Pick?', header: 'Pick', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], multiSelect: false }] })
    expect(controls()).toEqual({ title: 'Question', actions: [{ type: 'button', text: 'A' }, { type: 'button', text: 'B' }], reply: true, placeholder: 'Other answer' })
    h.permission('p', 'ExitPlanMode', { plan: 'Do it' })
    expect(controls()).toEqual({ title: 'Plan ready', actions: [{ type: 'button', text: 'Approve & auto-accept edits' }, { type: 'button', text: 'Approve & ask per edit' }], reply: false, placeholder: undefined })
    h.message({ type: 'result', subtype: 'success' })
    expect(controls()).toEqual({ title: 'Finished', actions: [], reply: true, placeholder: 'Reply' })
    h.message({ type: 'user', message: { content: 'Fix it' } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Connection reset'] })
    expect(controls()).toEqual({ title: 'This turn could not finish', actions: [{ type: 'button', text: 'Retry' }], reply: false, placeholder: undefined })
    h.message({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: 'Usage limit reached' }] } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Usage limit reached'] })
    expect(controls()).toEqual({ title: 'Usage limit reached', actions: [{ type: 'button', text: 'Open Accounts' }], reply: false, placeholder: undefined })
    const managed = harness({ binding: { kind: 'managed', storageId: 'x', storageRootId: 'y' } })
    managed.permission(); expect(managed.handles[0]!.options.subtitle).toBe('Chats · Fix tests')
  })
  test('ready preserves authoritative live permission banner, host spawning resets generation', () => {
    const h = harness(); h.permission()
    const original = h.handles[0]!
    h.frame({ kind: 'ready', payload: { pendingPermissionRequests: [h.request()], activeTurn: false, abort: { status: 'idle' } } })
    expect(original.closed).toBe(false); original.emit('action', 0); expect(h.sent).toHaveLength(1)
    h.message({ type: 'user', message: { content: 'old' } }); h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    h.coordinator.receiveHostEvent({ type: 'session-status', session: sessionDescriptorFixture({ appSessionId: 'a', cwd: '/tmp', status: 'spawning' }) })
    expect(h.badge()).toBe('')
    h.message({ type: 'result', subtype: 'success' }); expect(h.handles.at(-1)!.options.body).toBe('')
  })
  test('injected and fresh turns clear prompt, slash prompts do not retry, child/replay never replace prompt', () => {
    for (const injected of [{ origin: { kind: 'peer', name: 'Bear' } }, { isSynthetic: true }]) {
      const h = harness(); h.message({ type: 'user', message: { content: 'old' } })
      h.message({ type: 'user', ...injected, message: { content: 'injected' } })
      h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
      expect(h.handles.at(-1)!.options.actions).toEqual([]); h.handles.at(-1)!.emit('click'); expect(h.sent).toHaveLength(0); expect(h.opened).toHaveLength(1)
    }
    const h = harness(); h.event({ type: 'turn.status', activeTurn: true })
    h.message({ type: 'user', origin: { kind: 'human' }, message: { content: '/help' } })
    h.message({ type: 'user', parent_tool_use_id: 'child', message: { content: 'child' } })
    h.message({ type: 'user', message: { content: 'replay' } }, true)
    h.message({ type: 'result', parent_tool_use_id: 'child', subtype: 'success' }); expect(h.handles).toHaveLength(0)
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    h.event({ type: 'turn.status', activeTurn: false })
    h.handles.at(-1)!.emit('action', 0); expect(h.sent).toHaveLength(0)
    h.event({ type: 'turn.status', activeTurn: true }); h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
    h.event({ type: 'turn.status', activeTurn: false })
    h.handles.at(-1)!.emit('action', 0); expect(h.sent).toHaveLength(0)
  })
  test('malformed SDK blocks do not throw and retained display text is bounded', () => {
    const h = harness()
    for (const message of [null, {}, { type: 'user', message: { content: [null, 1, {}] } }, { type: 'assistant', message: { content: [null, { type: 'text', text: 1 }] } }]) h.message(message)
    h.message({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(10000) }] } })
    h.message({ type: 'result', subtype: 'success' }); expect(h.handles.at(-1)!.options.body).toHaveLength(1000)
    h.message({ type: 'assistant', error: 'bad', message: { content: [{ type: 'text', text: 'z'.repeat(10000) }] } })
    h.message({ type: 'result', subtype: 'error_during_execution', is_error: true }); expect(h.handles.at(-1)!.options.body.length).toBeLessThanOrEqual(1000)
  })
  test('native and card retries share source-projected result ID and a once claim', () => {
    for (const nativeFirst of [true, false]) {
      const h = harness()
      const ready = { kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', engineSessionId: 'engine-a', payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true, activeTurn: false, abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [] } } as ServerFrame
      const user = { type: 'user', uuid: 'operator-input', message: { role: 'user', content: 'Fix this' }, parent_tool_use_id: null }
      const result = { type: 'result', uuid: 'actual-result', subtype: 'error_during_execution', is_error: true, errors: [] }
      const frames = [ready, ...[user, result].map(message => ({ kind: 'event', protocolVersion: PROTOCOL_VERSION, sessionId: 'a', event: { type: 'message', message } }))] as ServerFrame[]
      const candidate = retryableTurn(selectNestedTranscriptRows(projectServerFrames(createTranscriptState(), frames), 'a'))!
      expect(candidate).not.toBeNull(); expect(candidate.resultId).not.toBe(result.uuid)
      for (const frame of frames) h.frame(frame)
      expect(h.coordinator.retry('a', result.uuid)).toBe(false)
      const banner = h.handles.at(-1)!
      if (nativeFirst) {
        banner.emit('action', 0)
        expect(h.coordinator.retry('a', candidate.resultId)).toBe(false)
      } else {
        expect(h.coordinator.retry('a', candidate.resultId)).toBe(true)
        banner.emit('action', 0)
      }
      expect(h.sent).toHaveLength(1); expect(h.sent[0][1].prompt).toBe(candidate.text)
      expect(h.coordinator.retry('a', candidate.resultId)).toBe(false)
    }
  })
  test('same candidate exclusions as card: slash, image, mixed, injected and multipart text', () => {
    for (const input of [
      { content: '/help' },
      { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] },
      { content: [{ type: 'text', text: 'See' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] },
      { content: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }] },
      { content: 'Peer task', origin: { kind: 'peer', name: 'Bear' } },
    ]) {
      const h = harness()
      h.message({ type: 'user', origin: input.origin, message: { content: input.content } })
      h.message({ type: 'result', subtype: 'error_during_execution', is_error: true })
      expect(h.handles.at(-1)!.options.actions).toEqual([])
      h.handles.at(-1)!.emit('action', 0); expect(h.sent).toHaveLength(0)
      h.handles.at(-1)!.emit('click'); expect(h.opened).toEqual([['a']])
    }
  })
  test('initial replay seeds card retry but never banners; older replay cannot replace live candidate', () => {
    const h = harness()
    h.frame({ kind: 'ready', payload: { activeTurn: false, inputEnabled: true, abort: { status: 'idle' }, pendingPermissionRequests: [] } })
    h.message({ type: 'user', uuid: 'replay-user', message: { content: 'Restored input' } }, true)
    h.message({ type: 'result', uuid: 'replay-result', subtype: 'error_during_execution', is_error: true }, true)
    expect(h.handles).toHaveLength(0); expect(h.badge()).toBe('')
    expect(h.coordinator.retry('a', 'a:replay-result:result')).toBe(true)
    expect(h.sent[0][1].prompt).toBe('Restored input')
    h.event({ type: 'turn.status', activeTurn: true })
    expect(h.coordinator.retry('a', 'a:replay-result:result')).toBe(false)
    h.message({ type: 'user', uuid: 'live-user', message: { content: 'Current input' } })
    h.message({ type: 'result', uuid: 'live-result', subtype: 'error_auth_required', is_error: true })
    h.event({ type: 'turn.status', activeTurn: false })
    expect(h.handles.at(-1)!.options.actions).toEqual([{ type: 'button', text: 'Retry' }])
    h.message({ type: 'user', uuid: 'older-user', message: { content: 'Old input' } }, true)
    h.message({ type: 'result', uuid: 'older-result', subtype: 'error_during_execution', is_error: true }, true)
    expect(h.coordinator.retry('a', 'a:older-result:result')).toBe(false)
    expect(h.coordinator.retry('a', 'a:live-result:result')).toBe(true)
    expect(h.sent.at(-1)[1].prompt).toBe('Current input')
  })
  test('history replacement retires old banners and retries before seeding the new replay', () => {
    const h = harness()
    h.message({ type: 'user', uuid: 'old-user', message: { content: 'Discarded input' } })
    h.message({ type: 'result', uuid: 'old-result', subtype: 'error_during_execution', is_error: true })
    const old = h.handles.at(-1)!
    h.frame({ kind: 'transcript.reset' })
    expect(old.closed).toBe(true)
    expect(h.badge()).toBe('')
    old.emit('action', 0)
    expect(h.coordinator.retry('a', 'a:old-result:result')).toBe(false)
    expect(h.sent).toHaveLength(0)
    h.message({ type: 'user', uuid: 'retained-user', message: { content: 'Retained input' } }, true)
    h.message({ type: 'result', uuid: 'retained-result', subtype: 'error_during_execution', is_error: true }, true)
    expect(h.handles).toHaveLength(1)
    expect(h.coordinator.retry('a', 'a:retained-result:result')).toBe(true)
    expect(h.sent[0][1].prompt).toBe('Retained input')
  })
  test('max limits use shared seam titles and no retry controls', () => {
    const h = harness()
    h.message({ type: 'user', message: { content: 'Task' } })
    for (const [subtype, title] of [['error_max_turns', 'Stopped · max turns reached'], ['error_max_budget_usd', 'Stopped · budget limit reached'], ['error_max_structured_output_retries', 'Stopped · max output retries']]) {
      h.message({ type: 'result', subtype, is_error: true, duration_ms: 1250, total_cost_usd: 0.25 })
      expect(h.handles.at(-1)!.options.title).toBe(title)
      expect(h.handles.at(-1)!.options.body).toBe('1.3s · $0.2500')
      expect(h.handles.at(-1)!.options.actions).toEqual([])
    }
  })
  test('retry rechecks live input gates and releases only definite unsent claims', () => {
    for (const sendSuccess of [true, false]) {
      const h = harness({ status: 'ready' }, sendSuccess)
      h.message({ type: 'user', message: { content: 'Operator task' } })
      h.message({ type: 'result', uuid: 'failed-turn', subtype: 'error_during_execution', is_error: true })
      const id = 'a:failed-turn:result'
      const ready = (activeTurn: boolean, inputEnabled: boolean) => h.frame({ kind: 'ready', payload: { activeTurn, inputEnabled, pendingPermissionRequests: [], abort: { status: 'idle' } } })
      ready(true, false); expect(h.coordinator.retry('a', id)).toBe(false)
      ready(false, false); expect(h.coordinator.retry('a', id)).toBe(false)
      ready(false, true); expect(h.coordinator.retry('a', id)).toBe(sendSuccess)
      expect(h.coordinator.retry('a', id)).toBe(false)
      expect(h.sent).toHaveLength(sendSuccess ? 1 : 2)
    }
  })
  test('ambiguous and throwing sends keep the retry receipt claimed', () => {
    for (const send of [() => ({ status: 'unknown' } as const), () => { throw new Error('write outcome unknown') }]) {
      const h = harness({ status: 'ready' }, true, send)
      h.message({ type: 'user', message: { content: 'Operator task' } })
      h.message({ type: 'result', uuid: 'failed-turn', subtype: 'error_during_execution', is_error: true })
      expect(h.coordinator.retryOutcome('a', 'a:failed-turn:result')).toEqual({ status: 'unknown' })
      expect(h.coordinator.retryOutcome('a', 'a:failed-turn:result')).toEqual({ status: 'refused', reason: 'stale' })
      expect(h.sent).toHaveLength(1)
    }
  })
  test('confirmed refusal preserves the same candidate for a successful explicit retry', () => {
    let writable = false
    const h = harness({ status: 'ready' }, true, () => writable ? { status: 'admitted' } : { status: 'refused', reason: 'not_sent' })
    h.message({ type: 'user', message: { content: 'Operator task' } })
    h.message({ type: 'result', uuid: 'failed-turn', subtype: 'error_during_execution', is_error: true })
    expect(h.coordinator.retryOutcome('a', 'a:failed-turn:result')).toEqual({ status: 'refused', reason: 'not_sent' })
    writable = true
    expect(h.coordinator.retryOutcome('a', 'a:failed-turn:result')).toEqual({ status: 'admitted' })
    expect(h.coordinator.retryOutcome('a', 'a:failed-turn:result')).toEqual({ status: 'refused', reason: 'stale' })
    expect(h.sent).toHaveLength(2)
  })
})
