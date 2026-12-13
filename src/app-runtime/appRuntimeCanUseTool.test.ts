import { feature } from 'bun:bundle'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type { Tool, ToolUseContext } from '../Tool.js'
import type { AssistantMessage } from '../types/message.js'
import type { PermissionDecision } from '../utils/permissions/PermissionResult.js'
import {
  getHumanPermissionRefusal,
  isPermissionRequestCancelled,
  markPermissionRequestCancelled,
  permissionRefusalOutcome,
} from '../utils/permissions/permissionDecisionContext.js'
import { createAppRuntimeCanUseTool } from './appRuntimeCanUseTool.js'
import {
  authorizeFinalToolInput,
  clearUserApprovalReceipts,
  ToolInputPreparation,
} from '../services/tools/toolInputSecurity.js'

describe('createAppRuntimeCanUseTool', () => {
  test('forwards an in-memory occurrence context without changing the base decision', async () => {
    const decision: PermissionDecision = {
      behavior: 'allow',
      updatedInput: { command: 'pwd' },
    }
    const calls: unknown[][] = []
    const baseCanUseTool: CanUseToolFn = async (...args) => {
      calls.push(args)
      return decision
    }
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool,
      getPermissionRequestHandler: () => undefined,
    })

    await expect(
      canUseTool(
        { name: 'Bash' } as Tool,
        { command: 'pwd' },
        {
          getAppState: () => ({
            toolPermissionContext: { mode: 'auto' },
          }),
        } as ToolUseContext,
        {} as AssistantMessage,
        'toolu_observed',
      ),
    ).resolves.toBe(decision)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.[5]).toBeUndefined()
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      expect(calls[0]?.[6]).toMatchObject({
        observer: expect.any(Object),
      })
    } else {
      expect(calls[0]?.[6]).toBeNull()
    }
  })

  test('turns ask decisions into app permission requests', async () => {
    const baseCanUseTool: CanUseToolFn = async () => ({
      behavior: 'ask',
      message: 'Need approval',
      updatedInput: { command: 'pwd' },
      suggestions: [],
      blockedPath: '/tmp',
    })
    const requests: unknown[] = []
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool,
      createRequestId: () => 'request-1',
      getPermissionRequestHandler: () => async request => {
        requests.push(request)
        return { behavior: 'allow', updatedInput: request.request.input }
      },
    })

    const decision = await canUseTool(
      { name: 'Bash' } as Tool,
      { command: 'pwd' },
      { agentId: 'agent-1' } as ToolUseContext,
      {} as AssistantMessage,
      'toolu_1',
    )

    expect(requests).toEqual([
      {
        requestId: 'request-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          approval_scope: 'tool_use',
          input: { command: 'pwd' },
          permission_suggestions: [],
          blocked_path: '/tmp',
          decision_reason: 'Need approval',
          tool_use_id: 'toolu_1',
          agent_id: 'agent-1',
        },
      },
    ])
    expect(decision.behavior).toBe('allow')
    expect(decision.updatedInput).toEqual({ command: 'pwd' })
  })

  test('returns ask decisions unchanged when no app handler is active', async () => {
    const askDecision: PermissionDecision = {
      behavior: 'ask',
      message: 'Need approval',
    }
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool: async () => askDecision,
      getPermissionRequestHandler: () => undefined,
    })

    await expect(
      canUseTool(
        { name: 'Read' } as Tool,
        { file_path: '/tmp/demo.txt' },
        {} as ToolUseContext,
        {} as AssistantMessage,
        'toolu_2',
      ),
    ).resolves.toBe(askDecision)
  })

  test('uses explicit chat presentation when no app handler is active', async () => {
    const mandatory: PermissionDecision = {
      behavior: 'ask', humanOnly: true, title: 'Check this action', message: 'Need approval',
    }
    for (const decision of [mandatory, { ...mandatory, title: undefined, approvalPresentation: 'chat' as const }]) {
      const canUseTool = createAppRuntimeCanUseTool({
        baseCanUseTool: async () => decision,
        getPermissionRequestHandler: () => undefined,
      })
      const result = await canUseTool(
        { name: 'Read' } as Tool, { file_path: '/tmp/demo.txt' },
        {} as ToolUseContext, {} as AssistantMessage, 'toolu_2',
      )
      if (decision === mandatory) expect(result).toBe(mandatory)
      else expect(result).toMatchObject({ behavior: 'deny', message: expect.stringContaining('interactive chat') })
    }
  })

  test.each([
    { humanOnly: true, message: 'Denied by user', disposition: 'stop' },
    { humanOnly: false, message: ' \t', disposition: 'stop' },
    { humanOnly: false, message: 'Denied by user', disposition: 'stop' },
    { humanOnly: false, message: 'Denied by user', interrupt: false, disposition: 'correction' },
    { humanOnly: true, message: 'Denied by user', interrupt: false, disposition: 'correction' },
    { humanOnly: false, message: ' \t', interrupt: false, disposition: 'stop' },
    { humanOnly: true, message: 'Use the test file instead', disposition: 'correction' },
    { humanOnly: false, message: 'Use the test file instead', disposition: 'correction' },
    { humanOnly: false, message: 'Explicit interrupt', interrupt: true, disposition: 'stop' },
  ])('marks a main Script child refusal: %j', async ({ humanOnly, message, interrupt, disposition }) => {
    const abortController = new AbortController()
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool: async () => ({ behavior: 'ask', message: 'Need approval', humanOnly }),
      getPermissionRequestHandler: () => async () => ({ behavior: 'deny', message, interrupt }),
    })
    const decision = await canUseTool(
      { name: 'Read' } as Tool,
      {},
      { abortController } as ToolUseContext,
      { isVirtual: true, codeMode: { cellId: 'cell-1', generation: 'generation-1' } } as AssistantMessage,
      'script-child-refusal',
    )
    expect(decision.behavior).toBe('deny')
    expect(getHumanPermissionRefusal(decision)).toEqual({
      disposition,
      feedback: disposition === 'correction' ? message : undefined,
    })
    expect(permissionRefusalOutcome(decision, 'script-child-refusal')).toBe('rejected-by-user')
    expect(abortController.signal.aborted).toBe(interrupt === true)
  })

  test.each([
    { scenario: 'whole Script', humanOnly: false, disposition: undefined, hasCodeMode: false },
    { scenario: 'nonvirtual message', humanOnly: true, disposition: 'skip', hasCodeMode: true },
    { scenario: 'subagent Script child', humanOnly: true, disposition: 'skip', hasCodeMode: true, isVirtual: true, agentId: 'worker-1' },
  ])('preserves ordinary refusal marks: $scenario', async ({ humanOnly, disposition, hasCodeMode, isVirtual, agentId }) => {
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool: async () => ({ behavior: 'ask', message: 'Need approval', humanOnly }),
      getPermissionRequestHandler: () => async () => ({ behavior: 'deny', message: 'Denied by user' }),
    })
    const decision = await canUseTool(
      { name: 'Script' } as Tool,
      {},
      { agentId } as ToolUseContext,
      { isVirtual, codeMode: hasCodeMode ? { cellId: 'cell-1', generation: 'generation-1' } : undefined } as AssistantMessage,
      'ordinary-refusal',
    )
    expect(getHumanPermissionRefusal(decision)).toEqual({ disposition, feedback: undefined })
  })

  test.each([false, true])('does not mark Script child policy denials or cancellations as human refusals (%s)', async cancelled => {
    const policyDeny: PermissionDecision = { behavior: 'deny', message: 'Policy blocked this action' }
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool: async () => cancelled ? { behavior: 'ask', message: 'Need approval' } : policyDeny,
      getPermissionRequestHandler: () => async () => markPermissionRequestCancelled({
        behavior: 'deny',
        message: 'Denied by user',
      }),
    })
    const decision = await canUseTool(
      { name: 'Read' } as Tool,
      {},
      {} as ToolUseContext,
      { isVirtual: true, codeMode: { cellId: 'cell-1', generation: 'generation-1' } } as AssistantMessage,
      'script-child-non-human-denial',
    )
    expect(isPermissionRequestCancelled(decision)).toBe(cancelled)
    if (!cancelled) expect(decision).toBe(policyDeny)
    expect(getHumanPermissionRefusal(decision)).toBeUndefined()
  })

  test.each([
    'approved',
    'cloned',
    'mutated',
    'other tool use',
    'other tool',
    'current deny',
    'policy allow',
  ])('final input honors receipt scope: %s', async scenario => {
    const tool = {
      name: 'ApprovalTest',
      inputSchema: z.strictObject({ command: z.string() }),
    } as unknown as Tool
    const original = { command: 'before' }
    const changed = { command: 'after' }
    const toolUseID = `app-receipt-${scenario}`
    let prompts = 0
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool: async () => scenario === 'policy allow'
        ? { behavior: 'allow', updatedInput: changed }
        : { behavior: 'ask', message: 'Approve the changed input' },
      getPermissionRequestHandler: () => async () => {
        prompts++
        return { behavior: 'allow', updatedInput: changed }
      },
    })
    const context = {} as ToolUseContext
    const assistantMessage = {} as AssistantMessage
    const decision = await canUseTool(
      tool, original, context, assistantMessage, toolUseID,
    )
    if (decision.behavior !== 'allow' || decision.updatedInput === undefined) {
      throw new Error('Expected an allow decision with executable input')
    }
    const preparation = new ToolInputPreparation()
    let reauthorizations = 0
    const authorize = (
      proposedInput: Record<string, unknown>,
      currentTool = tool,
      currentToolUseID = toolUseID,
    ) => authorizeFinalToolInput(
      currentTool,
      proposedInput,
      original,
      decision,
      currentToolUseID,
      context,
      assistantMessage,
      preparation,
      async () => scenario === 'current deny'
        ? {
            behavior: 'deny',
            message: 'Current policy denies this input',
            decisionReason: { type: 'other', reason: 'Current deny' },
          }
        : { behavior: 'ask', message: 'Approve the changed input' },
      async () => {
        reauthorizations++
        return {
          behavior: 'deny',
          message: 'No new approval',
          decisionReason: { type: 'other', reason: 'No new approval' },
        }
      },
    )
    try {
      let proposedInput = decision.updatedInput
      if (scenario === 'cloned') proposedInput = structuredClone(proposedInput)
      if (scenario === 'mutated') proposedInput.command = 'unapproved'
      const result = await authorize(
        proposedInput,
        scenario === 'other tool' ? { ...tool, name: 'OtherTool' } : tool,
        scenario === 'other tool use' ? `${toolUseID}-other` : toolUseID,
      )
      expect(prompts).toBe(scenario === 'policy allow' ? 0 : 1)
      expect(result.allowed).toBe(scenario === 'approved')
      expect(reauthorizations).toBe(
        scenario === 'approved' || scenario === 'current deny' ? 0 : 1,
      )
      if (scenario === 'approved') {
        expect(result.input).toEqual(changed)
        expect((await authorize(proposedInput)).allowed).toBe(false)
        expect(reauthorizations).toBe(1)
      }
    } finally {
      clearUserApprovalReceipts(toolUseID)
      await preparation.dispose()
    }
  })

  test('preserves permission update suggestions and maps cancel to deny with interrupt', async () => {
    const baseCanUseTool: CanUseToolFn = async () =>
      ({
        behavior: 'ask',
        message: 'Need sandboxed network approval',
        updatedInput: { command: 'curl https://example.com' },
        suggestions: [
          {
            type: 'addRules',
            rules: [
              { toolName: 'Bash', ruleContent: 'curl https://example.com' },
            ],
            behavior: 'allow',
            destination: 'projectSettings',
          },
        ],
      }) as never
    const requests: unknown[] = []
    const canUseTool = createAppRuntimeCanUseTool({
      baseCanUseTool,
      createRequestId: () => 'request-1',
      getPermissionRequestHandler: () => async request => {
        requests.push(request)
        return {
          behavior: 'deny',
          message: 'cancelled in browser',
          interrupt: true,
        }
      },
    })

    const decision = await canUseTool(
      { name: 'Bash' } as Tool,
      { command: 'curl http://example.com' },
      {
        agentId: 'worker-7',
        abortController: { abort: () => {} },
      } as ToolUseContext,
      {} as AssistantMessage,
      'toolu_7',
    )

    expect(requests).toEqual([
      {
        requestId: 'request-1',
        request: expect.objectContaining({
          tool_name: 'Bash',
          input: { command: 'curl https://example.com' },
          agent_id: 'worker-7',
          permission_suggestions: [
            expect.objectContaining({
              type: 'addRules',
              rules: [
                { toolName: 'Bash', ruleContent: 'curl https://example.com' },
              ],
              behavior: 'allow',
              destination: 'projectSettings',
            }),
          ],
        }),
      },
    ])
    expect(decision).toMatchObject({
      behavior: 'deny',
      interrupt: true,
    })
  })
})
