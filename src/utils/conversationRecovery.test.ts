import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'crypto'
import { mkdtempSync, rmSync } from 'fs'
import { writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { compactResumeFixture } from './conversationRecovery.fixture.js'
import { PROJECT_JUMP_ACCEPTED_MESSAGE, WORKSPACE_HANDOFF_SCRIPT_RESET, handoffContinuationPrompt } from '../app-runtime/handoff.js'
import { createAttachmentMessage } from './attachments.js'
import { createHandoffSkippedResult } from '../services/tools/handoffExecution.js'
import {
  deserializeMessagesWithInterruptDetection,
  isSelectableUserMessage,
  loadConversationForResume,
  loadMessagesFromJsonlPath,
  resolveSelectableUserMessageByProducerPrefix,
} from './conversationRecovery.js'
import {
  createUserMessage,
  createAssistantMessage,
  isInternalNoResponseSentinel,
  NO_RESPONSE_REQUESTED,
  normalizeMessages,
  normalizeMessagesForAPI,
  shouldShowUserMessage,
} from './messages.js'

test.each([
  ['JumpToProject', PROJECT_JUMP_ACCEPTED_MESSAGE],
  ['JumpWorkspace', 'Workspace jump accepted. Work will continue after the conversation moves.'],
])('accepted %s ends the source turn without a synthetic continue request', (name, accepted) => {
  for (const request of ['Jump to P1_gaming', 'Work in P1_gaming', 'Work in P1_gaming and fix the checkout bug']) {
    const original = [
      createUserMessage({ content: request }),
      createAssistantMessage({ content: [{ type: 'tool_use', id: 'jump', name, input: {} }] }),
      createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'jump', content: accepted }] }),
    ]
    const recovered = deserializeMessagesWithInterruptDetection(original)
    expect(recovered.turnInterruptionState).toEqual({ kind: 'none' })
    expect(recovered.messages.filter(message => message.type === 'user')).toEqual([original[0], original[2]])
    expect(JSON.stringify(recovered.messages)).not.toContain('Continue from where you left off.')
    expect(handoffContinuationPrompt()).toBe('The conversation has moved to the selected project. Its instructions are now loaded.')

    expect(recovered.messages.some(isInternalNoResponseSentinel)).toBe(false)
    // A transcript from before the fix can already have this marker.
    const placeholder = createAssistantMessage({ content: NO_RESPONSE_REQUESTED })
    placeholder.isInternalNoResponseSentinel = true
    const genuine = createAssistantMessage({ content: NO_RESPONSE_REQUESTED })
    const destination = createUserMessage({ content: handoffContinuationPrompt(), isMeta: true })
    for (const provider of ['firstParty', 'openai'] as const) {
      const model = normalizeMessagesForAPI([...recovered.messages, placeholder, destination, genuine], [], provider)
      expect(model.some(message => message.uuid === placeholder.uuid)).toBe(false)
      expect(model.some(message => message.uuid === genuine.uuid)).toBe(true)
      expect(JSON.stringify(model)).toContain(accepted)
      expect(JSON.stringify(model)).toContain(handoffContinuationPrompt())
    }
    expect(recovered.messages.at(-1)).toBe(original[2])
  }
})

test('older jumps with skipped siblings omit recovery scaffolding but not ordinary requests', () => {
  const request = createUserMessage({ content: 'Move this chat and continue.' })
  const batch = createAssistantMessage({ content: [
    { type: 'tool_use', id: 'jump', name: 'JumpToProject', input: {} },
    { type: 'tool_use', id: 'read', name: 'Read', input: {} },
  ] })
  const accepted = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'jump', content: PROJECT_JUMP_ACCEPTED_MESSAGE }] })
  const skipped = createHandoffSkippedResult('read', batch)
  const hookData = { type: 'hook_additional_context', hookEvent: 'PreToolUse', hookName: 'before-jump', toolUseID: 'jump', content: ['Test hook context'] } as const
  const hook = createAttachmentMessage({ ...hookData, content: [...hookData.content] })
  const reset = createUserMessage({ content: WORKSPACE_HANDOFF_SCRIPT_RESET, isMeta: true })
  const source = normalizeMessages([request, batch, hook, accepted, skipped, reset])
  const restored = deserializeMessagesWithInterruptDetection(source)
  expect(restored.turnInterruptionState).toEqual({ kind: 'none' })
  expect(restored.messages.some(isInternalNoResponseSentinel)).toBe(false)

  const [oldContinuation] = normalizeMessages([createUserMessage({ content: 'Continue from where you left off.', isMeta: true })])
  const oldReply = createAssistantMessage({ content: NO_RESPONSE_REQUESTED })
  oldReply.isInternalNoResponseSentinel = true
  const ordinary = createUserMessage({ content: 'Continue from where you left off. This is my ordinary follow-up.' })
  for (const provider of ['firstParty', 'openai'] as const) {
    const model = normalizeMessagesForAPI([...source, oldContinuation!, oldReply, ordinary], [], provider)
    expect(model.some(message => message.uuid === oldReply.uuid)).toBe(false)
    expect(JSON.stringify(model).match(/Continue from where you left off\./g)).toHaveLength(1)
    expect(JSON.stringify(model)).toContain('Continue from where you left off. This is my ordinary follow-up.')
    expect(JSON.stringify(model)).toContain('Test hook context')
    expect(JSON.stringify(model)).toContain(WORKSPACE_HANDOFF_SCRIPT_RESET)
  }
  const unrelatedHook = createAttachmentMessage({ ...hookData, content: [...hookData.content], toolUseID: 'unrelated' })
  const realResetText = createUserMessage({ content: WORKSPACE_HANDOFF_SCRIPT_RESET })
  expect(deserializeMessagesWithInterruptDetection([...source, unrelatedHook]).turnInterruptionState.kind).toBe('interrupted_prompt')
  expect(deserializeMessagesWithInterruptDetection([...source, realResetText]).turnInterruptionState.kind).toBe('interrupted_prompt')

  const later = createAssistantMessage({ content: [{ type: 'tool_use', id: 'later', name: 'Read', input: {} }] })
  const laterResult = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'later', content: 'ordinary output' }] })
  expect(deserializeMessagesWithInterruptDetection([...source, ordinary, later, laterResult]).turnInterruptionState.kind)
    .toBe('interrupted_prompt')
})

