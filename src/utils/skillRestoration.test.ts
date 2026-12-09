import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../Tool.js'
import { addInvokedSkill, clearInvokedSkills, getInvokedSkills } from '../bootstrap/state.js'
import { createSkillAttachmentIfNeeded } from '../services/compact/compact.js'
import { getSkillDirCommands } from '../skills/loadSkillsDir.js'
import type { Attachment } from './attachments.js'
import { createAttachmentMessage } from './attachments.js'
import { loadConversationForResume } from './conversationRecovery.js'
import { createAssistantMessage, createCompactBoundaryMessage, createUserMessage, normalizeMessagesForAPI } from './messages.js'
import { skillSourceFile } from './skillMetadata.js'
import { shouldRestoreSkill } from './skillRestoration.js'
import { createTask, updateTask } from './tasks.js'
import { createThreadGoal, updateThreadGoalStatus } from './threadGoal.js'
import { materializeWorkspaceResumeAttachments } from './workspaceResumeAttachments.js'

let root: string
let previousConfigDir: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cat-skill-restoration-'))
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = root
  clearInvokedSkills()
})

afterEach(async () => {
  clearInvokedSkills()
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir
  await rm(root, { recursive: true, force: true })
})

test('a source that outgrows the restoration bound is skipped even with legacy digest metadata', async () => {
  const path = join(root, 'expanded.md')
  const bytes = Buffer.from('Use the project formatter.')
  await writeFile(path, bytes)
  const { sha256 } = skillSourceFile(path, bytes)
  const legacy = { sourceFile: { path, sha256 } }
  expect(shouldRestoreSkill(legacy)).toBe(true)

  await truncate(path, 8 * 1024 * 1024)
  expect(shouldRestoreSkill(legacy)).toBe(false)
})

