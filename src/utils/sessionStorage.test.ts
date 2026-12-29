import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { randomUUID, type UUID } from 'crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { open, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { getAPISessionId, getSessionId, getSessionProjectDir, switchSession } from '../bootstrap/state.js'
import { applyPostCodexAccountSwitchRefresh } from '../services/api/codexAccountPool.js'
import { asAgentId, asSessionId } from '../types/ids.js'
import type { AssistantMessage } from '../types/message.js'
import { createAttachmentMessage, getQueuedCommandAttachments } from './attachments.js'
import { registerActiveSubagent, unregisterActiveSubagent } from './cleanupRegistry.js'
import { createAssistantMessage, createCompactBoundaryMessage, createUserMessage, ensureToolResultPairing, normalizeMessagesForAPI } from './messages.js'
import { assertSessionNotMoving } from './sessionRelocationState.js'
import { activateTranscriptLease, releaseActiveTranscriptLease } from './transcriptLease.js'
import { clearSessionMessagesCache, enrichLogs, flushCurrentTranscriptDurably, verifyHandoffTranscriptDurably, flushSessionStorage, getAgentTranscriptPath, getLastSessionLog, getSessionFilesLite, getTranscriptPathForSession, hasCompactedToolReceiptSource, loadAllLogsFromSessionFile, loadDisplayTranscriptFromJsonlPath, loadTranscriptFile, loadTranscriptFromFile, markActiveConversationTip, recordAutoModeObservation, recordCodexSendPath, recordCodexStreamSurface, recordDeferredContinuationResult, recordModelAttemptEnd, recordModelAttemptFirstText, recordModelAttemptStart, recordPostTurnStall, recordPromptCacheBreak, recordRunFacts, recordToolExecutionEnd, recordToolExecutionStart, recordTranscript, removeTranscriptMessage, resetProjectForTesting, resetRunFactsDedupeForTest, setSessionArchived, setSessionFileForTesting } from './sessionStorage.js'

function createRewindContinuationFixture(
  sessionId: string,
  cwd: string,
  discardedAssistantText: string,
) {
  const retainedUserUuid = randomUUID()
  const retainedAssistantUuid = randomUUID()
  const retainedAttachmentUuid = randomUUID()
  const discardedUserUuid = randomUUID()
  const discardedAssistantUuid = randomUUID()
  const continuationUserUuid = randomUUID()
  const continuationAssistantUuid = randomUUID()
  const base = {
    isSidechain: false,
    sessionId,
    cwd,
    version: 'test',
  }
  const entries = [
    {
      parentUuid: null,
      ...base,
      type: 'user',
      uuid: retainedUserUuid,
      userType: 'external',
      timestamp: '2026-08-24T04:00:00.000Z',
      message: { role: 'user', content: 'retained prompt' },
    },
    {
      parentUuid: retainedUserUuid,
      ...base,
      type: 'assistant',
      uuid: retainedAssistantUuid,
      timestamp: '2026-08-24T04:00:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'retained answer' }],
      },
    },
    {
      parentUuid: retainedAssistantUuid,
      ...base,
      type: 'attachment',
      uuid: retainedAttachmentUuid,
      timestamp: '2026-08-24T04:00:01.100Z',
      attachment: { type: 'hook', content: 'retained metadata' },
    },
    {
      parentUuid: retainedAttachmentUuid,
      ...base,
      type: 'user',
      uuid: discardedUserUuid,
      userType: 'external',
      timestamp: '2026-08-24T04:00:02.000Z',
      message: { role: 'user', content: 'discarded prompt' },
    },
    {
      parentUuid: discardedUserUuid,
      ...base,
      type: 'assistant',
      uuid: discardedAssistantUuid,
      timestamp: '2026-08-24T04:00:03.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: discardedAssistantText }],
      },
    },
    {
      type: 'active-conversation-tip',
      sessionId,
      tipUuid: retainedAssistantUuid,
    },
    {
      parentUuid: retainedAttachmentUuid,
      ...base,
      type: 'user',
      uuid: continuationUserUuid,
      userType: 'external',
      timestamp: '2026-08-24T04:00:04.000Z',
      message: { role: 'user', content: 'continuation prompt' },
    },
    {
      parentUuid: continuationUserUuid,
      ...base,
      type: 'assistant',
      uuid: continuationAssistantUuid,
      timestamp: '2026-08-24T04:00:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'continuation answer' }],
      },
    },
  ]
  return {
    entries,
    expectedUuids: [
      retainedUserUuid,
      retainedAssistantUuid,
      retainedAttachmentUuid,
      continuationUserUuid,
      continuationAssistantUuid,
    ],
  }
}

describe('strict transcript reads', () => {
  let dir: string
  let path: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'strict-transcript-'))
    path = join(dir, 'history.jsonl')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test('keeps Unicode, blank lines, duplicate order and an unterminated final record', async () => {
    const sessionId = randomUUID()
    const { entries, expectedUuids } = createRewindContinuationFixture(sessionId, dir, '旧')
    const first = entries[0]!
    const updated = { ...first, message: { role: 'user', content: 'ก'.repeat(25_000) + '\n🐈' } }
    const rows = [first, entries[1], updated, { type: 'archived', sessionId, archived: true }]
    const text = rows.map(row => JSON.stringify(row)).join('\r\n \t\n')
    writeFileSync(path, text)
    const strict = await loadTranscriptFile(path, { strict: true })
    expect(strict).toEqual(await loadTranscriptFile(path))
    expect([...strict.messages.keys()]).toEqual(expectedUuids.slice(0, 2))
    expect(strict.messages.get(expectedUuids[0]!)).toMatchObject({ message: updated.message })
    expect(strict.archived.get(sessionId)).toBe(true)
  })

  test('a strict prefix stops at its proven newline and tolerant recovery still skips bad JSON', async () => {
    const sessionId = randomUUID()
    const prefix = JSON.stringify({ type: 'custom-title', sessionId, customTitle: '🐈' }) + '\n'
    const prefixBytes = Buffer.byteLength(prefix)
    writeFileSync(path, prefix + '{broken\n' + JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'later' }))
    const loaded = await loadTranscriptFile(path, { strict: true, prefixBytes })
    expect(loaded.customTitles.get(sessionId)).toBe('🐈')
    await expect(loadTranscriptFile(path, { strict: true, prefixBytes: prefixBytes - 1 })).rejects.toThrow('not newline aligned')
    await expect(loadTranscriptFile(path, { strict: true })).rejects.toThrow(SyntaxError)
    expect((await loadTranscriptFile(path)).customTitles.get(sessionId)).toBe('later')
  })

  test('rejects non-objects and malformed records anywhere in a strict read', async () => {
    for (const invalid of ['[]', 'null', '1', 'true', '"string"', '\uFEFF{}', '{} {}', '{"torn":']) {
      writeFileSync(path, '{}\n' + invalid + '\n{}\n')
      await expect(loadTranscriptFile(path, { strict: true })).rejects.toThrow()
    }
  })
})

describe('session archive flag', () => {
  const originalSessionId = getSessionId()
  const originalProjectDir = getSessionProjectDir()
  let tempDir: string
  let sessionId: UUID

  beforeEach(async () => {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    await releaseActiveTranscriptLease()
    resetProjectForTesting()
    tempDir = mkdtempSync(join(tmpdir(), 'session-archive-'))
    sessionId = randomUUID()
    switchSession(asSessionId(sessionId), tempDir)
  })

  afterEach(async () => {
    clearSessionMessagesCache()
    resetProjectForTesting()
    await releaseActiveTranscriptLease()
    switchSession(asSessionId(originalSessionId), originalProjectDir)
    rmSync(tempDir, { recursive: true, force: true })
  })

  /**
   * The whole point of archive is that it survives with no live engine for that
   * session, so the round trip through the transcript file IS the feature.
   *
   * Scope of this test: a transcript with no compaction boundary, which is read
   * whole. It does NOT exercise `scanPreBoundaryMetadata` — see the marker test
   * below for that half.
   */
  test('an archived session reads back as archived', async () => {
    const path = getTranscriptPathForSession(sessionId)
    await recordTranscript([createUserMessage({ content: 'hello' })])
    await flushCurrentTranscriptDurably()
    await setSessionArchived(sessionId, true, path)

    const { archived } = await loadTranscriptFile(path)
    expect(archived.get(sessionId)).toBe(true)
  })

  /**
   * Un-archiving writes `false`, which is a VALUE, not an absence — so it
   * cannot use the empty-string-means-cleared convention `tag` and
   * `custom-title` rely on. Last entry must win, or a session could never be
   * brought back out of the archive.
   */
  test('un-archiving wins over an earlier archive', async () => {
    const path = getTranscriptPathForSession(sessionId)
    await recordTranscript([createUserMessage({ content: 'hello' })])
    await flushCurrentTranscriptDurably()
    await setSessionArchived(sessionId, true, path)
    await setSessionArchived(sessionId, false, path)

    const { archived } = await loadTranscriptFile(path)
    expect(archived.get(sessionId)).toBe(false)
  })

  /**
   * `archived` must be in METADATA_TYPE_MARKERS or it is invisible on any
   * transcript with a compaction boundary. That scan (`scanPreBoundaryMetadata`)
   * only runs when a boundary truncated pre-boundary bytes, and its fast path
   * skips a whole chunk when it contains no marker — so a missing marker does
   * not fail loudly, it silently drops the flag on exactly the long sessions
   * most likely to be archived. Asserted structurally because the constant is
   * module-private and building a boundary fixture would not make the
   * invariant any clearer.
   */
  test('the archived entry is registered as a metadata marker', () => {
    const source = readFileSync(
      new URL('./sessionStorage.ts', import.meta.url),
      'utf8',
    )
    const markers = source.slice(
      source.indexOf('const METADATA_TYPE_MARKERS = ['),
      source.indexOf('const METADATA_MARKER_BUFS'),
    )
    expect(markers).toContain('"type":"archived"')
  })

  /** A session nobody archived must not appear archived. */
  test('an untouched session has no archive flag', async () => {
    const path = getTranscriptPathForSession(sessionId)
    await recordTranscript([createUserMessage({ content: 'hello' })])
    await flushCurrentTranscriptDurably()

    const { archived } = await loadTranscriptFile(path)
    expect(archived.get(sessionId)).toBeUndefined()
  })
})