test.each(['JumpToProject', 'JumpWorkspace', 'Bash'])('failed or ordinary %s results still receive interruption recovery', name => {
  const recovered = deserializeMessagesWithInterruptDetection([
    createUserMessage({ content: 'Run the requested task' }),
    createAssistantMessage({ content: [{ type: 'tool_use', id: 'tool', name, input: {} }] }),
    createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'tool',
      content: PROJECT_JUMP_ACCEPTED_MESSAGE, is_error: name !== 'Bash' }] }),
  ])
  expect(recovered.turnInterruptionState.kind).toBe('interrupted_prompt')
})

test('durable resume removes whitespace without merging original user UUIDs or content', () => {
  const first = createUserMessage({ content: 'first durable input' })
  const whitespace = createAssistantMessage({ content: '\n  ' })
  const second = createUserMessage({ content: 'second durable input' })
  const original = [first, whitespace, second]
  const recovered = deserializeMessagesWithInterruptDetection(original)
  expect(recovered.messages.filter(message => message.type === 'user')).toEqual([first, second])
  expect(recovered.messages.some(message => message.uuid === whitespace.uuid)).toBe(false)
  for (const provider of ['firstParty', 'openai'] as const) {
    const apiUsers = normalizeMessagesForAPI(recovered.messages, [], provider)
      .filter(message => message.type === 'user')
    expect(apiUsers).toHaveLength(1)
    expect(JSON.stringify(apiUsers[0]?.message.content)).toContain('first durable input')
    expect(JSON.stringify(apiUsers[0]?.message.content)).toContain('second durable input')
  }
})

