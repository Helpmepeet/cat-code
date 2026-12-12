import { expect, spyOn, test } from 'bun:test'
import { getEventListeners } from 'node:events'
import type { ToolUseContext } from '../../../Tool.js'
import type { ToolUseConfirm } from '../../../components/permissions/PermissionRequest.js'
import type { BridgePermissionCallbacks, BridgePermissionResponse } from '../../../bridge/bridgePermissionCallbacks.js'
import type { PermissionDecision } from '../../../utils/permissions/PermissionResult.js'
import { getHumanPermissionRefusal, isPermissionRequestCancelled } from '../../../utils/permissions/permissionDecisionContext.js'
import { createPermissionContext } from '../PermissionContext.js'
import { handleInteractivePermission } from './interactiveHandler.js'
import { FileReadTool } from '../../../tools/FileReadTool/FileReadTool.js'
import { createAssistantMessage } from '../../../utils/messages.js'

function fixture() {
  const queue = new Map<string, ToolUseConfirm>()
  function open(id: string, bridgeCallbacks?: BridgePermissionCallbacks, controller = new AbortController()) {
    const waits: boolean[] = []
    const decisions: PermissionDecision[] = []
    const context = { abortController: controller, onHumanPermissionWait: (waiting: boolean) => { waits.push(waiting) } } as unknown as ToolUseContext
    const assistant = createAssistantMessage({
      content: 'synthetic', isVirtual: true, codeMode: { cellId: 'synthetic', generation: 'synthetic' },
    })
    const ctx = createPermissionContext(FileReadTool, {}, context, assistant, id, () => {}, {
      push: item => queue.set(item.toolUseID, item), remove: key => { queue.delete(key) }, update() {},
    })
    handleInteractivePermission({
      ctx: { ...ctx, logDecision() {}, logCancelled() {} }, description: 'Synthetic Read', result: { behavior: 'ask', message: 'Request' },
      awaitAutomatedChecksBeforeDialog: true, bridgeCallbacks,
    }, decision => decisions.push(decision))
    return { controller, waits, decisions }
  }
  return { queue, open }
}

test('cancelling a pending Script child resumes its wait and removes only its terminal prompt', async () => {
  const { queue, open } = fixture()
  const first = open('first')
  const second = open('second')
  const stale = queue.get('first')!
  first.controller.abort(new Error('Script failed'))
  expect([...queue.keys()]).toEqual(['second'])
  expect(first.waits).toEqual([true, false])
  expect(first.decisions).toHaveLength(1)
  expect(isPermissionRequestCancelled(first.decisions[0]!)).toBe(true)
  expect(getHumanPermissionRefusal(first.decisions[0]!)).toBeUndefined()
  expect(getEventListeners(first.controller.signal, 'abort')).toHaveLength(0)
  await stale.onAllow({}, [])
  expect(first.decisions).toHaveLength(1)
  expect(second.waits).toEqual([true])
  queue.get('second')!.onAbort()
  expect(second.controller.signal.aborted).toBe(true)
  expect(getHumanPermissionRefusal(second.decisions[0]!)).toEqual({ disposition: 'stop', feedback: undefined })
  expect(second.waits).toEqual([true, false])
})

test('a pending SDK Script approval sends its cancellation and releases the wait without a reply', async () => {
  const { StructuredIO } = await import('../../../cli/structuredIO.js')
  const { getDefaultAppState } = await import('../../../state/AppStateStore.js')
  const hooks = await import('../../../utils/hooks.js')
  const noHooks = spyOn(hooks, 'executePermissionRequestHooks').mockImplementation(async function* () {})
  try {
    const io = new StructuredIO((async function* () {})())
    io.enableHumanOnlyPermissionPrompts()
    const entered = Promise.withResolvers<string>()
    io.setOnControlRequestSent(request => entered.resolve(request.request_id))
    const controller = new AbortController()
    const waits: boolean[] = []
    const context = {
      abortController: controller, getAppState: getDefaultAppState,
      onHumanPermissionWait: (waiting: boolean) => { waits.push(waiting) },
    } as unknown as ToolUseContext
    const assistant = createAssistantMessage({ content: 'synthetic', isVirtual: true, codeMode: { cellId: 'sdk', generation: 'g' } })
    const decision = io.createCanUseTool()(FileReadTool, {}, context, assistant, 'sdk-child', {
      behavior: 'ask', humanOnly: true, message: 'Synthetic Read approval',
    })
    const id = await entered.promise
    expect(io.getPendingPermissionRequests()).toHaveLength(1)
    controller.abort()
    expect(isPermissionRequestCancelled(await decision)).toBe(true)
    expect(io.getPendingPermissionRequests()).toHaveLength(0)
    expect(waits).toEqual([true, false])
    const frames = io.outbound[Symbol.asyncIterator]()
    expect((await frames.next()).value).toMatchObject({ type: 'control_request', request_id: id })
    expect((await frames.next()).value).toMatchObject({ type: 'control_cancel_request', request_id: id })
  } finally { noHooks.mockRestore() }
})

test('a cancelled Script dismisses its bridged prompt and ignores a late remote answer', () => {
  const { queue, open } = fixture()
  const sent: string[] = [], cancelled: string[] = []
  let reply!: (response: BridgePermissionResponse) => void
  let subscriptions = 0
  const bridge: BridgePermissionCallbacks = {
    sendRequest: id => { sent.push(id) }, cancelRequest: id => { cancelled.push(id) }, sendResponse() {},
    onResponse(_id, handler) { reply = handler; subscriptions++; return () => { subscriptions-- } },
  }
  const pending = open('bridged', bridge)
  expect(subscriptions).toBe(1)
  pending.controller.abort()
  expect(cancelled).toEqual(sent)
  expect(subscriptions).toBe(0)
  expect(queue.size).toBe(0)
  reply({ behavior: 'allow' })
  expect(pending.decisions).toHaveLength(1)
  expect(isPermissionRequestCancelled(pending.decisions[0]!)).toBe(true)
  const next = open('answered', bridge)
  reply({ behavior: 'allow' })
  next.controller.abort()
  expect(next.decisions[0]?.behavior).toBe('allow')
  expect(subscriptions).toBe(0)
  expect(cancelled).toHaveLength(1)
  const alreadyAborted = open('too-late', bridge, pending.controller)
  expect(alreadyAborted.waits).toEqual([])
  expect(isPermissionRequestCancelled(alreadyAborted.decisions[0]!)).toBe(true)
  expect(sent).toHaveLength(2)
})
