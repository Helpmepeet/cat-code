import type { ToolUseContext } from '../../Tool.js'

type Lane = { backgrounds: number; pending: number; tail: Promise<void>; reads: Set<Promise<void>> }
export type CodeModeToolSlot = {
  release(): void
  waitForExclusive(): Promise<void> | undefined
  beginExecution(read: boolean): void
}
const lanes = new WeakMap<object, Lane>()
type ReceiptOwner = NonNullable<ToolUseContext['interruptedToolRun']>
const cancelling = new WeakMap<ReceiptOwner, Promise<void>>()

/** A detached Script has just transferred its iterator to its receipt owner.
 * A previously queued sibling can give the cancellation a chance to finish
 * saving, without ever releasing work past an unresolved receipt. */
export function markCodeModeCancellation(receipts: ReceiptOwner) {
  if (!receipts.ownPending) return
  const pending = receipts.whenSettled()
  cancelling.set(receipts, pending)
  void pending.then(() => {
    if (cancelling.get(receipts) === pending) cancelling.delete(receipts)
  })
}

async function waitForCancellation(context: ToolUseContext, receipts: ReceiptOwner, aborted: Promise<void>) {
  const pending = cancelling.get(receipts)
  if (!pending || !receipts.ownPending || receipts.waitingForRetry || context.agentId ||
      !context.codeModeReceiptOwner?.isCurrent() || !context.codeModeReceiptOwner.requestCheckpoint(pending)) return
  const stop = Promise.withResolvers<void>()
  const unsubscribe = receipts.subscribe(() => {
    if (receipts.waitingForRetry) stop.resolve()
  })
  try { await Promise.race([pending, aborted, stop.promise]) }
  finally { unsubscribe() }
}
const owner = (context: ToolUseContext): object => context.interruptedToolRun ?? context.readFileState

/** Ordinary direct scheduling is unchanged unless detached code can overlap it.
 * Prepare one tool at a time. An authorized read can then continue while the
 * next read prepares. Other tools wait for those readers before preparation.
 * The REPL wrapper must never acquire this lane: its children acquire it instead.
 */
export function ownBackgroundToolLane(context: ToolUseContext): () => void {
  const key = owner(context)
  const lane = lanes.get(key) ?? { backgrounds: 0, pending: 0, tail: Promise.resolve(), reads: new Set() }
  lanes.set(key, lane)
  lane.backgrounds++
  let released = false
  return () => {
    if (released) return
    released = true
    lane.backgrounds--
    if (!lane.backgrounds && !lane.pending) lanes.delete(key)
  }
}

export async function acquireCodeModeToolLane(
  context: ToolUseContext,
  canPrepareRead?: () => boolean,
): Promise<CodeModeToolSlot | null | undefined> {
  const signal = context.abortController.signal
  if (signal.aborted) return undefined
  const key = owner(context)
  const lane = lanes.get(key)
  if (!lane) return null
  const previous = lane.tail
  const preparation = Promise.withResolvers<void>()
  const completion = Promise.withResolvers<void>()
  // A cancelled waiter can leave immediately, but its successor still waits
  // for the owner ahead of it to finish.
  lane.tail = previous.then(() => preparation.promise)
  lane.pending++
  let released = false
  const release = () => {
    if (released) return
    released = true
    lane.pending--
    lane.reads.delete(completion.promise)
    completion.resolve()
    preparation.resolve()
    if (!lane.backgrounds && !lane.pending) lanes.delete(key)
  }
  const cancelled = Promise.withResolvers<void>()
  const onAbort = () => cancelled.resolve()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await Promise.race([previous, cancelled.promise])
    if (!signal.aborted && lane.reads.size && !canPrepareRead?.()) {
      await Promise.race([Promise.all(lane.reads), cancelled.promise])
    }
    if (canPrepareRead && !signal.aborted && context.interruptedToolRun?.ownPending) {
      await waitForCancellation(context, context.interruptedToolRun, cancelled.promise)
    }
  } catch (error) {
    release()
    throw error
  } finally { signal.removeEventListener('abort', onAbort) }
  if (signal.aborted) { release(); return undefined }
  const assertExclusive = () => {
    if (lane.reads.size) throw new Error('Read overlap eligibility changed before execution. Retry the tool call.')
  }
  return {
    release,
    waitForExclusive() {
      if (!lane.reads.size) return
      // Keep this call's preparation slot while its earlier readers drain.
      // A later admission must not start a new reader or overtake this call.
      return (async () => {
        if (signal.aborted) return
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          await Promise.race([Promise.all(lane.reads), cancelled.promise])
          if (!signal.aborted) assertExclusive()
        } finally { signal.removeEventListener('abort', onAbort) }
      })()
    },
    beginExecution(read) {
      if (!read) {
        assertExclusive()
        return
      }
      if (released) return
      lane.reads.add(completion.promise)
      preparation.resolve()
    },
  }
}