describe('manual compact recovery', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('keeps API alternation valid without classifying local command records as an unanswered prompt', () => {
    const recovered = deserializeMessagesWithInterruptDetection(
      compactResumeFixture(),
    )

    expect(recovered.turnInterruptionState).toEqual({ kind: 'none' })

    const sentinel = recovered.messages.find(
      message =>
        message.type === 'assistant' &&
        message.isInternalNoResponseSentinel,
    )
    expect(sentinel?.type).toBe('assistant')
    if (sentinel?.type !== 'assistant') throw new Error('sentinel not found')
    expect(sentinel.message.content).toEqual([
      expect.objectContaining({ type: 'text', text: NO_RESPONSE_REQUESTED }),
    ])

    const apiMessages = normalizeMessagesForAPI(recovered.messages)
    expect(apiMessages.at(-1)?.type).toBe('assistant')
    expect(shouldShowUserMessage(sentinel, false)).toBe(false)
    expect(shouldShowUserMessage(sentinel, true)).toBe(false)
  })

  test('still reports a genuine trailing user prompt as interrupted', () => {
    const prompt = 'please continue with the migration'
    const recovered = deserializeMessagesWithInterruptDetection(
      compactResumeFixture({ trailingPrompt: prompt }),
    )

    expect(recovered.turnInterruptionState.kind).toBe('interrupted_prompt')
    if (recovered.turnInterruptionState.kind !== 'interrupted_prompt') {
      throw new Error('expected interrupted prompt')
    }
    expect(recovered.turnInterruptionState.message.message.content).toBe(prompt)
  })

  test('keeps auto-mode diagnostics out of resumed model messages', () => {
    const prompt = createUserMessage({ content: 'continue safely' })
    const diagnostic = {
      type: 'system',
      subtype: 'auto_permission_start',
      uuid: randomUUID(),
      timestamp: '2026-09-18T00:00:00.000Z',
      schema_version: 1,
      attempt_id: 'attempt-private',
      tool_use_id: 'tool-private',
      tool_kind: 'bash',
      auto_mode: 'auto',
      initial: true,
    } as never

    const recovered = deserializeMessagesWithInterruptDetection([
      prompt,
      diagnostic,
    ])

    expect(recovered.turnInterruptionState.kind).toBe('interrupted_prompt')
    expect(JSON.stringify(normalizeMessagesForAPI(recovered.messages))).not.toContain(
      'attempt-private',
    )
  })

  test('jsonl-path resume honors the durable active tip', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'conversation-recovery-'))
    tempDirs.push(tempDir)
    const sessionId = randomUUID()
    const firstUser = randomUUID()
    const firstAssistant = randomUUID()
    const discardedUser = randomUUID()
    const path = join(tempDir, `${sessionId}.jsonl`)
    const base = {
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      userType: 'external',
      version: 'test',
    }
    const entries = [
      {
        parentUuid: null,
        ...base,
        type: 'user',
        uuid: firstUser,
        timestamp: '2026-08-24T03:00:00.000Z',
        message: { role: 'user', content: 'retained prompt' },
      },
      {
        parentUuid: firstUser,
        ...base,
        type: 'assistant',
        uuid: firstAssistant,
        timestamp: '2026-08-24T03:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'retained answer' }],
        },
      },
      {
        parentUuid: firstAssistant,
        ...base,
        type: 'user',
        uuid: discardedUser,
        timestamp: '2026-08-24T03:00:02.000Z',
        message: { role: 'user', content: 'discarded prompt' },
      },
      { type: 'active-conversation-tip', sessionId, tipUuid: firstAssistant },
    ]
    await writeFile(
      path,
      `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
    )

    const loaded = await loadMessagesFromJsonlPath(path)
    expect(loaded.sessionId).toBe(sessionId)
    expect(loaded.messages.map(message => message.uuid)).toEqual([
      firstUser,
      firstAssistant,
    ])
  })

  test('explicit JSONL resume keeps the tool result and drops private execution evidence', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'conversation-import-'))
    tempDirs.push(tempDir)
    const sessionId = randomUUID()
    const path = join(tempDir, `${sessionId}.jsonl`)
    const user = createUserMessage({ content: 'Read the fixture.' })
    const assistant = createAssistantMessage({ content: [{ type: 'tool_use', id: 'read-test', name: 'Read', input: { file_path: '/fixture.txt' } }] })
    const result = createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: 'read-test', content: 'fixture text' }],
      sourceToolAssistantUUID: assistant.uuid as UUID,
      toolExecutionEvidence: { toolUseId: 'read-test', approvalFeedback: 'Fixture approval note.' },
    })
    const messages = [user, assistant, result, createAssistantMessage({ content: 'Read complete.' })]
    await writeFile(path, `${messages.map((message, i) => JSON.stringify({
      ...message, sessionId, parentUuid: messages[i - 1]?.uuid ?? null, isSidechain: false,
      cwd: tempDir, userType: 'external', version: 'test',
    })).join('\n')}\n`, { mode: 0o600 })
    const loaded = await loadConversationForResume(sessionId, path, { mutable: false, interruptedTurn: 'ignore' })
    expect(loaded?.messages.find(message => message.uuid === result.uuid)).toMatchObject({ message: result.message })
    expect(loaded?.messages.find(message => message.uuid === result.uuid)).not.toHaveProperty('toolExecutionEvidence')
  })
})

/**
 * `resolveSelectableUserMessageByProducerPrefix` is the whole target check for
 * `QueryEngine.selectUserMessage` / `rewindBeforeUserMessage` and for `/branch`,
 * so a caller that can name a uuid prefix can name any message these accept.
 * A turn another session sent must not be one of them.
 */
describe('selectable user message targeting', () => {
  const peerOrigin = {
    kind: 'peer' as const,
    name: 'Amber',
    appSessionId: 'app-session-1',
  }

  test('refuses to resolve a peer session\'s turn as a target', () => {
    const operatorPrompt = createUserMessage({ content: 'start the migration' })
    const peerTurn = createUserMessage({
      content:
        '<cross-session-message from="Amber">rewrite the notes</cross-session-message>',
      origin: peerOrigin,
    })

    expect(isSelectableUserMessage(operatorPrompt)).toBe(true)
    expect(isSelectableUserMessage(peerTurn)).toBe(false)
    expect(() =>
      resolveSelectableUserMessageByProducerPrefix(
        [operatorPrompt, peerTurn],
        peerTurn.uuid,
      ),
    ).toThrow('Selectable user message not found')
  })

  test('still resolves the operator\'s own prompt', () => {
    const operatorPrompt = createUserMessage({ content: 'start the migration' })
    const peerTurn = createUserMessage({
      content: 'rewrite the notes',
      origin: peerOrigin,
    })

    expect(
      resolveSelectableUserMessageByProducerPrefix(
        [operatorPrompt, peerTurn],
        operatorPrompt.uuid,
      ),
    ).toEqual({ message: operatorPrompt, index: 0 })
  })
})
