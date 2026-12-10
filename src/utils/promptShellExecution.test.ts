import { afterEach, expect, spyOn, test } from 'bun:test'
import { createAppRuntimeCanUseTool } from '../app-runtime/appRuntimeCanUseTool.js'
import type { AppPermissionResponse } from '../app-runtime/sessionEvents.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { createSkillCommand } from '../skills/loadSkillsDir.js'
import { getEmptyToolPermissionContext, type ToolPermissionContext, type ToolUseContext } from '../Tool.js'
import { BashTool } from '../tools/BashTool/BashTool.js'
import { AbortError, MalformedCommandError } from './errors.js'
import { withPromptShellApproval } from './promptShellExecution.js'
import { processSlashCommand } from './processUserInput/processSlashCommand.js'

const command = 'printf prompt-shell'
const prompt = `Output: !\`${command}\``

function fixture(
  policy: Partial<ToolPermissionContext> = {},
  respond?: () => AppPermissionResponse,
) {
  const context = {
    abortController: new AbortController(),
    toolUseId: 'parent-skill',
    getAppState: () => ({
      toolPermissionContext: { ...getEmptyToolPermissionContext(), ...policy },
    }),
  } as ToolUseContext
  const requests: Array<{ id: string | undefined; input: unknown }> = []
  const owner = createAppRuntimeCanUseTool({
    getPermissionRequestHandler: () => respond && (async ({ request }, signal) => {
      expect(signal).toBe(context.abortController.signal)
      requests.push({ id: request.tool_use_id, input: request.input })
      return respond()
    }),
  })
  const approve: CanUseToolFn = (...args) => {
    const [, , ownerContext, , id, decision] = args
    expect(ownerContext.getAppState().toolPermissionContext.alwaysAllowRules.command).toBeUndefined()
    expect(ownerContext.toolUseId).toBe(id)
    expect(decision?.behavior).toBe('ask')
    return owner(...args)
  }
  const createSkill = (allowedTools: string[] = [], loadedFrom: 'skills' | 'mcp' = 'skills') =>
    createSkillCommand({
      skillName: 'test-skill',
      description: 'Test inline shell permissions',
      hasUserSpecifiedDescription: true,
      markdownContent: prompt,
      allowedTools,
      argumentNames: [],
      userInvocable: true,
      source: loadedFrom === 'mcp' ? 'mcp' : 'userSettings',
      loadedFrom,
      displayName: undefined,
      argumentHint: undefined,
      whenToUse: undefined,
      version: undefined,
      model: undefined,
      disableModelInvocation: false,
      baseDir: undefined,
      hooks: undefined,
      executionContext: undefined,
      agent: undefined,
      paths: undefined,
      effort: undefined,
      shell: undefined,
    })
  const run = async (allowedTools?: string[], loadedFrom?: 'skills' | 'mcp') => {
    const skill = createSkill(allowedTools, loadedFrom)
    if (skill.type !== 'prompt') throw new Error('Expected a prompt skill')
    const blocks = await skill.getPromptForCommand('', withPromptShellApproval(context, approve))
    return blocks[0]?.type === 'text' ? blocks[0].text : undefined
  }
  return { context, requests, run, createSkill, approve }
}

afterEach(() => {
  // The execution boundary is stubbed; policy and approval routing are real.
  execution?.mockRestore()
})

let execution: ReturnType<typeof stubExecution> | undefined
function stubExecution() {
  return spyOn(BashTool, 'call').mockResolvedValue({
    data: { stdout: 'prompt-shell', stderr: '', interrupted: false },
  })
}

test('routes only ask to the existing approval owner and executes the original input', async () => {
  execution = stubExecution()
  const { context, requests, run } = fixture({
    alwaysAskRules: { session: ['Bash'] },
  }, () => {
    expect(execution).not.toHaveBeenCalled()
    return { behavior: 'allow', updatedInput: { command } }
  })
  await expect(run(['Bash(pwd)'])).resolves.toBe('Output: prompt-shell')
  expect(requests).toEqual([{ id: expect.any(String), input: { command } }])
  expect(requests[0]?.id).not.toBe(context.toolUseId)
  expect(execution).toHaveBeenCalledTimes(1)
  expect(execution.mock.calls[0]?.[0]).toEqual({ command })
  expect(execution.mock.calls[0]?.[1].toolUseId).toBe(context.toolUseId)
})

test('hard deny wins over author rules and never opens approval', async () => {
  execution = stubExecution()
  const { requests, run } = fixture({
    alwaysDenyRules: { session: ['Bash'] },
  }, () => ({ behavior: 'allow', updatedInput: { command } }))
  await expect(run(['Bash'])).rejects.toBeInstanceOf(MalformedCommandError)
  expect(requests).toHaveLength(0)
  expect(execution).not.toHaveBeenCalled()
})

test('a submitted slash command reaches the prompt-only permission owner', async () => {
  execution = stubExecution()
  const { context, requests, createSkill, approve } = fixture({
    alwaysAskRules: { session: ['Bash'] },
  }, () => ({ behavior: 'deny', message: 'Rejected for test' }))
  const result = await processSlashCommand(
    '/test-skill', [], [], [],
    {
      ...context,
      options: { ...context.options, commands: [createSkill()] },
    } as Parameters<typeof processSlashCommand>[4],
    () => {}, undefined, undefined, undefined, approve,
  )
  expect(requests).toHaveLength(1)
  expect(result.shouldQuery).toBe(false)
  expect(JSON.stringify(result.messages)).toContain('Rejected for test')
  expect(execution).not.toHaveBeenCalled()
})

test('preserves author allow rules for the initial policy check', async () => {
  execution = stubExecution()
  const { requests, run } = fixture({}, () => ({ behavior: 'deny', message: 'no' }))
  await expect(run(['Bash'])).resolves.toBe('Output: prompt-shell')
  expect(requests).toHaveLength(0)
})

test('never executes MCP skill shell syntax or asks for permission', async () => {
  execution = stubExecution()
  const { requests, run } = fixture({}, () => ({ behavior: 'allow', updatedInput: { command } }))
  await expect(run(['Bash'], 'mcp')).resolves.toBe(prompt)
  expect(requests).toHaveLength(0)
  expect(execution).not.toHaveBeenCalled()
})

test('fails closed on rejection, edited approval or missing handler', async () => {
  execution = stubExecution()
  const policy = { alwaysAskRules: { session: ['Bash'] } }
  for (const respond of [
    () => ({ behavior: 'deny', message: 'no' } as const),
    () => ({ behavior: 'allow', updatedInput: { command: 'pwd' } } as const),
    undefined,
  ]) {
    await expect(fixture(policy, respond).run()).rejects.toBeInstanceOf(MalformedCommandError)
  }
  expect(execution).not.toHaveBeenCalled()
})

test('does not execute approval arriving after cancellation', async () => {
  execution = stubExecution()
  const { context, run } = fixture({
    alwaysAskRules: { session: ['Bash'] },
  }, () => {
    context.abortController.abort()
    return { behavior: 'allow', updatedInput: { command } }
  })
  await expect(run()).rejects.toBeInstanceOf(AbortError)
  expect(execution).not.toHaveBeenCalled()
})