test('resume filters completed work from state and provider prompts after a new goal starts', async () => {
  const sessionId = randomUUID()
  const goalA = createThreadGoal(sessionId, 'First goal', undefined, 10)
  const goalB = createThreadGoal(sessionId, 'Second goal', undefined, 20)
  const paused = updateThreadGoalStatus(createThreadGoal(sessionId, 'Paused goal'), 'paused', 'user_paused')
  const waiting = updateThreadGoalStatus(createThreadGoal(sessionId, 'Waiting goal'), 'waiting', 'waiting_on_dependency')
  const knownTask = await createTask(sessionId, {
    subject: 'Task fixture', description: 'Verify scope', activeForm: 'Verifying scope',
    status: 'pending', blocks: [], blockedBy: [],
  })
  expect(await updateTask(sessionId, knownTask, { status: 'completed' })).toMatchObject({ status: 'completed' })

  const changedPath = join(root, 'changed.md')
  const deletedPath = join(root, 'deleted.md')
  const validPath = join(root, 'valid.md')
  const original = Buffer.from('Original raw skill')
  await writeFile(changedPath, 'Changed since invocation')
  await writeFile(validPath, original)
  const invoked: Extract<Attachment, { type: 'invoked_skills' }> = {
    type: 'invoked_skills',
    skills: [
      { name: 'shared', path: 'bundled:shared', content: 'Completed goal text', invokedAt: 10,
        scope: { kind: 'goal', goalId: goalA.goalId } },
      { name: 'shared', path: 'bundled:shared', content: 'Current goal text', invokedAt: 20,
        scope: { kind: 'goal', goalId: goalB.goalId }, sourceFile: skillSourceFile(validPath, original) },
      { name: 'shared', path: 'bundled:shared', content: 'Paused goal text', invokedAt: 30,
        scope: { kind: 'goal', goalId: paused.goalId } },
      { name: 'waiting', path: 'bundled:waiting', content: 'Waiting goal text', invokedAt: 40,
        scope: { kind: 'goal', goalId: waiting.goalId } },
      { name: 'unknown', path: 'bundled:unknown', content: 'Unknown task text', invokedAt: 50,
        scope: { kind: 'task', listId: sessionId, taskId: '99' } },
      { name: 'task', path: 'bundled:task', content: 'Completed task text', invokedAt: 60,
        scope: { kind: 'task', listId: sessionId, taskId: knownTask } },
      { name: 'changed', path: changedPath, content: 'Changed file text', invokedAt: 70,
        sourceFile: skillSourceFile(changedPath, original) },
      { name: 'deleted', path: deletedPath, content: 'Deleted file text', invokedAt: 80,
        sourceFile: skillSourceFile(deletedPath, original) },
      { name: 'legacy', path: 'bundled:legacy', content: 'Legacy skill text' },
    ],
  }
  const messages = [
    createUserMessage({ content: 'Begin the work.' }),
    createCompactBoundaryMessage('auto', 100_000),
    createUserMessage({ content: 'Continue the work.', isCompactSummary: true }),
    createAttachmentMessage(invoked),
    createAssistantMessage({ content: 'Ready.' }),
  ]
  const timestamp = new Date().toISOString()
  const entries = [goalA, updateThreadGoalStatus(goalA, 'complete', 'agent_reported_complete'), paused, waiting, goalB]
    .map(goal => ({ type: 'thread-goal-updated', goal, sessionId, timestamp }))
  const transcript = join(root, `${sessionId}.jsonl`)
  await writeFile(transcript, [
    ...entries,
    ...messages.map((message, index) => ({
      ...message, cwd: root, sessionId, timestamp: new Date(Date.now() + index).toISOString(), version: 'fixture', isSidechain: false,
      parentUuid: index === 1 ? null : messages[index - 1]?.uuid ?? null,
    })),
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 })

  const loaded = await loadConversationForResume(sessionId, transcript, { mutable: false, interruptedTurn: 'ignore' })
  expect(loaded?.threadGoal?.goalId).toBe(goalB.goalId)
  const expected = ['Current goal text', 'Paused goal text', 'Waiting goal text', 'Unknown task text', 'Legacy skill text']
  expect([...getInvokedSkills().values()].map(skill => skill.content)).toEqual(expected)
  expect([...getInvokedSkills().values()].slice(0, 4).map(skill => skill.invokedAt)).toEqual([20, 30, 40, 50])

  const providerPrompt = JSON.stringify(normalizeMessagesForAPI(loaded!.messages, [], 'firstParty'))
  for (const text of expected) expect(providerPrompt).toContain(text)
  for (const text of ['Completed goal text', 'Completed task text', 'Changed file text', 'Deleted file text']) {
    expect(providerPrompt).not.toContain(text)
  }

  const fork = JSON.stringify(materializeWorkspaceResumeAttachments(loaded!.messages))
  expect(fork).toContain('Current goal text')
  expect(fork).not.toContain('Completed goal text')

  await writeFile(validPath, Buffer.alloc(original.length, 'x'))
  expect(JSON.stringify(normalizeMessagesForAPI(loaded!.messages, [], 'openai'))).not.toContain('Current goal text')
  const compacted = createSkillAttachmentIfNeeded()
  expect(compacted?.attachment).toMatchObject({ type: 'invoked_skills' })
  const compactPrompt = JSON.stringify(compacted)
  expect(compactPrompt).not.toContain('Current goal text')
  expect(compactPrompt).toContain('Paused goal text')
})

test('the local loader records the digest of raw bytes before rendering a skill', async () => {
  const directory = join(root, 'skills', 'scope-fixture')
  const path = join(directory, 'SKILL.md')
  await mkdir(directory, { recursive: true })
  const bytes = Buffer.concat([Buffer.from('---\ndescription: Digest fixture\n---\nUse $ARGUMENTS.\n'), Buffer.from([0xff])])
  await writeFile(path, bytes)
  const command = (await getSkillDirCommands(root)).find(skill => skill.name === 'scope-fixture')
  if (command?.type !== 'prompt') throw new Error('The fixture skill failed to load')
  const blocks = await command.getPromptForCommand('the rendered argument', {
    options: { tools: [] },
  } as unknown as ToolUseContext)
  const content = blocks.map(block => block.type === 'text' ? block.text : '').join('')
  expect(content).toContain('Use the rendered argument.')
  expect(command.sourceFile).toEqual({ path, sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length })

  addInvokedSkill(command.name, 'userSettings:scope-fixture', content, null, { sourceFile: command.sourceFile })
  expect(createSkillAttachmentIfNeeded()?.attachment).toMatchObject({
    type: 'invoked_skills', skills: [{ name: command.name, content }],
  })
})
