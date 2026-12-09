import { feature } from 'bun:bundle'
import { randomUUID } from 'node:crypto'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { Permutations } from 'src/types/utils.js'
import { getSessionId } from '../bootstrap/state.js'
import type { AppState } from '../state/AppState.js'
import type {
  QueueOperation,
  QueueOperationMessage,
} from '../types/messageQueueTypes.js'
import type {
  EditablePromptInputMode,
  PromptInputMode,
  QueuedCommand,
  QueuePriority,
} from '../types/textInputTypes.js'
import type { PastedContent } from './config.js'
import { logForDebugging } from './debug.js'
import { extractTextContent } from './messages.js'
import { objectGroupBy } from './objectGroupBy.js'
import {
  flushCurrentTranscriptDurably,
  flushSessionStorage,
  recordQueueOperation,
} from './sessionStorage.js'
import { createSignal } from './signal.js'
import { isAgentOutcomeOrigin, taskNotificationOriginFromText } from './taskNotification.js'
import { abandonForegroundDeferredAttempt } from '../services/deferredContinuationRunner.js'

export type SetAppState = (f: (prev: AppState) => AppState) => void

const pendingQueueWrites = new Set<Promise<void>>()
let queueWriteFailure: Error | null = null

/** Wait for recorder producers before flushing their queued writes and fsyncing. */
export async function flushQueueOperationsDurably(): Promise<void> {
  while (pendingQueueWrites.size > 0) {
    await Promise.all([...pendingQueueWrites])
  }
  if (queueWriteFailure) throw queueWriteFailure
  await flushCurrentTranscriptDurably()
}

// ============================================================================
// Logging helper
// ============================================================================

/**
 * One journal record per queue mutation. These records outlive the process and
 * are the only account of what was waiting when it died: the desktop's restore
 * folds the log in order into review-only recovered input
 * (`app/sidecar/sessionResume.ts`). So EVERY caller must pass the command it
 * acted on — a retraction that records no uuid is indistinguishable from no
 * retraction at all, and its enqueue then looks undelivered forever.
 *
 * Content and `mode` ride on `enqueue` alone; later mutations carry only the
 * uuid and the agent the notification was addressed to. The uuid is all a
 * reader matches on, `mode` is only consulted where the enqueue recorded it,
 * and the retraction copies of `content` used to
 * duplicate whole `ContentBlockParam[]` values with inline image data. The
 * enqueue records the value because a text prompt that survives a crash while
 * its image-bearing twin vanishes is the harder behavior to explain. It records
 * `command.value` and only that: the terminal keeps pasted images in
 * `pastedContents` (`handlePromptSubmit.ts:414`), which stays out of the
 * transcript rather than writing pre-resize base64 on every enqueue.
 *
 * Queue primitives remain synchronous. Reservations and cancellations push
 * the batch promptly; callers promising durable acceptance/cancellation must
 * await flushQueueOperationsDurably, including the recorder producers.
 */
