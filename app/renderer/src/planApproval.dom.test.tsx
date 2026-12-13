import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { PROTOCOL_VERSION, type CatCodeBridge, type ServerFrame } from '../../shared/protocol.js'
import { App } from './App.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { sessionDescriptor } from './sessionDescriptorFixture.js'
import { ToastContext } from './toastContext.js'

const sessionId = '00000000-0000-4000-8000-000000000001'
const envelope = { sessionId, protocolVersion: PROTOCOL_VERSION } as const

let dom: DomTestHarness
beforeAll(async () => { dom = await createDomTestHarness() })
afterEach(async () => {
  await dom.unmountAll()
  Reflect.deleteProperty(window, 'catcode')
  window.localStorage.clear()
})
afterAll(async () => { await dom.teardown() })

function requestPlan(requestId: string, plan: string) {
  return {
    requestId,
    request: { subtype: 'can_use_tool' as const, tool_name: 'ExitPlanMode', input: { plan }, tool_use_id: `tool-${requestId}` },
  }
}

test('approving in chat sends one plan selection and waits for the engine outcome', async () => {
  let receive!: (frames: ServerFrame[]) => void
  const approvals: unknown[][] = []
  const legacyCalls: string[] = []
  const toasts: string[] = []
  window.catcode = {
    subscribe: listener => { receive = listener; return () => {} },
    subscribeHost: () => () => {},
    rendererReady: () => {},
    recordRenderCommit: () => {},
    listSessions: async () => [sessionDescriptor(sessionId)],
    readProjectRoutes: async () => [],
    readSessionsCatalog: async () => null,
    getSessionFolderState: async () => ({ ok: true, value: 'available' }),
    listWorkspaceBranches: async () => ({ ok: true, value: { current: null, branches: [], dirty: false } }),
    approvePlan: (...args: unknown[]) => { approvals.push(args) },
    setPermissionMode: () => { legacyCalls.push('switch mode') },
    respondPermission: () => { legacyCalls.push('respond to permission') },
  } satisfies Partial<CatCodeBridge> as unknown as CatCodeBridge
  const tree = await dom.mount(<ToastContext.Provider value={message => toasts.push(message)}><App /></ToastContext.Provider>)

  async function clickButton(label: string) {
    const button = [...tree.container.querySelectorAll('button')].find(control => control.textContent?.includes(label))
    expect(button).toBeDefined()
    await act(async () => { button!.click() })
  }

  const first = requestPlan('first', 'Original plan')
  await act(async () => receive([{
    ...envelope, kind: 'ready', engineSessionId: 'engine-plan',
    payload: { type: 'app.ready', protocolVersion: 1, activeTurn: true, inputEnabled: true,
      abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [first] },
  }]))
  await clickButton('View plan')
  await clickButton('Approve plan')
  await clickButton('Approve & auto-accept edits')
  expect(legacyCalls).toEqual([])
  expect(approvals).toEqual([[sessionId, 'first', 0]])
  expect(tree.container.querySelector('[aria-label="Plan"] [role="status"]')?.textContent).toBe('Submitting…')
  expect(toasts.some(toast => toast.startsWith('Plan approved'))).toBe(false)

  const replacement = requestPlan('second', 'Replacement plan')
  await act(async () => receive([{
    ...envelope, kind: 'error', code: 'permission_not_found', requestId: 'first',
    message: 'Permission request is no longer pending', retryable: false,
  }, {
    ...envelope, kind: 'event', event: { type: 'permission.requested', request: replacement },
  }]))
  expect(tree.container.querySelector('[aria-label="Plan"]')?.textContent).toContain('Replacement plan')
  expect(toasts.some(toast => toast.startsWith('Plan approved'))).toBe(false)
  await clickButton('Approve plan')
  await clickButton('Approve & ask per edit')
  expect(approvals).toEqual([[sessionId, 'first', 0], [sessionId, 'second', 1]])
  await act(async () => receive([{
    ...envelope, kind: 'event', event: { type: 'permission.resolved', request: replacement,
      response: { behavior: 'allow', updatedInput: { plan: 'Replacement plan' } } },
  }]))
  expect(tree.container.querySelector('[aria-label="Plan"]')).toBeNull()
})