describe('session storage', () => {
  const originalSessionId = getSessionId()
  const originalProjectDir = getSessionProjectDir()
  const originalTestPersistence = process.env.TEST_ENABLE_SESSION_PERSISTENCE

  let tempDir: string
  let sessionId: string

  beforeEach(async () => {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    await releaseActiveTranscriptLease()
    resetProjectForTesting()
    tempDir = mkdtempSync(join(tmpdir(), 'session-storage-'))
    sessionId = randomUUID()
    switchSession(asSessionId(sessionId), tempDir)
  })

  test('worker usage reaches a queued observable copy without overwriting its expanded input', async () => {
    const { recordSidechainTranscript, trackWorkerTranscriptBlock } = await import('./sessionStorage.js')
    const owner = asAgentId('owner')
    const block = createAssistantMessage({ content: [
      { type: 'tool_use', name: 'SendMessage', id: 'send', input: { to: 'lead', message: 'done' } },
    ] })
    block.message.stop_reason = null
    const finish = trackWorkerTranscriptBlock(owner, block)
    const observable = structuredClone(block)
    const call = observable.message.content[0]!
    if (call.type !== 'tool_use') throw new Error('Missing assistant call')
    call.input = { to: 'lead', message: 'done', type: 'message', recipient: 'lead', content: 'done' }
    await recordSidechainTranscript([observable], owner)
    block.message.stop_reason = 'tool_use'
    block.message.usage = { ...block.message.usage!, output_tokens: 17 }
    finish()
    await flushSessionStorage()
    const replay = await loadTranscriptFile(getAgentTranscriptPath(owner))
    expect(replay.messages.get(block.uuid as UUID)).toMatchObject({ message: {
      stop_reason: 'tool_use', usage: { output_tokens: 17 }, content: [call],
    } })
    expect(observable.message.stop_reason).toBeNull()
  })

  test('late worker metadata follows the original worker only, even when a fork copies the block', async () => {
    const { recordSidechainTranscript, trackWorkerTranscriptBlock } = await import('./sessionStorage.js')
    const owner = asAgentId('owner')
    const fork = asAgentId('fork')
    const block = createAssistantMessage({ content: 'partial response' })
    block.message.stop_reason = null
    const finish = trackWorkerTranscriptBlock(owner, block)
    await recordSidechainTranscript([block], owner)
    await recordSidechainTranscript([block], fork)
    await flushSessionStorage()
    block.message.stop_reason = 'end_turn'
    finish()
    finish()
    await flushSessionStorage()
    const stops = async (agent: typeof owner) => (await Bun.file(getAgentTranscriptPath(agent)).text())
      .trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.uuid === block.uuid).map(row => row.message.stop_reason)
    expect(await stops(owner)).toEqual([null, 'end_turn'])
    expect(await stops(fork)).toEqual([null])
  })

  test('fresh rows use the running build while copied history keeps source provenance', async () => {
    const macroState = globalThis as typeof globalThis & {
      MACRO?: { VERSION: string }
    }
    const originalMacro = macroState.MACRO
    delete macroState.MACRO
    resetProjectForTesting()
    const beforeRuntimeInitialization = createUserMessage({
      content: 'before-runtime-initialization',
    })
    await recordTranscript([beforeRuntimeInitialization])

    macroState.MACRO = {
      VERSION: '2.1.87-desktop.shacccccccc-dirty',
    }

    try {
      const fresh = createUserMessage({ content: 'fresh' })
      const copiedWithSource = {
        ...createUserMessage({ content: 'copied-source' }),
        cwd: '/source/project',
        sessionId: 'source-session',
        userType: 'external',
        version: '2.1.86-desktop.shaaaaaaaaa',
      }
      const copiedGeneric = {
        ...createUserMessage({ content: 'copied-generic' }),
        cwd: '/source/project',
        sessionId: 'source-session',
        userType: 'external',
        version: '2.1.87-dev',
      }
      const copiedUnknown = {
        ...createUserMessage({ content: 'copied-unknown' }),
        cwd: '/source/project',
        sessionId: 'source-session',
        userType: 'external',
        version: 'unknown',
      }
      const copiedWithoutVersion = {
        ...createUserMessage({ content: 'copied-without-version' }),
        cwd: '/source/project',
        sessionId: 'source-session',
        userType: 'external',
      }

      await recordTranscript([
        fresh,
        copiedWithSource,
        copiedGeneric,
        copiedUnknown,
        copiedWithoutVersion,
      ])
      recordCodexStreamSurface({
        transport: 'http',
        transport_path: 'http',
        conversation_id_prefix: null,
        account_id_prefix: null,
        model: 'gpt-5.6-sol',
        raw_event_count: 0,
        raw_event_types: {},
        had_visible_output: false,
        had_tool_calls: false,
        completed: true,
      })
      await flushCurrentTranscriptDurably()

      const rows = readFileSync(
        getTranscriptPathForSession(sessionId),
        'utf8',
      )
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>)
      const byUuid = new Map(rows.map(row => [row.uuid, row]))

      expect(byUuid.get(beforeRuntimeInitialization.uuid)?.version).toBe(
        'unknown',
      )
      expect(byUuid.get(fresh.uuid)?.version).toBe(
        '2.1.87-desktop.shacccccccc-dirty',
      )
      expect(byUuid.get(copiedWithSource.uuid)).toMatchObject({
        version: '2.1.86-desktop.shaaaaaaaaa',
        sessionId,
      })
      expect(byUuid.get(copiedWithSource.uuid)?.cwd).not.toBe(
        '/source/project',
      )
      expect(byUuid.get(copiedGeneric.uuid)?.version).toBe('2.1.87-dev')
      expect(byUuid.get(copiedUnknown.uuid)?.version).toBe('unknown')
      expect(byUuid.get(copiedWithoutVersion.uuid)?.version).toBe('unknown')
      expect(
        rows.find(row => row.subtype === 'codex_stream_surface')?.version,
      ).toBe('2.1.87-desktop.shacccccccc-dirty')
    } finally {
      if (originalMacro === undefined) delete macroState.MACRO
      else macroState.MACRO = originalMacro
      resetProjectForTesting()
    }
  })

  afterEach(async () => {
    clearSessionMessagesCache()
    resetProjectForTesting()
    await releaseActiveTranscriptLease()
    switchSession(asSessionId(originalSessionId), originalProjectDir)
    if (originalTestPersistence === undefined) {
      delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
    } else {
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = originalTestPersistence
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('last session log normalizes legacy `agent` mode', async () => {
    const messageUuid = randomUUID()
    const timestamp = '2026-06-18T00:00:00.000Z'
    const transcript = [
      {
        type: 'mode',
        sessionId,
        mode: 'agent',
      },
      {
        type: 'user',
        uuid: messageUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp,
        message: { role: 'user', content: 'resume me' },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')

    await writeFile(getTranscriptPathForSession(sessionId), `${transcript}\n`)

    await expect(getLastSessionLog(sessionId as UUID)).resolves.toMatchObject({
      mode: 'normal',
      firstPrompt: 'resume me',
    })
    expect(readFileSync(getTranscriptPathForSession(sessionId), 'utf8')).toContain(
      '"mode":"agent"',
    )
  })

  test('last session log preserves coordinator mode', async () => {
    const messageUuid = randomUUID()
    const timestamp = '2026-06-18T00:00:00.000Z'
    const transcript = [
      { type: 'mode', sessionId, mode: 'coordinator' },
      {
        type: 'user',
        uuid: messageUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp,
        message: { role: 'user', content: 'resume coordinator' },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')

    await writeFile(getTranscriptPathForSession(sessionId), `${transcript}\n`)

    await expect(getLastSessionLog(sessionId as UUID)).resolves.toMatchObject({
      mode: 'coordinator',
    })
  })

  test('resume tip skips a trailing dangling system frame (nonce survives)', async () => {
    // Regression for the P3-8 restore blocker: the desktop sidecar writes Codex
    // `system` frames (codex_send_path / account.route.selected) with
    // parentUuid:null and a timestamp a few ms LATER than the assistant turn they
    // follow. A tip-selection that only excludes sidechains picks that lone system
    // leaf, so buildConversationChain returns just it and the resumed session loses
    // all prior context. getLastSessionLog must pick the user/assistant tip.
    const userUuid = randomUUID()
    const assistantUuid = randomUUID()
    const transcript = [
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-06T00:00:00.000Z',
        message: { role: 'user', content: 'The magic word is NONCE-XYZ.' },
      },
      {
        type: 'assistant',
        uuid: assistantUuid,
        parentUuid: userUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-06T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Acknowledged: NONCE-XYZ.' }],
        },
      },
      // The trap: a dangling system leaf, no parent, timestamp AFTER the assistant.
      {
        type: 'system',
        subtype: 'codex_send_path',
        uuid: randomUUID(),
        parentUuid: null,
        isSidechain: false,
        sessionId: null,
        timestamp: '2026-07-06T00:00:01.100Z',
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')

    await writeFile(getTranscriptPathForSession(sessionId), `${transcript}\n`)

    const log = await getLastSessionLog(sessionId as UUID)
    expect(log).not.toBeNull()
    // Tip is the user/assistant turn, not the lone system frame.
    expect(log!.firstPrompt).toBe('The magic word is NONCE-XYZ.')
    expect(JSON.stringify(log!.messages)).toContain('Acknowledged: NONCE-XYZ.')
  })

  test('active tip survives restart until a branched turn is appended', async () => {
    const firstUser = createUserMessage({
      content: 'first prompt',
      uuid: randomUUID(),
    })
    const firstAssistant: AssistantMessage = {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-08-24T00:00:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'first answer' }],
      },
    }
    const discardedUser = createUserMessage({
      content: 'discarded prompt',
      uuid: randomUUID(),
    })
    const discardedAssistant: AssistantMessage = {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-08-24T00:00:03.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'discarded answer' }],
      },
    }

    await recordTranscript([
      firstUser,
      firstAssistant,
      discardedUser,
      discardedAssistant,
    ])
    await markActiveConversationTip(firstAssistant.uuid as UUID)
    resetProjectForTesting()
    clearSessionMessagesCache()

    const rewound = await getLastSessionLog(sessionId as UUID)
    expect(rewound?.messages.map(message => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ])
    const explicitPath = await loadTranscriptFromFile(
      getTranscriptPathForSession(sessionId),
    )
    expect(explicitPath.messages.map(message => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ])

    const branchedUser = createUserMessage({
      content: 'replacement prompt',
      uuid: randomUUID(),
    })
    const branchedAssistant: AssistantMessage = {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-08-24T00:00:05.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'replacement answer' }],
      },
    }
    await recordTranscript([
      firstUser,
      firstAssistant,
      branchedUser,
      branchedAssistant,
    ])
    await flushSessionStorage()
    resetProjectForTesting()
    clearSessionMessagesCache()

    const resumedBranch = await getLastSessionLog(sessionId as UUID)
    expect(resumedBranch?.messages.map(message => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
      branchedUser.uuid,
      branchedAssistant.uuid,
    ])
  })

  // The real sidecar screen owns provider delivery. This reader case isolates
  // the branch-selection regression and retains coverage of legacy metadata.
  test.each(['summarized', 'preserved', 'legacy-preserved'] as const)('active tip follows a compact continuation with a %s tip', async mode => {
    const retained = randomUUID()
    const replacement = randomUUID()
    const boundary = randomUUID()
    const summary = randomUUID()
    const later = randomUUID()
    const snapshot = randomUUID()
    const scriptOutcome = randomUUID()
    const pendingScript = randomUUID()
    const oversized = randomUUID()
    const invalidCellId = randomUUID()
    const discardedPrompt = randomUUID()
    const discardedOutcome = randomUUID()
    const common = {
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      userType: 'external',
      version: 'test',
    }
    const entries = [
      { ...common, type: 'user', uuid: retained, parentUuid: null, timestamp: '2026-09-12T00:00:00.000Z', message: { role: 'user', content: 'retained' } },
      { type: 'active-conversation-tip', sessionId, tipUuid: retained },
      { ...common, type: 'user', uuid: replacement, parentUuid: retained, timestamp: '2026-09-12T00:00:01.000Z', message: { role: 'user', content: 'replacement' } },
      { type: 'active-conversation-tip', sessionId, tipUuid: replacement },
      { ...common, type: 'system', subtype: 'compact_boundary', uuid: boundary, parentUuid: null, logicalParentUuid: mode === 'summarized' ? replacement : retained, timestamp: '2026-09-12T00:00:02.000Z', content: 'Conversation compacted', level: 'info', isMeta: false, compactMetadata: { trigger: 'manual', preTokens: 200000,
        ...(mode === 'preserved' ? { preservedMessages: { anchorUuid: summary, durableUuids: [replacement] } } : {}),
        ...(mode === 'legacy-preserved' ? { preservedSegment: { anchorUuid: summary, headUuid: replacement, tailUuid: replacement } } : {}),
      } },
      { ...common, type: 'user', uuid: summary, parentUuid: boundary, timestamp: '2026-09-12T00:00:03.000Z', isCompactSummary: true, message: { role: 'user', content: 'summary' } },
      { ...common, type: 'user', uuid: later, parentUuid: summary, timestamp: '2026-09-12T00:00:04.000Z', message: { role: 'user', content: 'post-compaction' } },
      { ...common, type: 'attachment', uuid: snapshot, parentUuid: later, timestamp: '2026-09-12T00:00:05.000Z', attachment: { type: 'task_reminder', content: [], itemCount: 0, compactState: { scope: sessionId, text: 'Unfinished tracked work at compaction.' } } },
      { ...common, type: 'attachment', uuid: scriptOutcome, parentUuid: later, timestamp: '2026-09-12T00:00:06.000Z', attachment: { type: 'script_outcomes', receipts: [{ cellId: 'retained-cell', text: 'Retained Script outcome.' }], omitted: 0 } },
      { ...common, type: 'attachment', uuid: pendingScript, parentUuid: scriptOutcome, timestamp: '2026-09-12T00:00:06.500Z', attachment: { type: 'script_outcomes', receipts: [], omitted: 0,
        pending: [{ cellId: 'pending-cell', taskId: 'task-1', generation: randomUUID(), source: randomUUID(), paths: [], calls: [], omitted: 0 }] } },
      { ...common, type: 'attachment', uuid: oversized, parentUuid: snapshot, timestamp: '2026-09-12T00:00:07.000Z', attachment: { type: 'script_outcomes', receipts: [{ cellId: 'oversized-cell', text: 'x'.repeat(16_385) }], omitted: 0 } },
      { ...common, type: 'attachment', uuid: invalidCellId, parentUuid: snapshot, timestamp: '2026-09-12T00:00:07.500Z', attachment: { type: 'script_outcomes', receipts: [{ cellId: 'x'.repeat(129), text: 'Outcome with an invalid cell identity.' }], omitted: 0 } },
      { ...common, type: 'user', uuid: discardedPrompt, parentUuid: scriptOutcome, timestamp: '2026-09-12T00:00:08.000Z', message: { role: 'user', content: 'discarded branch' } },
      { ...common, type: 'attachment', uuid: discardedOutcome, parentUuid: discardedPrompt, timestamp: '2026-09-12T00:00:09.000Z', attachment: { type: 'script_outcomes', receipts: [{ cellId: 'discarded-cell', text: 'Discarded Script outcome.' }], omitted: 0,
        pending: [{ cellId: 'discarded-pending-cell', taskId: 'task-2', generation: randomUUID(), source: randomUUID(), paths: [], calls: [], omitted: 0 }] } },
      { type: 'active-conversation-tip', sessionId, tipUuid: later },
    ]
    await writeFile(
      getTranscriptPathForSession(sessionId),
      `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
    )

    const loaded = await loadTranscriptFromFile(getTranscriptPathForSession(sessionId))
    expect(loaded.messages.map(message => message.uuid)).toEqual([
      boundary,
      summary,
      ...(mode === 'summarized' ? [] : [replacement]),
      later,
      snapshot,
      scriptOutcome,
      pendingScript,
    ])
    const logs = await loadAllLogsFromSessionFile(getTranscriptPathForSession(sessionId))
    const retainedLog = logs.find(log => log.leafUuid === later)
    expect(retainedLog?.messages.filter(message => message.uuid === scriptOutcome)).toHaveLength(1)
    const display = await loadDisplayTranscriptFromJsonlPath(
      getTranscriptPathForSession(sessionId),
      { maxMessages: 100, maxBytes: 1024 * 1024 },
    )
    expect(display.messages.map(message => message.uuid)).toContain(later)
  })

  test('null active tip follows an ordinary replacement root', async () => {
    const discardedUser = randomUUID()
    const discardedAssistant = randomUUID()
    const replacementUser = randomUUID()
    const replacementAssistant = randomUUID()
    const common = {
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      version: 'test',
    }
    const entries = [
      { ...common, type: 'user', uuid: discardedUser, parentUuid: null, userType: 'external', timestamp: '2026-09-12T00:00:00.000Z', message: { role: 'user', content: 'discarded' } },
      { ...common, type: 'assistant', uuid: discardedAssistant, parentUuid: discardedUser, timestamp: '2026-09-12T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'discarded answer' }] } },
      { type: 'active-conversation-tip', sessionId, tipUuid: null },
      { ...common, type: 'user', uuid: replacementUser, parentUuid: null, userType: 'external', timestamp: '2026-09-12T00:00:02.000Z', message: { role: 'user', content: 'replacement' } },
      { ...common, type: 'assistant', uuid: replacementAssistant, parentUuid: replacementUser, timestamp: '2026-09-12T00:00:03.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'replacement answer' }] } },
    ]
    await writeFile(
      getTranscriptPathForSession(sessionId),
      `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
    )

    const loaded = await loadTranscriptFromFile(getTranscriptPathForSession(sessionId))
    expect(loaded.messages.map(message => message.uuid)).toEqual([
      replacementUser,
      replacementAssistant,
    ])
  })

  for (const [label, discardedAssistantText] of [
    ['small transcript', 'discarded answer'],
    ['large transcript', 'x'.repeat(6 * 1024 * 1024)],
  ] as const) {
    test(`rewound continuation follows retained metadata in the ${label}`, async () => {
      const { entries, expectedUuids } = createRewindContinuationFixture(
        sessionId,
        tempDir,
        discardedAssistantText,
      )
      const path = getTranscriptPathForSession(sessionId)
      await writeFile(
        path,
        `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
      )

      const resumed = await getLastSessionLog(sessionId as UUID)
      expect(resumed?.messages.map(message => message.uuid)).toEqual(
        expectedUuids,
      )

      clearSessionMessagesCache()
      const explicitPath = await loadTranscriptFromFile(path)
      expect(explicitPath.messages.map(message => message.uuid)).toEqual(
        expectedUuids,
      )

      const display = await loadDisplayTranscriptFromJsonlPath(path, {
        maxMessages: 20,
        maxBytes: 20 * 1024 * 1024,
      })
      expect(display.messages.map(message => message.uuid)).toEqual(
        expectedUuids,
      )
    })
  }

  test('null active tip reconnects a continuation through retained metadata', async () => {
    const attachmentUuid = randomUUID()
    const discardedUserUuid = randomUUID()
    const discardedAssistantUuid = randomUUID()
    const continuationUserUuid = randomUUID()
    const continuationAssistantUuid = randomUUID()
    const base = {
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      version: 'test',
    }
    const entries = [
      {
        parentUuid: null,
        ...base,
        type: 'attachment',
        uuid: attachmentUuid,
        timestamp: '2026-08-24T05:00:00.000Z',
        attachment: { type: 'startup-hook', content: 'retained metadata' },
      },
      {
        parentUuid: attachmentUuid,
        ...base,
        type: 'user',
        uuid: discardedUserUuid,
        userType: 'external',
        timestamp: '2026-08-24T05:00:01.000Z',
        message: { role: 'user', content: 'discarded first prompt' },
      },
      {
        parentUuid: discardedUserUuid,
        ...base,
        type: 'assistant',
        uuid: discardedAssistantUuid,
        timestamp: '2026-08-24T05:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'discarded answer' }],
        },
      },
      { type: 'active-conversation-tip', sessionId, tipUuid: null },
      {
        parentUuid: attachmentUuid,
        ...base,
        type: 'user',
        uuid: continuationUserUuid,
        userType: 'external',
        timestamp: '2026-08-24T05:00:03.000Z',
        message: { role: 'user', content: 'continuation prompt' },
      },
      {
        parentUuid: continuationUserUuid,
        ...base,
        type: 'assistant',
        uuid: continuationAssistantUuid,
        timestamp: '2026-08-24T05:00:04.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'continuation answer' }],
        },
      },
    ]
    await writeFile(
      getTranscriptPathForSession(sessionId),
      `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
    )

    const resumed = await getLastSessionLog(sessionId as UUID)
    expect(resumed?.messages.map(message => message.uuid)).toEqual([
      attachmentUuid,
      continuationUserUuid,
      continuationAssistantUuid,
    ])
  })

  test('a stale writer extending the discarded suffix cannot supersede the active tip', async () => {
    const firstUser = createUserMessage({
      content: 'first prompt',
      uuid: randomUUID(),
    })
    const firstAssistant: AssistantMessage = {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-08-24T00:20:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'first answer' }],
      },
    }
    const discardedUser = createUserMessage({
      content: 'discarded prompt',
      uuid: randomUUID(),
    })
    const discardedAssistant: AssistantMessage = {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-08-24T00:20:03.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'discarded answer' }],
      },
    }
    await recordTranscript([
      firstUser,
      firstAssistant,
      discardedUser,
      discardedAssistant,
    ])
    await markActiveConversationTip(firstAssistant.uuid as UUID)

    const staleWriterPrompt = createUserMessage({
      content: 'stale writer prompt',
      uuid: randomUUID(),
    })
    await recordTranscript([
      firstUser,
      firstAssistant,
      discardedUser,
      discardedAssistant,
      staleWriterPrompt,
    ])
    await flushSessionStorage()
    resetProjectForTesting()
    clearSessionMessagesCache()

    const resumed = await getLastSessionLog(sessionId as UUID)
    expect(resumed?.messages.map(message => message.uuid)).toEqual([
      firstUser.uuid,
      firstAssistant.uuid,
    ])
  })

  test('null active tip resumes with empty retained context', async () => {
    const prompt = createUserMessage({
      content: 'only prompt',
      uuid: randomUUID(),
    })
    const answer: AssistantMessage = {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: '2026-08-24T00:10:01.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'only answer' }],
      },
    }
    await recordTranscript([prompt, answer])
    await markActiveConversationTip(null)
    resetProjectForTesting()
    clearSessionMessagesCache()

    const resumed = await getLastSessionLog(sessionId as UUID)
    expect(resumed).not.toBeNull()
    expect(resumed?.messages).toEqual([])
  })

  test('active tip selects a retained chain in a large transcript', async () => {
    const firstUserUuid = randomUUID()
    const firstAssistantUuid = randomUUID()
    const discardedUserUuid = randomUUID()
    const discardedAssistantUuid = randomUUID()
    const base = {
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      version: 'test',
    }
    const entries = [
      {
        parentUuid: null,
        ...base,
        type: 'user',
        uuid: firstUserUuid,
        userType: 'external',
        timestamp: '2026-08-24T01:00:00.000Z',
        message: { role: 'user', content: 'retained prompt' },
      },
      {
        parentUuid: firstUserUuid,
        ...base,
        type: 'assistant',
        uuid: firstAssistantUuid,
        timestamp: '2026-08-24T01:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'retained answer' }],
        },
      },
      {
        parentUuid: firstAssistantUuid,
        ...base,
        type: 'user',
        uuid: discardedUserUuid,
        userType: 'external',
        timestamp: '2026-08-24T01:00:02.000Z',
        message: { role: 'user', content: 'discarded prompt' },
      },
      {
        parentUuid: discardedUserUuid,
        ...base,
        type: 'assistant',
        uuid: discardedAssistantUuid,
        timestamp: '2026-08-24T01:00:03.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'x'.repeat(6 * 1024 * 1024) }],
        },
      },
      {
        type: 'active-conversation-tip',
        sessionId,
        tipUuid: firstAssistantUuid,
      },
    ]
    await writeFile(
      getTranscriptPathForSession(sessionId),
      `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`,
    )

    const resumed = await getLastSessionLog(sessionId as UUID)
    expect(resumed?.messages.map(message => message.uuid)).toEqual([
      firstUserUuid,
      firstAssistantUuid,
    ])
  })

  test('invalid active-tip markers fail safely to the newest main leaf', async () => {
    const userUuid = randomUUID()
    const assistantUuid = randomUUID()
    const sidechainUuid = randomUUID()
    const path = getTranscriptPathForSession(sessionId)
    const messages = [
      {
        parentUuid: null,
        isSidechain: false,
        type: 'user',
        uuid: userUuid,
        timestamp: '2026-08-24T02:00:00.000Z',
        message: { role: 'user', content: 'main prompt' },
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
      },
      {
        parentUuid: userUuid,
        isSidechain: false,
        type: 'assistant',
        uuid: assistantUuid,
        timestamp: '2026-08-24T02:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'main answer' }],
        },
        sessionId,
        cwd: tempDir,
        version: 'test',
      },
      {
        parentUuid: null,
        isSidechain: true,
        type: 'assistant',
        uuid: sidechainUuid,
        timestamp: '2026-08-24T02:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'sidechain answer' }],
        },
        sessionId,
        cwd: tempDir,
        version: 'test',
      },
    ]

    for (const marker of [
      { type: 'active-conversation-tip', sessionId, tipUuid: 'malformed' },
      { type: 'active-conversation-tip', sessionId, tipUuid: randomUUID() },
      { type: 'active-conversation-tip', sessionId, tipUuid: sidechainUuid },
    ]) {
      await writeFile(
        path,
        `${[...messages, marker]
          .map(entry => JSON.stringify(entry))
          .join('\n')}\n`,
      )
      clearSessionMessagesCache()
      const resumed = await getLastSessionLog(sessionId as UUID)
      expect(resumed?.messages.map(message => message.uuid)).toEqual([
        userUuid,
        assistantUuid,
      ])
    }
  })

  test('concurrent tombstones serialize their transcript rewrites', async () => {
    const first = randomUUID()
    const second = randomUUID()
    const surviving = randomUUID()
    const filePath = join(tempDir, 'tombstone-race.jsonl')
    writeFileSync(
      filePath,
      [first, second, surviving]
        .map(uuid => JSON.stringify({ type: 'assistant', uuid, sessionId }))
        .join('\n') + '\n',
    )
    setSessionFileForTesting(filePath)

    await Promise.all([
      removeTranscriptMessage(first as UUID),
      removeTranscriptMessage(second as UUID),
    ])

    const remaining = (await Bun.file(filePath).text())
      .trim()
      .split('\n')
      .map(line => (JSON.parse(line) as { uuid: string }).uuid)
    expect(remaining).toEqual([surviving])
  })

  test('last session log restores metadata across legacy mixed session stamps', async () => {
    const intermediateSessionId = randomUUID()
    const leafSessionId = randomUUID()
    const userUuid = randomUUID()
    const assistantUuid = randomUUID()
    const transcript = [
      { type: 'custom-title', sessionId, customTitle: 'title before login' },
      { type: 'tag', sessionId, tag: 'before-login' },
      { type: 'agent-setting', sessionId, agentSetting: 'plan' },
      { type: 'mode', sessionId, mode: 'plan' },
      {
        type: 'content-replacement',
        sessionId,
        replacements: [
          { kind: 'tool-result', toolUseId: 'before', replacement: 'old stub' },
        ],
      },
      {
        type: 'user',
        uuid: userUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T09:11:24.000Z',
        message: { role: 'user', content: 'before login' },
      },
      { type: 'custom-title', sessionId: intermediateSessionId, customTitle: 'title after login' },
      { type: 'tag', sessionId: intermediateSessionId, tag: 'after-login' },
      { type: 'mode', sessionId: intermediateSessionId, mode: 'agent' },
      {
        type: 'content-replacement',
        sessionId: intermediateSessionId,
        replacements: [
          { kind: 'tool-result', toolUseId: 'after', replacement: 'new stub' },
        ],
      },
      {
        type: 'content-replacement',
        sessionId,
        replacements: [
          { kind: 'tool-result', toolUseId: 'latest', replacement: 'latest stub' },
        ],
      },
      {
        type: 'assistant',
        uuid: assistantUuid,
        parentUuid: userUuid,
        isSidechain: false,
        sessionId: leafSessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T09:11:25.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'after login' }],
        },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')

    await writeFile(getTranscriptPathForSession(sessionId), `${transcript}\n`)

    const log = await getLastSessionLog(sessionId as UUID)
    expect(log).toMatchObject({
      customTitle: 'title after login',
      tag: 'after-login',
      agentSetting: 'plan',
      mode: 'normal',
    })
    expect(log?.contentReplacements).toEqual([
      { kind: 'tool-result', toolUseId: 'before', replacement: 'old stub' },
      { kind: 'tool-result', toolUseId: 'after', replacement: 'new stub' },
      { kind: 'tool-result', toolUseId: 'latest', replacement: 'latest stub' },
    ])
  })

  test('provider account refresh keeps the owned transcript path and record stamps stable', async () => {
    const beforeUuid = randomUUID()
    const afterUuid = randomUUID()
    const initialApiSessionId = getAPISessionId()
    const transcriptPath = getTranscriptPathForSession(sessionId)

    await recordTranscript([
      createUserMessage({ content: 'before account refresh', uuid: beforeUuid }),
    ])
    await flushSessionStorage()

    applyPostCodexAccountSwitchRefresh()
    expect(getSessionId()).toBe(sessionId)
    expect(getAPISessionId()).not.toBe(initialApiSessionId)
    expect(getTranscriptPathForSession(getSessionId())).toBe(transcriptPath)

    await recordTranscript([
      createUserMessage({ content: 'after account refresh', uuid: afterUuid }),
    ])
    await flushSessionStorage()

    const entries = (await Bun.file(transcriptPath).text())
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>)
    const writtenTurns = entries.filter(
      entry => entry.uuid === beforeUuid || entry.uuid === afterUuid,
    )
    expect(writtenTurns).toHaveLength(2)
    expect(writtenTurns.map(entry => entry.sessionId)).toEqual([
      sessionId,
      sessionId,
    ])
    expect(
      readdirSync(dirname(transcriptPath)).filter(name => name.endsWith('.jsonl')),
    ).toEqual([`${sessionId}.jsonl`])
  })

  test.each([0, 6 * 1024 * 1024])('display history crosses compact boundaries without changing the resume chain (%s archival bytes)', async archivalBytes => {
    const beforeUserUuid = randomUUID()
    const beforeAssistantUuid = randomUUID()
    const boundaryUuid = randomUUID()
    const summaryUuid = randomUUID()
    const commandUuid = randomUUID()
    const transcript = [
      {
        type: 'user',
        uuid: beforeUserUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T17:59:00.000Z',
        message: { role: 'user', content: `recognizable archival prompt${'x'.repeat(archivalBytes)}` },
      },
      {
        type: 'assistant',
        uuid: beforeAssistantUuid,
        parentUuid: beforeUserUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T17:59:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'recognizable archival response' }],
        },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        level: 'info',
        isMeta: false,
        uuid: boundaryUuid,
        parentUuid: null,
        logicalParentUuid: beforeAssistantUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T18:00:16.000Z',
        compactMetadata: { trigger: 'manual', preTokens: 316_672 },
      },
      {
        type: 'user',
        uuid: summaryUuid,
        parentUuid: boundaryUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T18:00:17.000Z',
        isCompactSummary: true,
        message: { role: 'user', content: 'compact model summary' },
      },
      {
        type: 'user',
        uuid: commandUuid,
        parentUuid: summaryUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T18:00:18.000Z',
        message: { role: 'user', content: '<command-name>/compact</command-name>' },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${transcript}\n`)

    const resume = await getLastSessionLog(sessionId as UUID)
    expect(JSON.stringify(resume?.messages)).not.toContain(
      'recognizable archival prompt',
    )

    const display = await loadDisplayTranscriptFromJsonlPath(path, {
      maxMessages: 100,
      maxBytes: 20 * 1024 * 1024,
    })
    expect(display.truncated).toBe(false)
    expect(display.messages.map(message => message.uuid)).toEqual([
      beforeUserUuid,
      beforeAssistantUuid,
      boundaryUuid,
      summaryUuid,
      commandUuid,
    ])
  })

  test.each([0, 6 * 1024 * 1024])('display history keeps preserved segments once and places them after the compact seam (%s preserved bytes)', async preservedBytes => {
    const archivalUuid = randomUUID()
    const preservedHeadUuid = randomUUID()
    const preservedTailUuid = randomUUID()
    const boundaryUuid = randomUUID()
    const summaryUuid = randomUUID()
    const postCompactUuid = randomUUID()
    const transcript = [
      {
        type: 'user',
        uuid: archivalUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T17:59:00.000Z',
        message: { role: 'user', content: 'archival prefix' },
      },
      {
        type: 'user',
        uuid: preservedHeadUuid,
        parentUuid: archivalUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T17:59:01.000Z',
        message: { role: 'user', content: `preserved head${'p'.repeat(preservedBytes)}` },
      },
      {
        type: 'assistant',
        uuid: preservedTailUuid,
        parentUuid: preservedHeadUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T17:59:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'preserved tail' }],
        },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        level: 'info',
        isMeta: false,
        uuid: boundaryUuid,
        parentUuid: null,
        logicalParentUuid: preservedTailUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T18:00:16.000Z',
        compactMetadata: {
          trigger: 'auto',
          preTokens: 180_000,
          preservedSegment: {
            headUuid: preservedHeadUuid,
            anchorUuid: summaryUuid,
            tailUuid: preservedTailUuid,
          },
        },
      },
      {
        type: 'user',
        uuid: summaryUuid,
        parentUuid: boundaryUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T18:00:17.000Z',
        isCompactSummary: true,
        message: { role: 'user', content: 'compact model summary' },
      },
      {
        type: 'user',
        uuid: postCompactUuid,
        parentUuid: preservedTailUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T18:00:18.000Z',
        message: { role: 'user', content: 'post compact turn' },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${transcript}\n`)

    const resume = await getLastSessionLog(sessionId as UUID)
    expect(resume?.messages.map(message => message.uuid)).toEqual([
      boundaryUuid,
      summaryUuid,
      preservedHeadUuid,
      preservedTailUuid,
      postCompactUuid,
    ])

    const display = await loadDisplayTranscriptFromJsonlPath(path, {
      maxMessages: 100,
      maxBytes: 20 * 1024 * 1024,
    })
    expect(display.truncated).toBe(false)
    expect(display.messages.map(message => message.uuid)).toEqual([
      archivalUuid,
      boundaryUuid,
      summaryUuid,
      preservedHeadUuid,
      preservedTailUuid,
      postCompactUuid,
    ])
  })

  test('explicit preserved-message membership relinks without a legacy segment', async () => {
    const archivalUuid = randomUUID()
    const preservedHeadUuid = randomUUID()
    const preservedTailUuid = randomUUID()
    const boundaryUuid = randomUUID()
    const summaryUuid = randomUUID()
    const postCompactUuid = randomUUID()
    const base = {
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      version: 'test',
    }
    const transcript = [
      {
        ...base,
        type: 'user',
        uuid: archivalUuid,
        parentUuid: null,
        userType: 'external',
        timestamp: '2026-08-12T09:00:00.000Z',
        message: { role: 'user', content: 'archival prefix' },
      },
      {
        ...base,
        type: 'user',
        uuid: preservedHeadUuid,
        parentUuid: archivalUuid,
        userType: 'external',
        timestamp: '2026-08-12T09:00:01.000Z',
        message: { role: 'user', content: 'preserved head' },
      },
      {
        ...base,
        type: 'assistant',
        uuid: preservedTailUuid,
        parentUuid: preservedHeadUuid,
        timestamp: '2026-08-12T09:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'preserved tail' }],
        },
      },
      {
        ...base,
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        level: 'info',
        isMeta: false,
        uuid: boundaryUuid,
        parentUuid: null,
        logicalParentUuid: preservedTailUuid,
        timestamp: '2026-08-12T09:00:03.000Z',
        // No preservedSegment: only the explicit membership written by
        // annotateBoundaryWithPreservedSegment for new compactions.
        compactMetadata: {
          trigger: 'auto',
          preTokens: 180_000,
          preservedMessages: {
            anchorUuid: summaryUuid,
            durableUuids: [preservedHeadUuid, preservedTailUuid],
          },
        },
      },
      {
        ...base,
        type: 'user',
        uuid: summaryUuid,
        parentUuid: boundaryUuid,
        userType: 'external',
        timestamp: '2026-08-12T09:00:04.000Z',
        isCompactSummary: true,
        message: { role: 'user', content: 'compact model summary' },
      },
      {
        ...base,
        type: 'user',
        uuid: postCompactUuid,
        parentUuid: preservedTailUuid,
        userType: 'external',
        timestamp: '2026-08-12T09:00:05.000Z',
        message: { role: 'user', content: 'post compact turn' },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${transcript}\n`)

    const resume = await getLastSessionLog(sessionId as UUID)
    expect(resume?.messages.map(message => message.uuid)).toEqual([
      boundaryUuid,
      summaryUuid,
      preservedHeadUuid,
      preservedTailUuid,
      postCompactUuid,
    ])
    // The summarized prefix is still pruned from the resume chain.
    expect(resume?.messages.map(message => message.uuid)).not.toContain(
      archivalUuid,
    )
  })

  test('writer and boundary metadata agree on build-specific REPL preservation', async () => {
    const { annotateBoundaryWithPreservedSegment } = await import(
      '../services/compact/compact.js'
    )
    const { createCompactBoundaryMessage } = await import('./messages.js')
    const archival = createUserMessage({
      content: 'archival prefix',
      uuid: '10000000-0000-4000-8000-000000000001',
    })
    const replOnly = {
      type: 'assistant',
      uuid: '20000000-0000-4000-8000-000000000002',
      timestamp: '2026-08-13T09:00:01.000Z',
      message: {
        id: 'repl-only-message',
        model: 'gpt-5.6-terra',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'repl-only-tool-use',
            name: 'REPL',
            input: { code: '1 + 1' },
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
        stop_reason: 'tool_use',
        stop_sequence: null,
      },
    } as AssistantMessage
    const durable = createUserMessage({
      content: 'preserved durable turn',
      uuid: '30000000-0000-4000-8000-000000000003',
    })
    const originalMessages = [archival, replOnly, durable]
    await recordTranscript(
      originalMessages,
      undefined,
      undefined,
      originalMessages,
    )

    const summary = createUserMessage({
      content: 'compact model summary',
      uuid: '40000000-0000-4000-8000-000000000004',
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
    })
    const rawBoundary = createCompactBoundaryMessage(
      'auto',
      180_000,
      durable.uuid,
    )
    const boundary = annotateBoundaryWithPreservedSegment(
      rawBoundary,
      summary.uuid,
      [replOnly, durable],
      originalMessages,
    )
    const preservesRepl = feature('CODE_MODE') ? true : false
    expect(boundary.compactMetadata.preservedMessages).toEqual(preservesRepl ? {
      anchorUuid: summary.uuid,
      durableUuids: [replOnly.uuid, durable.uuid],
    } : {
      anchorUuid: summary.uuid,
      durableUuids: [durable.uuid],
      liveUuids: [replOnly.uuid, durable.uuid],
    })

    const compactedMessages = [boundary, summary, replOnly, durable]
    await recordTranscript(
      compactedMessages,
      undefined,
      undefined,
      compactedMessages,
    )
    await flushCurrentTranscriptDurably()
    clearSessionMessagesCache()

    const resume = await getLastSessionLog(sessionId as UUID)
    expect(resume?.messages.map(message => message.uuid)).toEqual([
      boundary.uuid,
      summary.uuid,
      ...(preservesRepl ? [replOnly.uuid] : []),
      durable.uuid,
    ])
    expect(resume?.messages.map(message => message.uuid)).not.toContain(
      archival.uuid,
    )
    expect(resume?.messages.some(message => message.uuid === replOnly.uuid)).toBe(preservesRepl)
  })

  test('display history retains summarized rows around a prefix-preserved compact seam', async () => {
    const preservedUuid = randomUUID()
    const summarizedUuid = randomUUID()
    const boundaryUuid = randomUUID()
    const summaryUuid = randomUUID()
    const postCompactUuid = randomUUID()
    const transcript = [
      {
        type: 'user',
        uuid: preservedUuid,
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T17:58:00.000Z',
        message: { role: 'user', content: 'prefix retained by the model' },
      },
      {
        type: 'assistant',
        uuid: summarizedUuid,
        parentUuid: preservedUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T17:58:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'row summarized by compaction' }],
        },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        level: 'info',
        isMeta: false,
        uuid: boundaryUuid,
        parentUuid: null,
        logicalParentUuid: summarizedUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        version: 'test',
        timestamp: '2026-07-31T18:00:16.000Z',
        compactMetadata: {
          trigger: 'manual',
          preTokens: 180_000,
          preservedSegment: {
            headUuid: preservedUuid,
            anchorUuid: boundaryUuid,
            tailUuid: preservedUuid,
          },
        },
      },
      {
        type: 'user',
        uuid: summaryUuid,
        parentUuid: boundaryUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T18:00:17.000Z',
        isCompactSummary: true,
        message: { role: 'user', content: 'summary after retained prefix' },
      },
      {
        type: 'user',
        uuid: postCompactUuid,
        parentUuid: summaryUuid,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: '2026-07-31T18:00:18.000Z',
        message: { role: 'user', content: 'post compact turn' },
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${transcript}\n`)

    const display = await loadDisplayTranscriptFromJsonlPath(path, {
      maxMessages: 100,
      maxBytes: 1024 * 1024,
    })
    expect(display.truncated).toBe(false)
    expect(display.messages.map(message => message.uuid)).toEqual([
      summarizedUuid,
      boundaryUuid,
      preservedUuid,
      summaryUuid,
      postCompactUuid,
    ])
    expect(new Set(display.messages.map(message => message.uuid)).size).toBe(
      display.messages.length,
    )
  })

  test('display history keeps a newest contiguous tail when message-capped', async () => {
    const uuids = Array.from({ length: 5 }, () => randomUUID())
    const transcript = uuids
      .map((uuid, index) =>
        JSON.stringify({
          type: 'user',
          uuid,
          parentUuid: index === 0 ? null : uuids[index - 1],
          isSidechain: false,
          sessionId,
          cwd: tempDir,
          userType: 'external',
          version: 'test',
          timestamp: `2026-07-31T18:00:0${index}.000Z`,
          message: { role: 'user', content: `message ${index}` },
        }),
      )
      .join('\n')
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${transcript}\n`)

    const display = await loadDisplayTranscriptFromJsonlPath(path, {
      maxMessages: 2,
      maxBytes: 1024 * 1024,
    })
    expect(display.truncated).toBe(true)
    expect(display.messages.map(message => message.uuid)).toEqual(uuids.slice(-2))
  })

  test('display history bounds the JSONL read and announces a missing predecessor', async () => {
    const uuids = Array.from({ length: 5 }, () => randomUUID())
    const lines = uuids.map((uuid, index) =>
      JSON.stringify({
        type: 'user',
        uuid,
        parentUuid: index === 0 ? null : uuids[index - 1],
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: `2026-07-31T18:01:0${index}.000Z`,
        message: { role: 'user', content: `bounded message ${index}` },
      }),
    )
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${lines.join('\n')}\n`)
    const newestTwoBytes = Buffer.byteLength(`${lines.slice(-2).join('\n')}\n`)

    const display = await loadDisplayTranscriptFromJsonlPath(path, {
      maxMessages: 100,
      maxBytes: newestTwoBytes + 5,
    })
    expect(display.truncated).toBe(true)
    expect(display.messages.map(message => message.uuid)).toEqual(uuids.slice(-2))
  })

  test('display history retains the first complete record at an exact byte boundary', async () => {
    const uuids = Array.from({ length: 3 }, () => randomUUID())
    const lines = uuids.map((uuid, index) =>
      JSON.stringify({
        type: 'user',
        uuid,
        parentUuid: index === 0 ? null : uuids[index - 1],
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: `2026-07-31T18:02:0${index}.000Z`,
        message: { role: 'user', content: `aligned message ${index}` },
      }),
    )
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${lines.join('\n')}\n`)

    const display = await loadDisplayTranscriptFromJsonlPath(path, {
      maxMessages: 100,
      maxBytes: Buffer.byteLength(`${lines.slice(-2).join('\n')}\n`),
    })

    expect(display.truncated).toBe(true)
    expect(display.messages.map(message => message.uuid)).toEqual(uuids.slice(-2))
  })

  test('enriched modified tracks last in-file timestamp, not drifted mtime', async () => {
    const lastMessageTs = '2026-06-20T11:53:25.000Z'
    // file-history-snapshot is written during the turn and carries a nested
    // timestamp (FileHistorySnapshot.timestamp). It is the last *timestamped*
    // entry here, so enrichment adopts it — minutes from the message, unlike
    // mtime which the bug let drift by days. This mirrors real JSONL: the
    // extractor is a flat scan, so the nested timestamp is what it finds.
    const snapshotTs = '2026-06-20T11:55:00.000Z'
    const transcript = [
      {
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        userType: 'external',
        version: 'test',
        timestamp: lastMessageTs,
        message: { role: 'user', content: 'do the thing' },
      },
      // last-prompt carries no timestamp — must not be the source.
      { type: 'last-prompt', lastPrompt: 'do the thing' },
      {
        type: 'file-history-snapshot',
        messageId: randomUUID(),
        snapshot: { trackedFileBackups: {}, timestamp: snapshotTs },
        isSnapshotUpdate: false,
      },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n')

    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${transcript}\n`)
    // Simulate mtime drift: a metadata rewrite bumps mtime days past the last
    // activity (the bug this guards against would surface this as the time).
    const driftedMtime = new Date('2026-06-23T05:53:00.000Z')
    utimesSync(path, driftedMtime, driftedMtime)

    const lite = await getSessionFilesLite(tempDir)
    expect(lite).toHaveLength(1)
    // Lite (stat-only) still reflects mtime until enriched.
    expect(lite[0]!.modified.toISOString()).toBe(driftedMtime.toISOString())

    const { logs } = await enrichLogs(lite, 0, 1)
    expect(logs).toHaveLength(1)
    // After enrichment, modified is the last in-file timestamp (snapshotTs here),
    // never the drifted mtime — the days-off value can no longer leak through.
    expect(logs[0]!.modified.toISOString()).toBe(snapshotTs)
    expect(logs[0]!.modified.getTime()).toBeLessThan(driftedMtime.getTime())
  })

  test.each([false, true])('catalog display metadata ignores tool summaries (recorded metadata: %s)', async recorded => {
    const transcript = [
      {
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        isSidechain: false,
        sessionId,
        cwd: tempDir,
        message: { role: 'user', content: 'Help deploy the shop app' },
      },
      ...(recorded ? [
        { type: 'custom-title', sessionId, customTitle: 'Shop deployment' },
        { type: 'summary', leafUuid: randomUUID(), summary: 'Real session summary' },
        { type: 'last-prompt', sessionId, lastPrompt: 'What hosting is free?' },
      ] : []),
      {
        type: 'user',
        sessionId,
        toolUseResult: {
          summary: 'You can run a Gin server on Vercel. '.repeat(100),
          customTitle: 'Tool title',
          aiTitle: 'Tool AI title',
          lastPrompt: 'Tool prompt',
          nested: { type: 'summary', summary: 'Nested tool summary' },
        },
      },
    ].map(entry => JSON.stringify(entry)).join('\n')
    await writeFile(getTranscriptPathForSession(sessionId), `${transcript}\n`)

    const { logs } = await enrichLogs(await getSessionFilesLite(tempDir), 0, 1)
    expect(logs).toHaveLength(1)
    expect(logs[0]?.customTitle).toBe(recorded ? 'Shop deployment' : undefined)
    expect(logs[0]?.summary).toBe(recorded ? 'Real session summary' : undefined)
    expect(logs[0]?.firstPrompt).toBe(recorded ? 'What hosting is free?' : 'Help deploy the shop app')
  })

  test('catalog metadata preserves separate head and tail fields from a large transcript', async () => {
    const cwd = '/tmp/โครงการ'
    const firstPrompt = 'Check the deployment'
    const customTitle = 'Notes "one" \ud800'
    const transcript = [
      { type: 'user', sessionId, cwd, sessionBinding: { kind: 'project' },
        message: { role: 'user', content: firstPrompt } },
      { type: 'assistant', sessionId, message: { role: 'assistant', content: 'x'.repeat(160 * 1024) } },
      { type: 'custom-title', sessionId, customTitle },
      { type: 'tag', sessionId, tag: 'release', gitBranch: 'feature/test' },
    ].map(entry => JSON.stringify(entry)).join('\n')
    await writeFile(getTranscriptPathForSession(sessionId), transcript + '\n')

    const { logs } = await enrichLogs(await getSessionFilesLite(tempDir), 0, 1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({
      firstPrompt, customTitle, projectPath: cwd, sessionBinding: { kind: 'project' },
      tag: 'release', gitBranch: 'feature/test',
    })
  })

  test('enrichment retains the transcript entrypoint for catalog eligibility', async () => {
    const transcript = {
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      isSidechain: false,
      sessionId,
      cwd: tempDir,
      userType: 'external',
      entrypoint: 'sdk-cli',
      version: 'test',
      timestamp: '2026-08-26T13:17:28.345Z',
      message: { role: 'user', content: 'generate an image' },
    }
    const path = getTranscriptPathForSession(sessionId)
    await writeFile(path, `${JSON.stringify(transcript)}\n`)

    const { logs } = await enrichLogs(await getSessionFilesLite(tempDir), 0, 1)
    expect(logs).toHaveLength(1)
    expect(logs[0]?.entrypoint).toBe('sdk-cli')
  })

  test('catalog enrichment skips unreadable move records without weakening resume or preview guards', async () => {
    const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    const configHome = join(tempDir, 'catalog-config')
    const invalidSessionId = randomUUID()
    const relocationDir = join(configHome, 'session-relocations')
    mkdirSync(relocationDir, { recursive: true })
    process.env.CLAUDE_CONFIG_DIR = configHome
    try {
      const paths = [invalidSessionId, sessionId].map(id => join(tempDir, `${id}.jsonl`))
      for (const [index, path] of paths.entries()) {
        await writeFile(path, `${JSON.stringify({
          type: 'user',
          uuid: randomUUID(),
          parentUuid: null,
          isSidechain: false,
          sessionId: index === 0 ? invalidSessionId : sessionId,
          cwd: tempDir,
          timestamp: '2026-10-05T00:00:00.000Z',
          message: { role: 'user', content: 'preserve this conversation' },
        })}\n`)
      }
      const lite = await getSessionFilesLite(tempDir)
      const ordered = [invalidSessionId, sessionId].map(id =>
        lite.find(log => log.sessionId === id)!,
      )
      const original = {
        cwd: tempDir,
        binding: { kind: 'managed', storageRootId: randomUUID(), storageId: randomUUID() },
      }
      const withoutControls = {
        version: 1,
        engineSessionId: invalidSessionId,
        appSessionId: randomUUID(),
        phase: 'complete',
        original,
        source: original,
        target: { cwd: join(tempDir, 'target'), binding: { kind: 'project' } },
        backup: join(configHome, 'backup'),
        movedAt: Date.now(),
      }
      const recordPath = join(relocationDir, `${invalidSessionId}.json`)
      for (const text of [JSON.stringify(withoutControls), '{']) {
        writeFileSync(recordPath, text)
        await expect(enrichLogs(ordered, 0, 1)).rejects.toThrow()
        expect(() => assertSessionNotMoving(invalidSessionId)).toThrow()
        const result = await enrichLogs(ordered, 0, 1, { skipUnreadableRelocations: true })
        expect(result.logs.map(log => log.sessionId)).toEqual([sessionId])
        expect(result.nextIndex).toBe(2)
        expect(readFileSync(recordPath, 'utf8')).toBe(text)
        expect(readFileSync(paths[0]!, 'utf8')).toContain('preserve this conversation')
      }
      writeFileSync(recordPath, JSON.stringify({
        ...withoutControls, controls: { mode: 'default' }, phase: 'moving',
      }))
      await expect(enrichLogs(ordered, 0, 1, { skipUnreadableRelocations: true }))
        .rejects.toThrow('Conversation move is incomplete')
    } finally {
      if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    }
  })

  test('lite catalog retains the session binding after a large first message', async () => {
    const originalBinding = process.env.CATCODE_SESSION_BINDING_JSON
    const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    const binding = {
      kind: 'managed',
      storageRootId: randomUUID(),
      storageId: randomUUID(),
    } as const

    try {
      process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'config')
      process.env.CATCODE_SESSION_BINDING_JSON = JSON.stringify(binding)
      const copiedMessage = {
        ...createUserMessage({ content: 'x'.repeat(70 * 1024) }),
        sessionBinding: { kind: 'project' as const },
      }
      await recordTranscript([copiedMessage])
      await flushCurrentTranscriptDurably()

      const lite = await getSessionFilesLite(tempDir)
      const { logs } = await enrichLogs(lite, 0, lite.length)
      expect(logs).toHaveLength(1)
      expect(logs[0]?.sessionBinding).toEqual(binding)
    } finally {
      if (originalBinding === undefined) {
        delete process.env.CATCODE_SESSION_BINDING_JSON
      } else {
        process.env.CATCODE_SESSION_BINDING_JSON = originalBinding
      }
      if (originalConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = originalConfigDir
      }
    }
  })

  test('handoff durability verifies complete tool pairing on the active chain and rejects a rewound exchange', async () => {
    const priorConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'isolated-handoff-config')
    try {
    const user = createUserMessage({ content: 'jump to the workspace' })
    const assistant = {
      type: 'assistant', uuid: randomUUID(), timestamp: new Date().toISOString(),
      message: { id: randomUUID(), role: 'assistant', model: 'test',
        content: [
          { type: 'tool_use', name: 'Jump', id: 'jump-durable', input: {} },
          { type: 'tool_use', name: 'Edit', id: 'edit-skipped', input: {} },
        ], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: 'tool_use', stop_sequence: null },
    } as AssistantMessage
    const jump = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'jump-durable', content: 'accepted' }] })
    const skipped = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'edit-skipped', content: 'not executed', is_error: true }] })
    await recordTranscript([user, assistant, jump])
    await expect(verifyHandoffTranscriptDurably({ tip_uuid: jump.uuid, tool_use_id: 'jump-durable', exchange_uuids: [assistant.uuid, jump.uuid] })).rejects.toThrow('incomplete')
    await recordTranscript([user, assistant, jump, skipped])
    const expected = { tip_uuid: skipped.uuid, tool_use_id: 'jump-durable', exchange_uuids: [assistant.uuid, jump.uuid, skipped.uuid] }
    await expect(verifyHandoffTranscriptDurably(expected)).resolves.toEqual({ tip_uuid: skipped.uuid, tool_use_id: 'jump-durable' })
    await markActiveConversationTip(user.uuid as UUID)
    await expect(verifyHandoffTranscriptDurably(expected)).rejects.toThrow('no longer active')
    } finally {
      if (priorConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = priorConfigDir
    }
  })

  test('handoff durability refuses missing transcript ownership', async () => {
    delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
    await recordTranscript([createUserMessage({ content: 'not persisted' })])
    await expect(verifyHandoffTranscriptDurably({ tip_uuid: randomUUID(), tool_use_id: 'jump', exchange_uuids: [randomUUID()] })).rejects.toThrow('persisted conversation ownership')
  })

  test('durable transcript barrier requires the accepted UUID to be readable', async () => {
    const acceptedUuid = randomUUID()
    // Record through the real writer so the session takes ownership of the
    // transcript, which is what the barrier now resolves its target from.
    await recordTranscript([
      createUserMessage({ content: 'accepted', uuid: acceptedUuid }),
    ])
    await expect(flushCurrentTranscriptDurably(acceptedUuid)).resolves.toBeUndefined()
    await expect(flushCurrentTranscriptDurably(randomUUID())).rejects.toThrow(
      'UUID is not durable',
    )
  })

  test.each(['plain', 'preserved'] as const)('late receipt ownership and durability read only new rows after %s compaction', async kind => {
    const start = Date.now() - 1000
    const at = (step: number) => new Date(start + step).toISOString()
    const prompt = createUserMessage({ content: 'Archived prompt '.repeat(480_000) })
    const original = createAssistantMessage({ content: [{ type: 'tool_use', name: 'Read', id: 'original-call', input: {} }] })
    const kept = kind === 'preserved' ? [createUserMessage({ content: 'Preserved tail' })] : []
    const prior = [prompt, original, ...kept]
    prompt.timestamp = at(0)
    original.timestamp = at(1)
    if (kept[0]) kept[0].timestamp = at(2)
    await recordTranscript(prior)
    const summary = createUserMessage({ content: 'Summary', isCompactSummary: true })
    summary.timestamp = at(3)
    const rawBoundary = createCompactBoundaryMessage('manual', 100, prior.at(-1)!.uuid as UUID)
    const { annotateBoundaryWithPreservedSegment } = await import('../services/compact/compact.js')
    const boundary = annotateBoundaryWithPreservedSegment(rawBoundary, summary.uuid as UUID, kept, prior)
    await recordTranscript([boundary, summary, ...kept])
    expect(await hasCompactedToolReceiptSource(original.uuid as UUID)).toBe(true)

    const handle = await open(getTranscriptPathForSession(sessionId), 'r')
    const read = spyOn(Object.getPrototypeOf(handle) as typeof handle, 'read')
    await handle.close()
    let last = kept[0] ?? summary
    try {
      for (let index = 0; index < 4; index++) {
        const result = createUserMessage({ content: `Script receipt ${index}` })
        result.timestamp = at(4 + index)
        await recordTranscript([last, result])
        await flushCurrentTranscriptDurably(result.uuid as UUID)
        expect(await hasCompactedToolReceiptSource(original.uuid as UUID)).toBe(true)
        last = result
      }
      const reads = await Promise.all(read.mock.results.map(result => result.value as Promise<{ bytesRead: number }>))
      const bytes = reads.reduce((total, result) => total + result.bytesRead, 0)
      expect(bytes).toBeLessThan(64 * 1024)
    } finally {
      read.mockRestore()
    }

    const newer = createAssistantMessage({ content: [{ type: 'tool_use', name: 'Read', id: 'newer-call', input: {} }] })
    newer.timestamp = at(8)
    await recordTranscript([last, newer])
    expect(await hasCompactedToolReceiptSource(newer.uuid as UUID)).toBe(false)
    const secondBoundary = createCompactBoundaryMessage('manual', 200, newer.uuid as UUID)
    const secondSummary = createUserMessage({ content: 'Later summary', isCompactSummary: true })
    secondSummary.timestamp = at(9)
    await recordTranscript([secondBoundary, secondSummary])
    expect(await hasCompactedToolReceiptSource(newer.uuid as UUID)).toBe(true)
    expect(await hasCompactedToolReceiptSource(original.uuid as UUID)).toBe(true)

    await markActiveConversationTip(summary.uuid as UUID)
    expect(await hasCompactedToolReceiptSource(newer.uuid as UUID)).toBe(false)
    expect(await hasCompactedToolReceiptSource(original.uuid as UUID)).toBe(true)
    await removeTranscriptMessage(original.uuid as UUID)
    expect(await hasCompactedToolReceiptSource(original.uuid as UUID)).toBe(false)
  })

  test.each(['absent', 'invalid'] as const)('a tied leaf supersedes cached compacted ownership with a %s active marker', async marker => {
    const prompt = createUserMessage({ content: 'Start' })
    const source = createAssistantMessage({ content: [{ type: 'tool_use', name: 'Read', id: 'original-call', input: {} }] })
    source.timestamp = '2026-11-01T00:00:00.000Z'
    await recordTranscript([prompt, source])
    const boundary = createCompactBoundaryMessage('manual', 100, source.uuid as UUID)
    const summary = createUserMessage({ content: 'Summary' })
    const otherLeaf = createUserMessage({ content: 'Other branch' })
    const next = createUserMessage({ content: 'New continuation' })
    summary.timestamp = otherLeaf.timestamp = next.timestamp = '2026-11-01T00:00:01.000Z'
    await recordTranscript([boundary, summary])
    await recordTranscript([prompt, otherLeaf])
    if (marker === 'invalid') await markActiveConversationTip(randomUUID())
    expect(await hasCompactedToolReceiptSource(source.uuid as UUID)).toBe(true)
    await recordTranscript([summary, next])
    expect(await hasCompactedToolReceiptSource(source.uuid as UUID)).toBe(false)
  })

  // Under `cleanupPeriodDays: 0` / `--no-session-persistence` (and the test env)
  // no .jsonl is ever created, but the barrier derived its target from the
  // session id and opened it read-only, so a deferred continuation reaching it
  // died on a bare ENOENT with nothing explaining why. Nothing was written, so
  // there is nothing to make durable.
  test('durable transcript barrier is a no-op when no transcript is owned', async () => {
    delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
    await recordTranscript([
      createUserMessage({ content: 'suppressed', uuid: randomUUID() }),
    ])
    await flushSessionStorage()

    expect(existsSync(getTranscriptPathForSession(sessionId))).toBe(false)
    await expect(flushCurrentTranscriptDurably()).resolves.toBeUndefined()
  })

  test('deferred result persistence is exact, sanitized, and session-bound', async () => {
    await recordTranscript([
      createUserMessage({ content: 'accepted', uuid: randomUUID() }),
    ])
    const entry = {
      type: 'deferred-continuation-result' as const,
      version: 1 as const,
      sessionId,
      attemptUuid: randomUUID(),
      outcome: 'completed' as const,
      observedAt: Date.now(),
    }
    await recordDeferredContinuationResult(entry)
    await flushSessionStorage()
    expect(await Bun.file(getTranscriptPathForSession(sessionId)).text()).toContain(
      entry.attemptUuid,
    )
    await expect(
      recordDeferredContinuationResult({
        ...entry,
        rawError: 'must not persist',
      } as typeof entry),
    ).rejects.toThrow('Invalid deferred continuation result entry')
    await expect(
      recordDeferredContinuationResult({ ...entry, sessionId: randomUUID() }),
    ).rejects.toThrow('Invalid deferred continuation result entry')
  })

  describe('codex diagnostics only write to an owned transcript', () => {
    const sendPathEntry = {
      mode: 'prewarm' as const,
      prev_response_id_prefix: null,
      sent_items: 0,
      prev_sent_items: 0,
      instructions_hash: 'abc123',
      effort: 'low',
      prompt_cache_key_prefix: null,
      session_id_prefix: null,
      account_id_prefix: null,
    }
    const streamSurfaceEntry = {
      transport: 'websocket' as const,
      transport_path: 'websocket' as const,
      conversation_id_prefix: null,
      account_id_prefix: null,
      model: 'gpt-5.6-luna',
      raw_event_count: 0,
      raw_event_types: {},
      had_visible_output: false,
      had_tool_calls: false,
      completed: true,
    }

    // The landmine: both recorders resolved their target with getTranscriptPath(),
    // which derives a path from the current session id whether or not anything
    // owns it. Called before the first user message (prewarm sends do exactly
    // this) they created the file, minting an orphan transcript that surfaced in
    // /resume and the desktop sidebar.
    test('no owning session writes nothing', () => {
      // resetProjectForTesting() in beforeEach left the Project singleton unbuilt,
      // so no session has materialized or adopted a transcript.
      expect(readdirSync(tempDir)).toHaveLength(0)

      recordCodexSendPath(sendPathEntry)
      recordCodexStreamSurface(streamSurfaceEntry)

      expect(existsSync(getTranscriptPathForSession(sessionId))).toBe(false)
      expect(readdirSync(tempDir)).toHaveLength(0)
    })

    test('an owning session writes as before', async () => {
      // Materialize through the real path, not setSessionFileForTesting: the
      // first user/assistant message is what sets Project.sessionFile.
      await recordTranscript([
        createUserMessage({ content: 'real turn', uuid: randomUUID() }),
      ])
      await flushSessionStorage()

      recordCodexSendPath(sendPathEntry)
      recordCodexStreamSurface(streamSurfaceEntry)

      const text = await Bun.file(getTranscriptPathForSession(sessionId)).text()
      expect(text).toContain('"subtype":"codex_send_path"')
      expect(text).toContain('"subtype":"codex_stream_surface"')
      expect(text).toContain('abc123')
      expect(text).toContain('gpt-5.6-luna')
    })
  })

  describe('execution timing diagnostics', () => {
    test('persist closed metadata-only rows in an owned transcript', async () => {
      await recordTranscript([
        createUserMessage({ content: 'real turn', uuid: randomUUID() }),
      ])
      await flushSessionStorage()

      const identity = {
        schema_version: 1 as const,
        call_id: 'call-1',
        attempt_id: 'attempt-1',
      }
      recordModelAttemptStart({
        ...identity,
        attempt_index: 1,
        provider: 'firstParty',
        model: 'claude-sonnet-4-6',
        mode: 'streaming',
      })
      recordModelAttemptFirstText({ ...identity, duration_ms: 125 })
      recordModelAttemptEnd({
        ...identity,
        outcome: 'succeeded',
        duration_ms: 480,
      })
      recordToolExecutionStart({
        schema_version: 1,
        tool_use_id: 'tool-1',
      })
      recordToolExecutionEnd({
        schema_version: 1,
        tool_use_id: 'tool-1',
        outcome: 'failed',
        duration_ms: 37,
      })

      const rows = (await Bun.file(
        getTranscriptPathForSession(sessionId),
      ).text())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>)
      const timingRows = rows.filter(row =>
        String(row.subtype).startsWith('model_attempt_') ||
        String(row.subtype).startsWith('tool_execution_'),
      )

      expect(timingRows).toHaveLength(5)
      expect(timingRows.map(row => row.subtype)).toEqual([
        'model_attempt_start',
        'model_attempt_first_text',
        'model_attempt_end',
        'tool_execution_start',
        'tool_execution_end',
      ])
      expect(timingRows[0]).toMatchObject({
        ...identity,
        attempt_index: 1,
        provider: 'firstParty',
        model: 'claude-sonnet-4-6',
        mode: 'streaming',
        sessionId,
      })
      expect(timingRows[1]).toMatchObject({ ...identity, duration_ms: 125 })
      expect(timingRows[2]).toMatchObject({
        ...identity,
        outcome: 'succeeded',
        duration_ms: 480,
      })
      expect(timingRows[4]).toMatchObject({
        schema_version: 1,
        tool_use_id: 'tool-1',
        outcome: 'failed',
        duration_ms: 37,
      })
      expect(JSON.stringify(timingRows)).not.toContain('real turn')
    })
  })

  describe('post-turn stall diagnostics', () => {
    const stallEntry = {
      phase: 'tool_use_summary' as const,
      threshold_ms: 60_000,
      turn_count: 2,
      query_source: 'repl_main_thread',
    }

    test('an owning session records the phase', async () => {
      await recordTranscript([
        createUserMessage({ content: 'real turn', uuid: randomUUID() }),
      ])
      await flushSessionStorage()

      recordPostTurnStall(stallEntry)

      const text = await Bun.file(getTranscriptPathForSession(sessionId)).text()
      expect(text).toContain('"subtype":"post_turn_stall"')
      expect(text).toContain('"phase":"tool_use_summary"')
      expect(text).toContain('"threshold_ms":60000')
    })
  })

  describe('run facts', () => {
    const facts = {
      model: 'gpt-5.6-luna',
      permissionMode: 'auto',
      effort: 'high',
      contextWindow: 372_000,
    }

    beforeEach(() => {
      resetRunFactsDedupeForTest()
    })

    test('no owning session writes nothing', () => {
      expect(readdirSync(tempDir)).toHaveLength(0)

      recordRunFacts(facts)

      expect(existsSync(getTranscriptPathForSession(sessionId))).toBe(false)
      expect(readdirSync(tempDir)).toHaveLength(0)
    })

    test('an owning session writes all four facts as one record', async () => {
      await recordTranscript([
        createUserMessage({ content: 'real turn', uuid: randomUUID() }),
      ])
      await flushSessionStorage()

      recordRunFacts(facts)

      const text = await Bun.file(getTranscriptPathForSession(sessionId)).text()
      const line = text
        .split('\n')
        .find(l => l.includes('"subtype":"run_facts"'))
      expect(line).toBeDefined()
      // One record carries all four, which is the point: a reader takes the
      // snapshot whole instead of pairing facts from turns that never coexisted.
      const record = JSON.parse(line!)
      expect(record.model).toBe('gpt-5.6-luna')
      expect(record.permissionMode).toBe('auto')
      expect(record.effort).toBe('high')
      expect(record.contextWindow).toBe(372_000)
    })

    test('an unchanged run records once; a change records again', async () => {
      await recordTranscript([
        createUserMessage({ content: 'real turn', uuid: randomUUID() }),
      ])
      await flushSessionStorage()

      recordRunFacts(facts)
      recordRunFacts(facts)
      recordRunFacts({ ...facts, effort: 'low' })

      const text = await Bun.file(getTranscriptPathForSession(sessionId)).text()
      const written = text
        .split('\n')
        .filter(l => l.includes('"subtype":"run_facts"'))
      expect(written).toHaveLength(2)
      expect(written[1]).toContain('"effort":"low"')
    })

    test('request-route eligibility is persisted and participates in snapshot deduplication', async () => {
      await recordTranscript([createUserMessage({ content: 'real turn', uuid: randomUUID() })])
      await flushSessionStorage()
      recordRunFacts({ ...facts, cacheEstimateSupported: true })
      recordRunFacts({ ...facts, cacheEstimateSupported: true })
      recordRunFacts({ ...facts, cacheEstimateSupported: false })
      const text = await Bun.file(getTranscriptPathForSession(sessionId)).text()
      const rows = text.split('\n').filter(line => line.includes('"subtype":"run_facts"')).map(line => JSON.parse(line))
      expect(rows).toHaveLength(2)
      expect(rows.map(row => row.cacheEstimateSupported)).toEqual([true, false])
    })
  })

  describe('prompt-cache-break diagnostics only write to an owned transcript', () => {
    const agentId = asAgentId('cache-break-agent')
    // Only the fields recordPromptCacheBreak requires; values are arbitrary —
    // these tests assert where the entry lands, not what it says.
    const breakEntry = {
      querySource: 'test',
      callNumber: 2,
      prevCacheReadTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      tokenDrop: 100,
      messageCount: 2,
      ttlBucket: 'under_5m' as const,
      reason: 'CACHE-BREAK-MARKER',
      contextTruncated: false,
      staleResponseIdRetry: false,
      systemPromptChanged: false,
      toolSchemasChanged: false,
      modelChanged: false,
      fastModeChanged: false,
      cacheControlChanged: false,
      globalCacheStrategyChanged: false,
      betasChanged: false,
      autoModeChanged: false,
      overageChanged: false,
      cachedMCChanged: false,
      effortChanged: false,
      extraBodyChanged: false,
      addedToolCount: 0,
      removedToolCount: 0,
      systemCharDelta: 0,
      addedTools: [],
      removedTools: [],
      changedToolSchemas: [],
      addedBetas: [],
      removedBetas: [],
      previousModel: 'a',
      newModel: 'b',
      prevGlobalCacheStrategy: '',
      newGlobalCacheStrategy: '',
      prevEffortValue: '',
      newEffortValue: '',
    }

    afterEach(() => {
      unregisterActiveSubagent(agentId)
    })

    test('main-session branch: an owning session writes as before', async () => {
      await recordTranscript([
        createUserMessage({ content: 'real turn', uuid: randomUUID() }),
      ])
      await flushSessionStorage()

      recordPromptCacheBreak(breakEntry)

      const text = await Bun.file(getTranscriptPathForSession(sessionId)).text()
      expect(text).toContain('"subtype":"prompt_cache_break"')
      expect(text).toContain('CACHE-BREAK-MARKER')
    })

    // getAgentTranscriptPath() nests under getSessionId(), so an unowned agent
    // write minted a whole <projectDir>/<sessionId>/subagents/ tree.
    test('agent branch: an unregistered agent writes nothing', () => {
      recordPromptCacheBreak({ ...breakEntry, agentId })

      expect(existsSync(getAgentTranscriptPath(agentId))).toBe(false)
      expect(readdirSync(tempDir)).toHaveLength(0)
    })

    // LocalMainSessionTask.ts:101 links its own agent transcript and passes the
    // same agentId to the API (:125) without ever registering as a subagent.
    // Guarding on the registry alone would silently drop its diagnostics, so an
    // already-existing derived transcript is accepted too — that still cannot
    // mint an orphan, because the diagnostic never creates the file.
    test('agent branch: an unregistered agent that already owns a transcript still writes', async () => {
      const agentTranscriptPath = getAgentTranscriptPath(agentId)
      mkdirSync(dirname(agentTranscriptPath), { recursive: true })
      await writeFile(agentTranscriptPath, '')

      recordPromptCacheBreak({ ...breakEntry, agentId })

      const text = await Bun.file(agentTranscriptPath).text()
      expect(text).toContain('"subtype":"prompt_cache_break"')
    })

    test('agent branch: a live agent writes to the transcript it registered', async () => {
      const agentTranscriptPath = getAgentTranscriptPath(agentId)
      // Same shape AgentTool records at spawn and resumeAgent at resume — the
      // registered transcriptPath is the pointer, not a re-derived path.
      registerActiveSubagent(agentId, {
        startedAt: Date.now(),
        toolUseId: 'toolu_test',
        transcriptPath: agentTranscriptPath,
        agentType: 'general-purpose',
        description: 'test agent',
        sessionId,
      })

      recordPromptCacheBreak({ ...breakEntry, agentId })

      const text = await Bun.file(agentTranscriptPath).text()
      expect(text).toContain('"subtype":"prompt_cache_break"')
      expect(text).toContain('CACHE-BREAK-MARKER')
    })
  })
})

