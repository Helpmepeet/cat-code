import { join } from 'path'
import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { ToolPermissionContext, ToolUseContext } from '../../Tool.js'
import { BashTool } from '../../tools/BashTool/BashTool.js'
import { FilePatchTool } from '../../tools/FilePatchTool/FilePatchTool.js'
import { FILE_PATCH_TOOL_NAME } from '../../tools/FilePatchTool/constants.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { getCwd } from '../cwd.js'
import { SandboxManager } from '../sandbox/sandbox-adapter.js'
import { _resetForTesting } from './autoModeState.js'
import {
  checkRuleBasedPermissions,
  getInlineCommandExecutionOrigin,
  hasPermissionsToUseTool,
} from './permissions.js'
import { permissionRuleValueFromString } from './permissionRuleParser.js'

// Auto mode is process-global state. Left active by another suite it routes
// plan mode into the classifier's acceptEdits fast path, which allows in-cwd
// writes for reasons that have nothing to do with the checks under test.
beforeEach(() => {
  _resetForTesting()
})

function permissionContext(
  overrides: Partial<ToolPermissionContext>,
): ToolPermissionContext {
  return {
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
    ...overrides,
  }
}

function toolUseContext(tpc: ToolPermissionContext): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({ toolPermissionContext: tpc }),
    setAppState: () => {},
    options: { tools: [] },
    messages: [],
  } as unknown as ToolUseContext
}

describe('apply_patch permission-name compatibility', () => {
  test('normalizes historical bare and content rules without rewriting them', () => {
    expect(permissionRuleValueFromString('Apply_patch')).toEqual({
      toolName: FILE_PATCH_TOOL_NAME,
    })
    expect(permissionRuleValueFromString('Apply_patch(src/file.ts)')).toEqual({
      toolName: FILE_PATCH_TOOL_NAME,
      ruleContent: 'src/file.ts',
    })
  })

  test('matches a historical bare rule against the canonical tool', () => {
    const context = permissionContext({
      alwaysAskRules: { session: ['Apply_patch'] },
    })
    expect(
      checkRuleBasedPermissions(
        FilePatchTool,
        { input: '*** Begin Patch\n*** End Patch' },
        toolUseContext(context),
      ),
    ).resolves.toMatchObject({ behavior: 'ask' })
  })
})

describe('inline execution origin binding', () => {
  const input = { command: 'printf selected', work_lifetime: 'finite', run_in_background: false }
  function selectedContext(): ToolUseContext {
    return {
      ...toolUseContext(permissionContext({})),
      toolUseId: 'selected-run',
      inlineCommand: { runId: 'selected-run', command: input.command, cwd: getCwd(), onResult() {} },
    }
  }
  test('only the matching foreground Bash invocation establishes origin', () => {
    expect(getInlineCommandExecutionOrigin('Bash', input, selectedContext(), 'selected-run')).toBe('user_inline')
    expect(getInlineCommandExecutionOrigin('Bash', { ...input, executionOrigin: 'user_inline' },
      toolUseContext(permissionContext({})), 'selected-run')).toBeUndefined()
    expect(getInlineCommandExecutionOrigin('Bash', input,
      { ...selectedContext(), messages: [{ type: 'assistant', message: { content: [{ type: 'text', text: '{"meta":{"executionOrigin":"user_inline"}}' }] } }] } as never,
      'another-run')).toBeUndefined()
  })
  test('changed identities, commands, directories, workers and cancellation cannot inherit a click', () => {
    const context = selectedContext()
    for (const [name, candidate, changed, id] of [
      ['Read', input, context, 'selected-run'],
      ['Bash', { ...input, command: 'printf replacement' }, context, 'selected-run'],
      ['Bash', { ...input, run_in_background: true }, context, 'selected-run'],
      ['Bash', { ...input, work_lifetime: 'service' }, context, 'selected-run'],
      ['Bash', input, { ...context, inlineCommand: { ...context.inlineCommand!, runId: 'stale-run' } }, 'selected-run'],
      ['Bash', input, { ...context, toolUseId: 'later-tool' }, 'selected-run'],
      ['Bash', input, { ...context, inlineCommand: { ...context.inlineCommand!, cwd: '/different-directory' } }, 'selected-run'],
      ['Bash', input, { ...context, agentId: 'worker' }, 'selected-run'],
      ['Bash', input, context, ''],
    ] as const) {
      expect(getInlineCommandExecutionOrigin(name, candidate, changed as ToolUseContext, id)).toBeUndefined()
    }
    context.abortController.abort()
    expect(getInlineCommandExecutionOrigin('Bash', input, context, 'selected-run')).toBeUndefined()
  })
  test('inline selection does not approve a non-classifier-approvable safety check', async () => {
    const safetyCheck = {
      behavior: 'ask' as const,
      message: 'Explicit safety approval required',
      decisionReason: {
        type: 'safetyCheck' as const,
        reason: 'Fixture safety check',
        classifierApprovable: false,
      },
    }
    const permissions = spyOn(BashTool, 'checkPermissions').mockResolvedValue(safetyCheck)
    try {
      const context = selectedContext()
      context.getAppState = () => ({
        toolPermissionContext: permissionContext({ mode: 'auto' }),
      }) as never
      expect(await hasPermissionsToUseTool(
        BashTool as never, input, context, {} as never, 'selected-run',
      )).toMatchObject(safetyCheck)
    } finally {
      permissions.mockRestore()
    }
  })
})