function logOperation(operation: QueueOperation, command?: QueuedCommand): void {
  const sessionId = getSessionId()
  const isEnqueue = operation === 'enqueue'
  const queueOp: QueueOperationMessage = {
    type: 'queue-operation',
    queueVersion: 2,
    operation,
    timestamp: new Date().toISOString(),
    sessionId,
    ...(command?.uuid !== undefined && { uuid: command.uuid }),
    ...(command?.agentId !== undefined && { agentId: command.agentId }),
    ...(isEnqueue && command?.mode !== undefined && { mode: command.mode }),
    ...(isEnqueue &&
      command?.value !== undefined && { content: command.value }),
    ...(isEnqueue && {
      priorAssistantContext: command?.priorAssistantContext ?? null,
    }),
    ...(isEnqueue && command?.origin ? { origin: command.origin } : {}),
  }
  const recorded = recordQueueOperation(queueOp)
  const tracked: Promise<void> = (isEnqueue ? recorded : recorded.then(flushSessionStorage)).catch((error: unknown) => {
    queueWriteFailure ??= error instanceof Error ? error : new Error(String(error))
    // Fire-and-forget by necessity: every caller is a synchronous queue
    // primitive. Say so rather than letting it surface as an unhandled
    // rejection, since the cost is a resurrected message on the next restore.
    logForDebugging(
      `[queue] failed to persist ${operation}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { level: 'warn' },
    )
  }).finally(() => pendingQueueWrites.delete(tracked))
  pendingQueueWrites.add(tracked)
}

// ============================================================================
// Unified command queue (module-level, independent of React state)
//
// All commands — user input, task notifications, orphaned permissions — go
// through this single queue. React components subscribe via
// useSyncExternalStore (subscribeToCommandQueue / getCommandQueueSnapshot).
// Non-React code (print.ts streaming loop) reads directly via
// getCommandQueue() / getCommandQueueLength().
//
// Priority determines dequeue order: 'now' > 'next' > 'later'.
// Within the same priority, commands are processed FIFO.
// ============================================================================

const commandQueue: QueuedCommand[] = []
// A sidecar removes a notification just before starting its autonomous parent
// turn. Keep that handoff visible to task GC until QueryEngine has durably
// written the resulting user message (or the sidecar rolls it back).
const reservedTaskNotificationIds = new Set<string>()
/** Frozen snapshot — recreated on every mutation for useSyncExternalStore. */
let snapshot: readonly QueuedCommand[] = Object.freeze([])
const queueChanged = createSignal()

function notifySubscribers(): void {
  snapshot = Object.freeze([...commandQueue])
  queueChanged.emit()
}

// ============================================================================
// useSyncExternalStore interface
// ============================================================================

/**
 * Subscribe to command queue changes.
 * Compatible with React's useSyncExternalStore.
 */
export const subscribeToCommandQueue = queueChanged.subscribe

/**
 * Get current snapshot of the command queue.
 * Compatible with React's useSyncExternalStore.
 * Returns a frozen array that only changes reference on mutation.
 */
export function getCommandQueueSnapshot(): readonly QueuedCommand[] {
  return snapshot
}

// ============================================================================
// Read operations (for non-React code)
// ============================================================================

/**
 * Get a mutable copy of the current queue.
 * Use for one-off reads where you need the actual commands.
 */
export function getCommandQueue(): QueuedCommand[] {
  return [...commandQueue]
}

/**
 * Get the current queue length without copying.
 */
export function getCommandQueueLength(): number {
  return commandQueue.length
}

/**
 * Check if there are commands in the queue.
 */
export function hasCommandsInQueue(): boolean {
  return commandQueue.length > 0
}

/** A terminal task remains addressable until its queued report is handed off. */
export function hasPendingTaskNotification(taskId: string): boolean {
  if (reservedTaskNotificationIds.has(taskId)) return true
  return commandQueue.some(command => {
    if (command.mode !== 'task-notification') return false
    const origin =
      command.origin ??
      (typeof command.value === 'string'
        ? taskNotificationOriginFromText(command.value)
        : undefined)
    return origin?.kind === 'task-notification' && origin.taskId === taskId
  })
}

/** Reserve a dequeued completion notification until its parent input persists. */
export function reserveTaskNotification(command: QueuedCommand): string | undefined {
  if (command.mode !== 'task-notification') return undefined
  const origin =
    command.origin ??
    (typeof command.value === 'string'
      ? taskNotificationOriginFromText(command.value)
      : undefined)
  if (origin?.kind !== 'task-notification' || !origin.taskId) return undefined
  reservedTaskNotificationIds.add(origin.taskId)
  return origin.taskId
}

/** Release a sidecar handoff reservation after persistence or rollback. */
export function releaseTaskNotificationReservation(taskId: string | undefined): void {
  if (taskId) reservedTaskNotificationIds.delete(taskId)
}

/**
 * Trigger a re-check by notifying subscribers.
 * Use after async processing completes to ensure remaining commands
 * are picked up by useSyncExternalStore consumers.
 */
export function recheckCommandQueue(): void {
  if (commandQueue.length > 0) {
    notifySubscribers()
  }
}

// ============================================================================
// Write operations
// ============================================================================

/**
 * Add a command to the queue.
 * Used for user-initiated commands (prompt, bash, orphaned-permission).
 * Defaults priority to 'next' for delivery at the next safe query boundary.
 */
export function enqueue(command: QueuedCommand): void {
  commandQueue.push({ ...command, priority: command.priority ?? 'next' })
  logOperation('enqueue', command)
  notifySubscribers()
}

/**
 * Add a task notification to the queue.
 * Convenience wrapper that defaults priority to 'later' so user input
 * is never starved by system messages.
 */
export function enqueuePendingNotification(command: QueuedCommand): void {
  const inferredOrigin =
    command.mode === 'task-notification' &&
    command.origin === undefined &&
    typeof command.value === 'string'
      ? taskNotificationOriginFromText(command.value)
      : undefined
  const origin = command.origin ?? inferredOrigin
  const notification = {
    ...command,
    origin,
    ...(command.uuid === undefined && isAgentOutcomeOrigin(origin) ? { uuid: randomUUID() } : {}),
    priority: command.priority ?? 'later',
  } satisfies QueuedCommand
  commandQueue.push(notification)
  logOperation('enqueue', notification)
  notifySubscribers()
}

const PRIORITY_ORDER: Record<QueuePriority, number> = {
  now: 0,
  next: 1,
  later: 2,
}

/**
 * Remove and return the highest-priority command, or undefined if empty.
 * Within the same priority level, commands are dequeued FIFO.
 *
 * An optional `filter` narrows the candidates: only commands for which the
 * predicate returns `true` are considered. Non-matching commands stay in the
 * queue untouched. This lets between-turn drains (SDK, REPL) restrict to
 * main-thread commands (`cmd.agentId === undefined`) without restructuring
 * the existing while-loop patterns.
 */
export function dequeue(
  filter?: (cmd: QueuedCommand) => boolean,
): QueuedCommand | undefined {
  if (commandQueue.length === 0) {
    return undefined
  }

  // Find the first command with the highest priority (respecting filter)
  let bestIdx = -1
  let bestPriority = Infinity
  for (let i = 0; i < commandQueue.length; i++) {
    const cmd = commandQueue[i]!
    if (filter && !filter(cmd)) continue
    const priority = PRIORITY_ORDER[cmd.priority ?? 'next']
    if (priority < bestPriority) {
      bestIdx = i
      bestPriority = priority
    }
  }

  if (bestIdx === -1) return undefined

  const [dequeued] = commandQueue.splice(bestIdx, 1)
  logOperation('reserve', dequeued)
  notifySubscribers()
  return dequeued
}

/**
 * Remove and return all commands from the queue.
 * Logs a dequeue operation for each command.
 */
export function dequeueAll(): QueuedCommand[] {
  if (commandQueue.length === 0) {
    return []
  }

  const commands = [...commandQueue]
  commandQueue.length = 0
  notifySubscribers()

  for (const cmd of commands) {
    logOperation('dequeue', cmd)
  }

  return commands
}

/**
 * Return the highest-priority command without removing it, or undefined if empty.
 * Accepts an optional `filter` — only commands passing the predicate are considered.
 */
export function peek(
  filter?: (cmd: QueuedCommand) => boolean,
): QueuedCommand | undefined {
  if (commandQueue.length === 0) {
    return undefined
  }
  let bestIdx = -1
  let bestPriority = Infinity
  for (let i = 0; i < commandQueue.length; i++) {
    const cmd = commandQueue[i]!
    if (filter && !filter(cmd)) continue
    const priority = PRIORITY_ORDER[cmd.priority ?? 'next']
    if (priority < bestPriority) {
      bestIdx = i
      bestPriority = priority
    }
  }
  if (bestIdx === -1) return undefined
  return commandQueue[bestIdx]
}

/**
 * Remove and return all commands matching a predicate, preserving priority order.
 * Non-matching commands stay in the queue.
 */
export function dequeueAllMatching(
  predicate: (cmd: QueuedCommand) => boolean,
  operation: 'dequeue' | 'reserve' = 'dequeue',
): QueuedCommand[] {
  const matched: QueuedCommand[] = []
  const remaining: QueuedCommand[] = []
  for (const cmd of commandQueue) {
    if (predicate(cmd)) {
      matched.push(cmd)
    } else {
      remaining.push(cmd)
    }
  }
  if (matched.length === 0) {
    return []
  }
  commandQueue.length = 0
  commandQueue.push(...remaining)
  for (const cmd of matched) {
    logOperation(operation, cmd)
  }
  notifySubscribers()
  return matched
}

/** Reserve a consecutive group in dispatch order with one queue notification. */
export function reserveCommandBatch(
  filter: (command: QueuedCommand) => boolean,
  canBatch: (command: QueuedCommand) => boolean,
  limit: number,
): QueuedCommand[] {
  const ordered = commandQueue.filter(filter).sort((a, b) =>
    PRIORITY_ORDER[a.priority ?? 'next'] - PRIORITY_ORDER[b.priority ?? 'next'],
  )
  if (ordered.length === 0) return []
  let length = 1
  if (canBatch(ordered[0]!)) {
    while (length < limit && length < ordered.length && canBatch(ordered[length]!)) length++
  }
  const batch = ordered.slice(0, length)
  const selected = new Set(batch)
  dequeueAllMatching(command => selected.has(command), 'reserve')
  return batch
}

/**
 * Remove specific commands from the queue by reference identity.
 * Callers must pass the same object references that are in the queue
 * (e.g. from getCommandsByMaxPriority). Logs a 'remove' operation for each.
 */
export function remove(commandsToRemove: QueuedCommand[], operation: 'remove' | 'reserve' = 'remove'): void {
  if (commandsToRemove.length === 0) {
    return
  }

  const commandsToRemoveSet = new Set(commandsToRemove)
  const removed: QueuedCommand[] = []
  for (let i = commandQueue.length - 1; i >= 0; i--) {
    if (commandsToRemoveSet.has(commandQueue[i]!)) {
      removed.push(commandQueue.splice(i, 1)[0]!)
    }
  }

  if (removed.length === 0) {
    return
  }

  // The scan above runs backwards so splices do not shift it. Log in queue
  // order, the way `removeByFilter` does: two primitives writing the same
  // retraction in opposite orders is a needless difference in a log whose
  // order restore now depends on.
  removed.reverse()
  notifySubscribers()
  for (const cmd of removed) {
    logOperation(operation, cmd)
  }
}

/**
 * Remove commands matching a predicate.
 * Returns the removed commands.
 */
export function removeByFilter(
  predicate: (cmd: QueuedCommand) => boolean,
): QueuedCommand[] {
  const removed: QueuedCommand[] = []
  for (let i = commandQueue.length - 1; i >= 0; i--) {
    if (predicate(commandQueue[i]!)) {
      removed.push(commandQueue.splice(i, 1)[0]!)
    }
  }

  if (removed.length === 0) {
    return removed
  }

  removed.reverse()
  notifySubscribers()
  for (const cmd of removed) {
    logOperation('remove', cmd)
  }

  return removed
}

/**
 * Clear all commands from the queue, discarding them.
 *
 * NOT the ESC path, which is `popAllEditable`: ESC pulls the messages back into
 * the composer, where the user still has them. The production callers are the
 * second press of kill-agents (`src/hooks/useCancelRequest.ts:253`) and the
 * remote `queue_clear` (`src/hooks/usePtcloveBridge.ts:466`).
 */
export function clearCommandQueue(): void {
  if (commandQueue.length === 0) {
    return
  }
  const discarded = [...commandQueue]
  commandQueue.length = 0
  // A queued deferred continuation owns lock-held completion state. Dropping it
  // without settling that registration leaves the session unable to submit any
  // later prompt, so queue ownership must explicitly abandon it here.
  for (const command of discarded) {
    abandonForegroundDeferredAttempt(command.origin)
  }
  notifySubscribers()
  // Nothing gives these back, so the durable log has to say so. Without it the
  // enqueue records stand alone and a later restore reads them as messages that
  // were still waiting.
  for (const command of discarded) {
    logOperation('remove', command)
  }
}

/**
 * Clear all commands and reset snapshot.
 * Used for test cleanup.
 */
export function resetCommandQueue(): void {
  commandQueue.length = 0
  reservedTaskNotificationIds.clear()
  queueWriteFailure = null
  snapshot = Object.freeze([])
}

// ============================================================================
// Editable mode helpers
// ============================================================================

const NON_EDITABLE_MODES = new Set<PromptInputMode>([
  'task-notification',
] satisfies Permutations<Exclude<PromptInputMode, EditablePromptInputMode>>)

export function isPromptInputModeEditable(
  mode: PromptInputMode,
): mode is EditablePromptInputMode {
  return !NON_EDITABLE_MODES.has(mode)
}

/**
 * Whether this queued command can be pulled into the input buffer via UP/ESC.
 * System-generated commands (proactive ticks, scheduled tasks, plan
 * verification, channel messages) should not leak into the user's input.
 */
export function isQueuedCommandEditable(cmd: QueuedCommand): boolean {
  return isPromptInputModeEditable(cmd.mode) && !cmd.isMeta && cmd.origin?.kind !== 'question-reply'
}

/**
 * Whether this queued command should render in the queue preview under the
 * prompt. Superset of editable — channel messages show (so the keyboard user
 * sees what arrived) but stay non-editable.
 */
export function isQueuedCommandVisible(cmd: QueuedCommand): boolean {
  if (cmd.origin?.kind === 'question-reply') return false
  if (
    (feature('KAIROS') || feature('KAIROS_CHANNELS')) &&
    cmd.origin?.kind === 'channel'
  )
    return true
  return isQueuedCommandEditable(cmd)
}

/**
 * Extract text from a queued command value.
 * For strings, returns the string.
 * For ContentBlockParam[], extracts text from text blocks.
 */
function extractTextFromValue(value: string | ContentBlockParam[]): string {
  return typeof value === 'string' ? value : extractTextContent(value, '\n')
}

/**
 * Extract images from ContentBlockParam[] and convert to PastedContent format.
 * Returns empty array for string values or if no images found.
 */
function extractImagesFromValue(
  value: string | ContentBlockParam[],
  startId: number,
): PastedContent[] {
  if (typeof value === 'string') {
    return []
  }

  const images: PastedContent[] = []
  let imageIndex = 0
  for (const block of value) {
    if (block.type === 'image' && block.source.type === 'base64') {
      images.push({
        id: startId + imageIndex,
        type: 'image',
        content: block.source.data,
        mediaType: block.source.media_type,
        filename: `image${imageIndex + 1}`,
      })
      imageIndex++
    }
  }
  return images
}

export type PopAllEditableResult = {
  text: string
  cursorOffset: number
  images: PastedContent[]
}

/**
 * Pop all editable commands and combine them with current input for editing.
 * Notification modes (task-notification) are left in the queue
 * to be auto-processed later.
 * Returns object with combined text, cursor offset, and images to restore.
 * Returns undefined if no editable commands in queue.
 */
export function popAllEditable(
  currentInput: string,
  currentCursorOffset: number,
): PopAllEditableResult | undefined {
  if (commandQueue.length === 0) {
    return undefined
  }

  const { editable = [], nonEditable = [] } = objectGroupBy(
    [...commandQueue],
    cmd => (isQueuedCommandEditable(cmd) ? 'editable' : 'nonEditable'),
  )

  if (editable.length === 0) {
    return undefined
  }

  // Extract text from queued commands (handles both strings and ContentBlockParam[])
  const queuedTexts = editable.map(cmd => extractTextFromValue(cmd.value))
  const newInput = [...queuedTexts, currentInput].filter(Boolean).join('\n')

  // Calculate cursor offset: length of joined queued commands + 1 + current cursor offset
  const cursorOffset = queuedTexts.join('\n').length + 1 + currentCursorOffset

  // Extract images from queued commands
  const images: PastedContent[] = []
  let nextImageId = Date.now() // Use timestamp as base for unique IDs
  for (const cmd of editable) {
    // handlePromptSubmit queues images in pastedContents (value is a string).
    // Preserve the original PastedContent id so imageStore lookups still work.
    if (cmd.pastedContents) {
      for (const content of Object.values(cmd.pastedContents)) {
        if (content.type === 'image') {
          images.push(content)
        }
      }
    }
    // Bridge/remote commands may embed images directly in ContentBlockParam[].
    const cmdImages = extractImagesFromValue(cmd.value, nextImageId)
    images.push(...cmdImages)
    nextImageId += cmdImages.length
  }

  for (const command of editable) {
    logOperation('popAll', command)
  }

  // Replace queue contents with only the non-editable commands
  commandQueue.length = 0
  commandQueue.push(...nonEditable)
  notifySubscribers()

  return { text: newInput, cursorOffset, images }
}

/**
 * Get commands at or above a given priority level without removing them.
 * Useful for mid-chain draining where only urgent items should be processed.
 *
 * Priority order: 'now' (0) > 'next' (1) > 'later' (2).
 * Passing 'now' returns only now-priority commands; 'later' returns everything.
 */
export function getCommandsByMaxPriority(
  maxPriority: QueuePriority,
): QueuedCommand[] {
  const threshold = PRIORITY_ORDER[maxPriority]
  return commandQueue.filter(
    cmd => PRIORITY_ORDER[cmd.priority ?? 'next'] <= threshold,
  )
}

/**
 * Returns true if the command is a slash command that should be routed through
 * processSlashCommand rather than sent to the model as text.
 *
 * Commands with `skipSlashCommands` (e.g. bridge/CCR messages) are NOT treated
 * as slash commands — their text is meant for the model.
 */
export function isSlashCommand(cmd: QueuedCommand): boolean {
  return (
    typeof cmd.value === 'string' &&
    cmd.value.trim().startsWith('/') &&
    !cmd.skipSlashCommands
  )
}