/**
 * Anything the operator types mid-turn is drained into a `queued_command`
 * attachment and IS sent to the model (attachments.ts
 * getQueuedCommandAttachments, drained in query.ts). The transcript used to
 * drop every attachment for non-ant users, and `scripts/build.ts` hard-defines
 * USER_TYPE='external', so the drop was total: a corpus sweep of 2,060
 * transcripts / 354,456 entries in ~/.cat-code/projects found zero attachment
 * entries. That means the transcript did not record what the model was
 * actually told, and a resumed prefix could not match what was cached.
 *
 * The round trip through the file is the test: the write path (isLoggableMessage
 * inside recordTranscript) and the read path (isTranscriptMessage, which already
 * admits 'attachment' into the parentUuid chain) have to agree.
 */
describe('attachment persistence', () => {
  const originalSessionId = getSessionId()
  const originalProjectDir = getSessionProjectDir()
  let tempDir: string
  let sessionId: UUID

  beforeEach(async () => {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    await releaseActiveTranscriptLease()
    resetProjectForTesting()
    tempDir = mkdtempSync(join(tmpdir(), 'attachment-persist-'))
    sessionId = randomUUID()
    switchSession(asSessionId(sessionId), tempDir)
  })

  afterEach(async () => {
    clearSessionMessagesCache()
    resetProjectForTesting()
    await releaseActiveTranscriptLease()
    switchSession(asSessionId(originalSessionId), originalProjectDir)
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('a queued command typed mid-turn survives to the transcript', async () => {
    // Built by the real producer, not a hand-written shape — the defect is
    // about what this exact path emits.
    const attachments = await getQueuedCommandAttachments([
      { value: 'also check the sidecar', mode: 'prompt', uuid: randomUUID() },
    ])
    expect(attachments).toHaveLength(1)

    await recordTranscript([
      createUserMessage({ content: 'first prompt' }),
      createAttachmentMessage(attachments[0]!),
    ])
    await flushCurrentTranscriptDurably()

    const { messages } = await loadTranscriptFile(
      getTranscriptPathForSession(sessionId),
    )
    const loaded = [...messages.values()]
    const attachment = loaded.find(m => m.type === 'attachment')
    expect(attachment).toBeDefined()
    expect(attachment).toMatchObject({
      attachment: { type: 'queued_command', prompt: 'also check the sidecar' },
    })
  })

  /**
   * hooks.ts:721 writes `content: ''` for the ordinary silent hook success on
   * purpose, so persisting those would add a row per hook per turn carrying no
   * information. Upstream drops exactly this one shape and nothing else (its
   * attachment denylist has been `new Set([])` since at least 2.1.214).
   */
  test('a silent hook_success is dropped, one with output is kept', async () => {
    const base = {
      type: 'hook_success' as const,
      hookName: 'PreToolUse:Bash',
      toolUseID: 'toolu_test',
      hookEvent: 'PreToolUse' as const,
      exitCode: 0,
    }

    await recordTranscript([
      createUserMessage({ content: 'first prompt' }),
      createAttachmentMessage({ ...base, content: '', stdout: '', stderr: '' }),
      createAttachmentMessage({ ...base, content: '', stdout: 'noisy hook\n', stderr: '' }),
    ])
    await flushCurrentTranscriptDurably()

    const { messages } = await loadTranscriptFile(
      getTranscriptPathForSession(sessionId),
    )
    const attachments = [...messages.values()].filter(
      m => m.type === 'attachment',
    )
    expect(attachments).toHaveLength(1)
    expect(attachments[0]).toMatchObject({
      attachment: { stdout: 'noisy hook\n' },
    })
  })
})

describe('auto-mode observation diagnostics', () => {
  const originalSessionId = getSessionId()
  const originalProjectDir = getSessionProjectDir()
  let tempDir: string
  let sessionId: UUID

  beforeEach(async () => {
    process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
    await releaseActiveTranscriptLease()
    resetProjectForTesting()
    tempDir = mkdtempSync(join(tmpdir(), 'auto-mode-observation-'))
    sessionId = randomUUID()
    switchSession(asSessionId(sessionId), tempDir)
  })

  afterEach(async () => {
    clearSessionMessagesCache()
    resetProjectForTesting()
    await releaseActiveTranscriptLease()
    switchSession(asSessionId(originalSessionId), originalProjectDir)
    rmSync(tempDir, { recursive: true, force: true })
  })

  const startEvent = {
    subtype: 'auto_permission_start',
    schema_version: 1,
    attempt_id: 'attempt-1',
    tool_use_id: 'tool-1',
    tool_kind: 'bash' as const,
    auto_mode: 'auto' as const,
    initial: true as const,
  }

  test('does not create a transcript when no owner exists', () => {
    const transcriptPath = getTranscriptPathForSession(sessionId)

    recordAutoModeObservation(startEvent)

    expect(existsSync(transcriptPath)).toBe(false)
  })

  test('appends validated metadata to an owned transcript', async () => {
    await recordTranscript([createUserMessage({ content: 'owned transcript' })])
    await flushCurrentTranscriptDurably()

    recordAutoModeObservation(startEvent)

    const entries = readFileSync(getTranscriptPathForSession(sessionId), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
    expect(entries.at(-1)).toMatchObject({
      type: 'system',
      subtype: 'auto_mode_observation',
      ...startEvent,
    })
    expect(entries.at(-1)).not.toHaveProperty('prompt')
    expect(entries.at(-1)).not.toHaveProperty('response')
  })

  test('writes subagent observations to the registered agent transcript', async () => {
    const agentId = asAgentId('observation-agent')
    const agentPath = getAgentTranscriptPath(agentId)
    mkdirSync(dirname(agentPath), { recursive: true })
    writeFileSync(agentPath, '')
    registerActiveSubagent(agentId, {
      startedAt: Date.now(),
      toolUseId: 'parent-tool',
      transcriptPath: agentPath,
      agentType: 'general-purpose',
      description: 'observation fixture',
      sessionId,
    })
    await activateTranscriptLease(asSessionId(sessionId))
    try {
      recordAutoModeObservation(startEvent, agentId)
      const entries = readFileSync(agentPath, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>)
      if (feature('TRANSCRIPT_CLASSIFIER')) {
        expect(entries[0]).toMatchObject({
          type: 'system',
          subtype: 'auto_permission_capability',
          schema_version: 1,
        })
      }
      expect(entries.at(-1)).toMatchObject({
        type: 'system',
        subtype: 'auto_mode_observation',
        ...startEvent,
      })
      expect(existsSync(getTranscriptPathForSession(sessionId))).toBe(false)
    } finally {
      unregisterActiveSubagent(agentId)
    }
  })

  test('keeps transcript lease failures outside the best-effort writer catch', async () => {
    await activateTranscriptLease(asSessionId(randomUUID()))

    expect(() => recordAutoModeObservation(startEvent)).toThrow(
      `No active transcript lease for session ${sessionId}`,
    )
  })
})

// This boundary owns large-file resume equivalence: helper-only chain tests
// cannot detect records discarded before the production parser sees them.
describe('large transcript resume preserves selection and recoverable content', () => {
  let root: string
  let sessionId: UUID
  let originalSkip: string | undefined

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'transcript-load-equivalence-'))
    sessionId = randomUUID()
    originalSkip = process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP
    delete process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP
  })

  afterEach(() => {
    if (originalSkip === undefined) delete process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP
    else process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP = originalSkip
    rmSync(root, { recursive: true, force: true })
  })

  function row<T extends Record<string, unknown>>(type: string, parentUuid: UUID | null, second: number, fields: T) {
    return {
      parentUuid,
      isSidechain: false,
      sessionId,
      cwd: root,
      version: 'test',
      type,
      ...fields,
      uuid: randomUUID(),
      timestamp: new Date(Date.UTC(2026, 9, 9, 0, 0, second)).toISOString(),
    }
  }

  function call(parentUuid: UUID, second: number, id: string, messageId = 'parallel-response') {
    return row('assistant', parentUuid, second, {
      message: {
        id: messageId,
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: id } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    })
  }

  function result(parentUuid: UUID, second: number, id: string, content: string) {
    return row('user', parentUuid, second, {
      userType: 'external',
      sourceToolAssistantUUID: parentUuid,
      message: { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: id, content }] },
    })
  }

  function final(parentUuid: UUID, second = 6) {
    return row('assistant', parentUuid, second, {
      message: { id: 'completed-response', role: 'assistant', content: [{ type: 'text', text: 'completed report' }] },
    })
  }

  async function write(entries: unknown[]) {
    const path = join(root, `${sessionId}.jsonl`)
    const bytes = `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`
    await writeFile(path, bytes)
    return { path, bytes: Buffer.byteLength(bytes) }
  }

  async function readWithReference(path: string) {
    const { removeExtraFields, selectActiveConversation } = await import('./sessionStorage.js')
    // keepAllLeaves is used by production history/durability callers and bypasses
    // branch pre-filtering while retaining normal compaction/duplicate semantics.
    const complete = await loadTranscriptFile(path, { keepAllLeaves: true })
    const reference = selectActiveConversation(complete.messages, complete.leafUuids, complete.activeConversationTip)
    const resumed = await loadTranscriptFromFile(path)
    expect(resumed.messages).toEqual(removeExtraFields(reference.messages))
    return resumed
  }

  test.each([false, true])('a continued response recovers only answered tool siblings while display retains both (answered=%s)', async answered => {
    const prompt = row('user', null, 0, { message: { role: 'user', content: 'Check the notification' } })
    const narration = row('assistant', prompt.uuid, 1, {
      message: { id: 'split-response', role: 'assistant', content: [{ type: 'text', text: 'Checking the notification.' }] },
    })
    const question = call(narration.uuid, 2, 'question', 'split-response')
    question.message.content.push({
      type: 'tool_use', id: 'unanswered-companion', name: 'Read', input: { file_path: 'unanswered-companion' },
    })
    const answer = result(question.uuid, 3, 'question', 'The notification is visible')
    const initial = [prompt, narration, question, ...(answered ? [answer] : [])]
    const { path } = await write(initial)
    expect((await readWithReference(path)).messages.map(message => message.uuid)).toEqual(initial.map(message => message.uuid))

    const notice = row('system', narration.uuid, 4, {
      subtype: 'workspace_handoff_outcome', level: 'warning', content: 'Completion could not be confirmed.',
      data: { operationId: randomUUID(), outcome: 'uncertain' },
    })
    const context = row('user', notice.uuid, 5, {
      isMeta: true, message: { role: 'user', content: 'Wait for the user to review the interrupted work.' },
    })
    const archived = [...initial, notice, context]
    await write(archived)
    const resumed = await readWithReference(path)
    expect(resumed.messages.map(message => message.uuid)).toEqual([
      prompt.uuid, narration.uuid, ...(answered ? [question.uuid, answer.uuid] : []), notice.uuid, context.uuid,
    ])
    const display = await loadDisplayTranscriptFromJsonlPath(path, { maxMessages: 100, maxBytes: 1024 * 1024 })
    expect(display.truncated).toBe(false)
    expect(display.messages.map(message => message.uuid)).toEqual(archived.map(message => message.uuid))
  })

  function shapedResults(messages: Parameters<typeof normalizeMessagesForAPI>[0]) {
    return ensureToolResultPairing(normalizeMessagesForAPI(messages)).flatMap(message =>
      message.type === 'user' && Array.isArray(message.message.content)
        ? message.message.content.filter(block => block.type === 'tool_result')
        : [],
    )
  }

  test.each(
    ['user', 'thread-goal-updated', 'thread-goal-cleared'].flatMap(type =>
      [24, 25, 26, 27, 28, 29, 30].map(carryBytes => ({ type, carryBytes })),
    ),
  )('compacted resume retains chunk-split $type with $carryBytes carried bytes', async ({ type, carryBytes }) => {
    const { createThreadGoal } = await import('./threadGoal.js')
    const { readTranscriptForLoad } = await import('./sessionStoragePortable.js')
    const prompt = row('user', null, 0, {
      message: { role: 'user', content: 'older prompt' },
    })
    const goal = createThreadGoal(sessionId, 'Retain the saved goal')
    const splitEntry = type === 'user'
      ? row(type, prompt.uuid, 1, { message: { role: 'user', content: 'older continuation' } })
      : {
          type,
          sessionId,
          ...(type === 'thread-goal-updated' ? { goal } : { goalId: goal.goalId }),
          timestamp: '2026-10-09T00:00:01.000Z',
        }
    const oldContent = row('user', prompt.uuid, 2, {
      message: { role: 'user', content: 'x'.repeat(6 * 1024 * 1024) },
    })
    const boundary = row('system', null, 3, {
      subtype: 'compact_boundary',
      logicalParentUuid: oldContent.uuid,
      content: 'Conversation compacted',
      level: 'info',
      compactMetadata: { trigger: 'auto', preTokens: 200_000 },
    })
    const summary = row('user', boundary.uuid, 4, {
      isCompactSummary: true,
      message: { role: 'user', content: 'Retained compact summary' },
    })
    const serialize = ({ type, subtype, ...fields }: Record<string, unknown>) =>
      JSON.stringify({ type, ...(subtype ? { subtype } : {}), ...fields })
    const firstLine = serialize(prompt)
    // Put the next record's prefix across the metadata reader's 64 KiB chunk.
    const padding = ' '.repeat(64 * 1024 - carryBytes - 1 - Buffer.byteLength(firstLine))
    const path = join(root, `${sessionId}.jsonl`)
    const bytes = `${firstLine}${padding}\n${[
      splitEntry,
      { type: 'custom-title', sessionId, customTitle: 'Saved title' },
      oldContent,
      boundary,
      summary,
    ].map(serialize).join('\n')}\n`
    await writeFile(path, bytes)

    const scan = await readTranscriptForLoad(path, Buffer.byteLength(bytes))
    expect(scan.boundaryStartOffset).toBeGreaterThan(0)
    const loaded = await loadTranscriptFile(path)
    expect([...loaded.messages.keys()]).toEqual([boundary.uuid, summary.uuid])
    expect(loaded.messages.get(summary.uuid)).toMatchObject({ message: summary.message })
    expect(loaded.customTitles.get(sessionId)).toBe('Saved title')
    if (type === 'thread-goal-updated') {
      expect(loaded.threadGoals.get(sessionId)).toEqual(goal)
    } else if (type === 'thread-goal-cleared') {
      expect(loaded.threadGoals.get(sessionId)).toBeNull()
    }
  })

  test.each([
    { label: 'below the 5 MiB threshold', siblingBytes: 4 * 1024 * 1024, retainedBytes: 0 },
    { label: 'above 5 MiB with less than half removable bytes', siblingBytes: 2 * 1024 * 1024, retainedBytes: 4 * 1024 * 1024 },
    { label: 'above 5 MiB with more than half removable bytes', siblingBytes: 6 * 1024 * 1024, retainedBytes: 0 },
  ])('parallel siblings retain actual results $label', async ({ siblingBytes, retainedBytes }) => {
    // Six-record no-compaction/no-tip reproduction. The final parent walk
    // follows A, while B and its large real result require sibling recovery.
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'read both files' } })
    const a = call(prompt.uuid, 1, 'call-A')
    const b = call(a.uuid, 2, 'call-B')
    const expectedA = `actual A:${'a'.repeat(retainedBytes)}`
    const expectedB = `actual B:${'b'.repeat(siblingBytes)}`
    const ra = result(a.uuid, 3, 'call-A', expectedA)
    const rb = result(b.uuid, 4, 'call-B', expectedB)
    const report = final(ra.uuid)
    const { path, bytes } = await write([prompt, a, b, ra, rb, report])
    expect(bytes > 5 * 1024 * 1024).toBe(siblingBytes + retainedBytes >= 5 * 1024 * 1024)
    const resumed = await readWithReference(path)
    expect(resumed.leafUuid).toBe(report.uuid)
    expect(resumed.messages.map(message => message.uuid)).toEqual([prompt.uuid, a.uuid, b.uuid, ra.uuid, rb.uuid, report.uuid])
    expect(shapedResults(resumed.messages)).toEqual([
      { type: 'tool_result', tool_use_id: 'call-A', content: expectedA },
      { type: 'tool_result', tool_use_id: 'call-B', content: expectedB },
    ])
    const display = await loadDisplayTranscriptFromJsonlPath(path, { maxMessages: 100, maxBytes: 20 * 1024 * 1024 })
    expect(display.truncated).toBe(false)
    expect(display.messages).toEqual(resumed.messages)
  })

  test.each([
    { label: 'large result and older recovery physically last', payloadBytes: 6 * 1024 * 1024, recoveryLast: true },
    { label: 'below threshold and older recovery physically last', payloadBytes: 1024, recoveryLast: true },
    { label: 'large result and completed report physically last', payloadBytes: 6 * 1024 * 1024, recoveryLast: false },
  ])('timestamp/leaf selection survives $label', async ({ payloadBytes, recoveryLast }) => {
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'implement' } })
    const a = call(prompt.uuid, 2, 'call-completed')
    const actual = `completed tool output:${'x'.repeat(payloadBytes)}`
    const ra = result(a.uuid, 3, 'call-completed', actual)
    const report = final(ra.uuid)
    const recovery = row('system', prompt.uuid, 1, { subtype: 'transport_recovery', content: 'older recovery', level: 'info' })
    const { path } = await write(recoveryLast ? [prompt, a, ra, report, recovery] : [prompt, a, ra, recovery, report])
    const resumed = await readWithReference(path)
    expect(resumed.leafUuid).toBe(report.uuid)
    expect(resumed.messages.map(message => message.uuid)).toEqual([prompt.uuid, a.uuid, ra.uuid, report.uuid])
    expect(shapedResults(resumed.messages)).toEqual([{ type: 'tool_result', tool_use_id: 'call-completed', content: actual }])
  })

  test('a retained call recovers its actual result outside the linear parent chain before API pairing', async () => {
    // Sanitized corpus-derived progress/recovery-fork topology: the call is
    // on the selected chain while its real result is a sibling. No private
    // transcript content is copied into this fixture.
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'read file' } })
    const a = call(prompt.uuid, 1, 'retained-call')
    const recovery = row('system', a.uuid, 3, { subtype: 'transport_recovery', content: 'recovered', level: 'info' })
    const actual = `real result outside parent chain:${'z'.repeat(6 * 1024 * 1024)}`
    const ra = result(a.uuid, 2, 'retained-call', actual)
    const report = final(recovery.uuid)
    const { path } = await write([prompt, a, ra, recovery, report])
    const resumed = await loadTranscriptFromFile(path)
    // Pairing alone passes with the broken loader by manufacturing an error;
    // the actual identity/content and non-error status are the contract.
    expect(shapedResults(resumed.messages)).toEqual([{ type: 'tool_result', tool_use_id: 'retained-call', content: actual }])
    expect(resumed.messages.map(message => message.uuid)).toEqual([prompt.uuid, a.uuid, ra.uuid, recovery.uuid, report.uuid])
    await readWithReference(path)
  })

  test.each(['parts', 'pdf'] as const)('legacy PDF %s output survives parallel recovery without reviving unrelated meta input', async kind => {
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'read both files' } })
    const a = call(prompt.uuid, 1, 'call-A')
    const b = call(a.uuid, 2, 'call-B')
    const resultA = { ...result(a.uuid, 3, 'call-A', 'PDF read'), toolUseResult: { type: kind, file: { filePath: 'assignment.pdf', originalSize: 100,
      ...(kind === 'parts' ? { count: 1, outputDir: 'extracted-pages' } : { base64: 'saved-document' }) } } }
    const pages = row('user', resultA.uuid, 4, { userType: 'external', isMeta: true,
      message: { role: 'user', content: kind === 'parts'
        ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'saved-page' } }]
        : [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'saved-document' } }] } })
    const unrelatedMeta = row('user', pages.uuid, 5, { userType: 'external', isMeta: true,
      message: { role: 'user', content: 'discarded meta continuation' } })
    const laterPages = row('user', unrelatedMeta.uuid, 6, { userType: 'external', isMeta: true,
      message: { role: 'user', content: pages.message.content } })
    const resultB = result(b.uuid, 7, 'call-B', 'other file')
    const report = final(resultB.uuid, 8)
    const { path } = await write([prompt, a, b, resultA, pages, unrelatedMeta, laterPages, resultB, report])
    const resumed = await readWithReference(path)
    expect(resumed.messages.map(message => message.uuid)).toEqual([prompt.uuid, a.uuid, b.uuid, resultA.uuid, pages.uuid, resultB.uuid, report.uuid])
    expect(resumed.messages.find(message => message.type === 'user' && message.uuid === pages.uuid)).toMatchObject({ message: pages.message })
  })

  test('parallel recovery retains pre-continuation hook metadata without resurrecting its discarded branch', async () => {
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'read both files' } })
    const a = call(prompt.uuid, 1, 'call-A')
    const b = call(a.uuid, 2, 'call-B')
    const resultA = result(a.uuid, 3, 'call-A', 'actual A result')
    const hookA = row('attachment', resultA.uuid, 4, {
      attachment: { type: 'hook_additional_context', content: ['retained context for A'], hookName: 'PostToolUse:Read', toolUseID: 'call-A', hookEvent: 'PostToolUse' },
    })
    const discardedContinuation = row('user', hookA.uuid, 5, {
      userType: 'external', isMeta: true, message: { role: 'user', content: 'discarded continuation from A' },
    })
    const laterMetadata = row('attachment', hookA.uuid, 6, {
      attachment: { type: 'hook_additional_context', content: ['must not return'], hookName: 'PostToolUse:Read', toolUseID: 'call-A', hookEvent: 'PostToolUse' },
    })
    const resultB = result(b.uuid, 7, 'call-B', 'actual B result')
    const report = final(resultB.uuid, 8)
    const { path } = await write([prompt, a, b, resultA, hookA, discardedContinuation, laterMetadata, resultB, report])
    const { selectActiveConversation } = await import('./sessionStorage.js')
    const loaded = await loadTranscriptFile(path, { keepAllLeaves: true })
    const active = selectActiveConversation(loaded.messages, loaded.leafUuids, loaded.activeConversationTip)

    expect(active.messages.map(message => message.uuid)).toEqual([
      prompt.uuid, a.uuid, b.uuid, resultA.uuid, hookA.uuid, resultB.uuid, report.uuid,
    ])
    expect(active.messages.some(message => message.uuid === discardedContinuation.uuid)).toBe(false)
    expect(active.messages.some(message => message.uuid === laterMetadata.uuid)).toBe(false)
  })

  test.each(['identical', 'conflicting'] as const)('duplicate UUIDs use production-effective %s payloads and parents', async kind => {
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'read both files' } })
    const a = call(prompt.uuid, 1, 'call-A')
    const b = call(a.uuid, 2, 'call-B')
    const ra = result(a.uuid, 3, 'call-A', 'actual A')
    const rb = result(b.uuid, 4, 'call-B', `actual last result:${'d'.repeat(6 * 1024 * 1024)}`)
    const report = final(ra.uuid)
    const first = kind === 'identical' ? rb : {
      ...rb,
      parentUuid: prompt.uuid,
      message: { role: 'user', content: 'obsolete first payload' },
    }
    const { path } = await write([prompt, a, b, ra, first, rb, report])
    const loaded = await loadTranscriptFile(path)
    // Map insertion position comes from the first occurrence, but the payload
    // and recovery parent come from the last occurrence, even when conflicting.
    expect([...loaded.messages.keys()]).toEqual([prompt.uuid, a.uuid, b.uuid, ra.uuid, rb.uuid, report.uuid])
    expect(loaded.messages.get(rb.uuid)?.parentUuid).toBe(b.uuid)
    const effectiveResult = loaded.messages.get(rb.uuid)
    expect(effectiveResult?.type).toBe('user')
    if (effectiveResult?.type === 'user') expect(effectiveResult.message).toEqual(rb.message)
    const resumed = await readWithReference(path)
    expect(resumed.messages.map(message => message.uuid)).toEqual([prompt.uuid, a.uuid, b.uuid, ra.uuid, rb.uuid, report.uuid])
    expect(shapedResults(resumed.messages)).toEqual([
      { type: 'tool_result', tool_use_id: 'call-A', content: 'actual A' },
      { type: 'tool_result', tool_use_id: 'call-B', content: `actual last result:${'d'.repeat(6 * 1024 * 1024)}` },
    ])
  })

  test.each([false, true])('equal-timestamp leaves retain insertion-order selection with active-tip override=%s', async useTip => {
    const prompt = row('user', null, 0, { userType: 'external', message: { role: 'user', content: 'prompt' } })
    const first = final(prompt.uuid)
    const last = final(prompt.uuid)
    last.message = { id: 'second-response', role: 'assistant', content: [{ type: 'text', text: 'second leaf' }] }
    const discarded = row('user', prompt.uuid, 1, { userType: 'external', message: { role: 'user', content: 'discarded'.repeat(1024 * 1024) } })
    const entries: unknown[] = [prompt, first, last, discarded]
    if (useTip) entries.push({ type: 'active-conversation-tip', sessionId, tipUuid: last.uuid })
    const { path } = await write(entries)
    const resumed = await readWithReference(path)
    expect(resumed.leafUuid).toBe(useTip ? last.uuid : first.uuid)
    expect(resumed.messages.map(message => message.uuid)).toEqual([prompt.uuid, useTip ? last.uuid : first.uuid])
  })
})