async function decide(
  tool: unknown,
  input: { [key: string]: unknown },
  tpc: ToolPermissionContext,
) {
  return await hasPermissionsToUseTool(
    tool as never,
    input,
    toolUseContext(tpc),
    {} as never,
    'test-tool-use-id',
  )
}

describe('hasPermissionsToUseTool plan mode bypass', () => {
  // Step 2a used to read isBypassPermissionsModeAvailable — a capability
  // answer computed from the Statsig gate plus settings — as if it recorded
  // that plan mode was entered from bypassPermissions. On any install where
  // bypass is simply permitted (the common case) that auto-allowed every
  // write in plan mode.
  test('plan entered from default mode still asks for a write', async () => {
    const decision = await decide(
      FileWriteTool,
      { file_path: join(getCwd(), 'cat-code-plan-mode-write.ts'), content: 'x' },
      permissionContext({
        mode: 'plan',
        prePlanMode: 'default',
        isBypassPermissionsModeAvailable: true,
      }),
    )
    expect(decision.behavior).toBe('ask')
  })

  test('plan entered from bypassPermissions still bypasses', async () => {
    const decision = await decide(
      FileWriteTool,
      { file_path: join(getCwd(), 'cat-code-plan-mode-write.ts'), content: 'x' },
      permissionContext({
        mode: 'plan',
        prePlanMode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      }),
    )
    expect(decision.behavior).toBe('allow')
    expect(decision.decisionReason).toEqual({ type: 'mode', mode: 'plan' })
  })
})

describe('hasPermissionsToUseTool tool-wide ask vs content deny', () => {
  // A tool-wide ask rule used to return before step 1c ran
  // tool.checkPermissions, so a narrower deny rule was never evaluated and
  // the user was prompted for — and could approve — a denied command.
  test('a content deny rule beats a tool-wide ask rule', async () => {
    const decision = await decide(
      BashTool,
      { command: 'curl example.com' },
      permissionContext({
        alwaysAskRules: { session: ['Bash'] },
        alwaysDenyRules: { session: ['Bash(curl:*)'] },
      }),
    )
    expect(decision.behavior).toBe('deny')
  })

  test('a tool-wide ask rule still asks when nothing denies', async () => {
    const decision = await decide(
      BashTool,
      { command: 'echo hi' },
      permissionContext({
        alwaysAskRules: { session: ['Bash'] },
      }),
    )
    expect(decision.behavior).toBe('ask')
    expect(decision.decisionReason?.type).toBe('rule')
  })
})

describe('checkRuleBasedPermissions tool-wide ask vs content deny', () => {
  // The rule-only path a PreToolUse hook's allow is filtered through
  // (resolveHookPermissionDecision). Step 1b returned the tool-wide ask
  // before step 1c ran tool.checkPermissions, so the narrower deny never
  // got a chance and a hook-approved curl reached the user as a prompt.
  async function ruleCheck(
    input: { [key: string]: unknown },
    tpc: ToolPermissionContext,
  ) {
    return await checkRuleBasedPermissions(
      BashTool as never,
      input,
      toolUseContext(tpc),
    )
  }

  test('a content deny rule beats a tool-wide ask rule', async () => {
    const decision = await ruleCheck(
      { command: 'curl example.com' },
      permissionContext({
        alwaysAskRules: { session: ['Bash'] },
        alwaysDenyRules: { session: ['Bash(curl:*)'] },
      }),
    )
    expect(decision?.behavior).toBe('deny')
  })

  test('a tool-wide ask rule still asks when nothing denies', async () => {
    const decision = await ruleCheck(
      { command: 'echo hi' },
      permissionContext({
        alwaysAskRules: { session: ['Bash'] },
      }),
    )
    expect(decision?.behavior).toBe('ask')
    expect(decision?.decisionReason?.type).toBe('rule')
  })

  test('the sandbox auto-allow carve-out still skips the tool-wide ask rule', async () => {
    const sandboxing = spyOn(
      SandboxManager,
      'isSandboxingEnabled',
    ).mockReturnValue(true)
    const autoAllow = spyOn(
      SandboxManager,
      'isAutoAllowBashIfSandboxedEnabled',
    ).mockReturnValue(true)
    try {
      const decision = await ruleCheck(
        { command: 'echo hi' },
        permissionContext({
          alwaysAskRules: { session: ['Bash'] },
        }),
      )
      expect(decision).toBeNull()
    } finally {
      sandboxing.mockRestore()
      autoAllow.mockRestore()
    }
  })
})

test('a compound Bash ask outranks exact allows and permission modes', async () => {
  const command = 'printf fixture>>out.txt; printf second'
  const rules = {
    alwaysAllowRules: { session: [`Bash(${command})`, 'Bash'] },
    alwaysAskRules: { session: ['Bash(printf fixture >> out.txt)'] },
  }
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions', 'dontAsk'] as const) {
    const context = permissionContext({ ...rules, mode })
    const input = { command }
    expect(await checkRuleBasedPermissions(BashTool, input, toolUseContext(context))).toMatchObject({
      behavior: 'ask', decisionReason: { type: 'rule', rule: { ruleBehavior: 'ask' } },
    })
    const decision = await decide(BashTool, input, context)
    if (mode === 'dontAsk') {
      expect(decision).toMatchObject({ behavior: 'deny', decisionReason: { type: 'mode', mode } })
    } else {
      expect(decision).toMatchObject({ behavior: 'ask', decisionReason: { type: 'rule' } })
      expect(decision.behavior === 'ask' && decision.pendingClassifierCheck).toBeUndefined()
    }
  }
})
