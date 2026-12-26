import { open } from 'fs/promises'
import type { UUID } from 'crypto'
import type { ToolUseContext } from '../../Tool.js'
import type { AgentId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import { getSessionId, isSessionPersistenceDisabled } from '../../bootstrap/state.js'
import { getAgentTranscriptPath, recordSidechainTranscript, flushSessionStorage, loadTranscriptFile } from '../../utils/sessionStorage.js'
import { logError } from '../../utils/log.js'
import { isENOENT } from '../../utils/errors.js'
import { getInterruptedToolRun, UNRESOLVED_TOOL_MESSAGE } from './interruptedToolRun.js'
import { CodeModeHost, isDetachedCodeModeReceipt } from '../../tools/REPLTool/codeModeHost.js'
import { isLoggableMessage } from '../../utils/isLoggableMessage.js'

type Publish = (message: Message) => void | Promise<void>

async function syncSidechain(path: string): Promise<void> {
  await flushSessionStorage()
  const handle = await open(path, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

/** The active query and its detached owner share one sidechain append cursor. */
export function createAgentSidechainRecorder(agentId: AgentId, initialWrite: Promise<void>, initialParent: UUID | null, publish: Publish) {
  const sessionId = getSessionId()
  const path = getAgentTranscriptPath(agentId)
  let parent = initialParent
  let lane = initialWrite
  let finished = false
  const written = new WeakSet<Message>()
  const receipts = new WeakSet<Message>()
  const unverified = new WeakSet<Message>()
  // Exact receipt objects are tracked weakly. Keep only recent UUIDs for
  // source validation and query wrappers that preserve the UUID, not identity.
  const recent = new Map<string, { type: Message['type']; receipt: boolean }>()
  const published = new WeakMap<Message, Promise<void>>()
  const adopted = new WeakSet<Message>()
  const adoptionWaiters = new Map<Message, () => void>()
  const assertCurrent = (isCurrent = () => true) => {
    if (!isCurrent() || getSessionId() !== sessionId) throw new Error('Agent receipt owner changed')
  }
  const serialize = <T>(write: () => Promise<T>): Promise<T> => {
    const operation = lane.then(write)
    lane = operation.then(() => {}, () => {})
    return operation
  }
  const append = async (message: Message, receipt: boolean) => {
    await recordSidechainTranscript([message], agentId, parent)
    parent = message.uuid as UUID
    written.add(message)
    recent.delete(message.uuid)
    recent.set(message.uuid, { type: message.type, receipt })
    if (recent.size > 256) recent.delete(recent.keys().next().value!)
  }
  const readRows = async () => {
    await flushSessionStorage()
    const loaded = await loadTranscriptFile(path, { keepAllLeaves: true, keepCompactedHistory: true, strict: true })
    if (loaded.sourceTruncated) throw new Error('The agent transcript is incomplete')
    return loaded.messages
  }
  const isSidechainRow = (row: { isSidechain: boolean; agentId?: string; sessionId: string } | undefined) =>
    row?.isSidechain && row.agentId === agentId && row.sessionId === sessionId
  const publishOnce = (message: Message): Promise<void> => {
    const previous = published.get(message)
    if (previous) return previous
    const attempt = Promise.resolve().then(() => publish(message)).catch(error => {
      published.delete(message)
      throw error
    })
    published.set(message, attempt)
    return attempt
  }
  const isOwned = (message: Message): boolean => receipts.has(message) ||
    recent.get(message.uuid)?.receipt === true || isDetachedCodeModeReceipt(message)
  const isSelected = (message: Message) => message.type === 'user' && !!message.codeModeReceipt && isDetachedCodeModeReceipt(message)

  return {
    record(message: Message): Promise<void> {
      if (isSelected(message)) {
        adopted.add(message)
        adoptionWaiters.get(message)?.()
      }
      return serialize(async () => {
        assertCurrent()
        if (isLoggableMessage(message) && !(isOwned(message) && (written.has(message) || recent.has(message.uuid)))) {
          await append(message, false)
        }
      })
    },
    shouldDisplay: (message: Message) => !isOwned(message),
    publishActivity: publishOnce,
    async save(message: Message, isCurrent: () => boolean): Promise<void> {
      // The host removes the selected notice from its pending model queue on
      // acceptance. Let the live query claim it first, without holding the
      // append lane. Shutdown drains notices the query didn't reach.
      if (isSelected(message) && !finished && !adopted.has(message)) {
        await new Promise<void>(resolve => { adoptionWaiters.set(message, resolve) })
        adoptionWaiters.delete(message)
      }
      await serialize(async () => {
        assertCurrent(isCurrent)
        if (!isSessionPersistenceDisabled()) {
          if (message.type === 'user' && message.sourceToolAssistantUUID &&
              recent.get(message.sourceToolAssistantUUID)?.type !== 'assistant') {
            const source = (await readRows()).get(message.sourceToolAssistantUUID)
            if (!isSidechainRow(source) || source?.type !== 'assistant') throw new Error('The original agent tool request is unavailable')
          }
          if (unverified.has(message)) {
            // A failed sync can leave a valid frame behind. Verify it before
            // retrying, rather than appending it again or moving the cursor.
            if (!isSidechainRow((await readRows()).get(message.uuid as UUID))) throw new Error('The agent receipt was not found after a failed save')
          } else if (!written.has(message) && !recent.has(message.uuid)) {
            assertCurrent(isCurrent)
            await append(message, true)
          }
          assertCurrent(isCurrent)
          try { await syncSidechain(path) }
          catch (error) { unverified.add(message); throw error }
          unverified.delete(message)
        }
        receipts.add(message)
      })
      assertCurrent(isCurrent)
      await publishOnce(message)
    },
    finishRecording() {
      finished = true
      for (const resolve of adoptionWaiters.values()) resolve()
      adoptionWaiters.clear()
    },
  }
}


/** A child owns its sidechain and cleanup even after its foreground generator returns. */
export function createAgentInterruptedTools(context: ToolUseContext, options: {
  recorder: ReturnType<typeof createAgentSidechainRecorder>
} | {
  getParent: () => UUID | null
  setParent: (uuid: UUID) => void
  publish?: Publish
  getHistory?: () => Message[]
}) {
  if (!context.agentId) throw new Error('Interrupted child tools require an agent identity')
  const sessionId = getSessionId()
  const codeModeHost = new CodeModeHost()
  context.codeModeHost = codeModeHost
  context.onCodeModeAudit = undefined
  context.getCodeModeDispatchFence = undefined
  context.codeModeBackgroundCell = false
  context.publishCodeModeActivity = 'recorder' in options ? options.recorder.publishActivity : options.publish
  const agentId = context.agentId
  const path = getAgentTranscriptPath(agentId)
  const owner = getInterruptedToolRun(sessionId, agentId)
  if (owner.ownPending) throw new Error(UNRESOLVED_TOOL_MESSAGE)
  let finish!: () => void
  let historySeeded = false
  let recordedRows: Map<string, Message['type']> | undefined
  const appendingReceipts = new Set<string>()
  const recordingFinished = new Promise<void>(resolve => { finish = resolve })
  const lease = owner.attach('recorder' in options ? options.recorder.save : async (message, isCurrent) => {
    await recordingFinished
    if (!isCurrent() || getSessionId() !== sessionId) throw new Error('Agent receipt owner changed')
    if (!isSessionPersistenceDisabled()) {
      try {
        // The query loop may already have appended one or more of these UUIDs.
        // Only new rows can move the recording tip; reparenting existing rows
        // at worker shutdown can make the original chain cyclic.
        if (!recordedRows) {
          await flushSessionStorage()
          recordedRows = new Map()
          try {
            const loaded = await loadTranscriptFile(path, { keepAllLeaves: true, keepCompactedHistory: true, strict: true })
            if (loaded.sourceTruncated) throw new Error('The agent transcript is incomplete')
            for (const row of loaded.messages.values()) {
              if (row.isSidechain && row.sessionId === sessionId && row.agentId === agentId) {
                recordedRows.set(row.uuid, row.type)
              }
            }
          } catch (error) { if (!isENOENT(error)) throw error }
        }
        const history = !historySeeded ? options.getHistory?.() : undefined
        const seed = history?.filter(row => row.uuid !== message.uuid && !recordedRows!.has(row.uuid)) ?? []
        if (message.type === 'user' && message.sourceToolAssistantUUID &&
            recordedRows.get(message.sourceToolAssistantUUID) !== 'assistant' &&
            !seed.some(row => row.type === 'assistant' && row.uuid === message.sourceToolAssistantUUID)) {
          throw new Error('The original agent tool request is unavailable')
        }
        if (!recordedRows.has(message.uuid)) {
          appendingReceipts.add(message.uuid)
          const snapshot = [...seed, message]
          const parent = history && recordedRows.size === 0 ? undefined : options.getParent()
          await recordSidechainTranscript(snapshot, agentId, parent)
          for (const row of snapshot) recordedRows.set(row.uuid, row.type)
        }
        await syncSidechain(path)
        historySeeded = true
      } catch (error) {
        // A failed flush or sync can still leave the row on disk.
        recordedRows = undefined
        throw error
      }
    }
    if (!isCurrent() || getSessionId() !== sessionId) throw new Error('Agent receipt owner changed')
    if (appendingReceipts.delete(message.uuid)) options.setParent(message.uuid as UUID)
    await options.publish?.(message)
  })
  context.interruptedToolRun = owner
  return {
    owner,
    async finish(cleanup: () => void | Promise<void> = () => {}): Promise<void> {
      if ('recorder' in options) options.recorder.finishRecording()
      finish()
      const release = async () => { try { await cleanup() } finally { lease.dispose() } }
      try { await codeModeHost.close() }
      catch (error) {
        logError(error)
        void codeModeHost.whenBackgroundDelivered().then(() => owner.whenSettled()).then(release).catch(logError)
        return
      }
      if (owner.ownPending) void owner.whenSettled().then(release).catch(logError)
      else await release()
    },
  }
}
