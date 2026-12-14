import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PROTOCOL_VERSION } from '../../shared/protocol.js'
import { PermissionQueue } from './PermissionQueue.js'
import {
  createPermissionState,
  reducePermissionState,
  selectPermissionQueue,
  type PermissionRequest,
} from './permissionState.js'

const request: PermissionRequest = {
  requestId: 'approval',
  request: {
    subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'held-child', input: { command: 'date' },
    human_only: true, approval_scope: 'script_review', approval_presentation: 'chat',
    script_source: { cellId: 'script-cell', generation: 'current', line: 4 },
  },
}

function renderRestoredRequest(pending: PermissionRequest) {
  const state = reducePermissionState(createPermissionState(), {
    type: 'frame',
    frame: {
      kind: 'ready', protocolVersion: PROTOCOL_VERSION, sessionId: 'session', engineSessionId: 'engine',
      payload: {
        type: 'app.ready', protocolVersion: 1, inputEnabled: false, activeTurn: true,
        abort: { status: 'idle' }, goalSnapshot: null, pendingPermissionRequests: [pending],
      },
    },
  })
  return renderToStaticMarkup(<PermissionQueue items={selectPermissionQueue(state, 'session')}
    onAllow={() => {}} onDeny={() => {}} onRestore={() => {}} />)
}

test('a restored command approval shows its Script review scope without a reason or transcript', () => {
  expect(renderRestoredRequest(request)).toContain('<span>Run script</span>')

  const oldWording = 'Yes covers the rest of this Script without another model review. Tool permissions and required confirmations still apply.'
  const oneAction = renderRestoredRequest({ ...request, request: {
    ...request.request, approval_scope: 'one_action', decision_reason: oldWording,
  } })
  expect(oneAction).toContain(oldWording)
  expect(oneAction).toContain('<span>Run once</span>')
  expect(oneAction).not.toContain('Run script')
})

test('Edit and ordinary permission cards identify Script review scope', () => {
  for (const tool_name of ['Edit', 'Write']) {
    const html = renderRestoredRequest({ ...request, request: {
      ...request.request, tool_name, input: { file_path: '/repo/file.txt', old_string: 'old', new_string: 'new', content: 'new' },
      decision_reason: 'Check the changes in this workspace.',
    } })
    expect(html).toContain('Approve Script review')
    expect(html).toContain('from script · line 4')
  }
})
