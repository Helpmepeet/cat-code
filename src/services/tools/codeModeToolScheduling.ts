import type { ToolUseContext } from '../../Tool.js'

type Child = { cellId: string; toolUseId: string; toolName: string }
type ReadBarrier = { child?: Child; stillSafe?: () => boolean }
type Lane = {
  backgrounds: number
  pending: number
  tail: Promise<void>
  reads: Map<Promise<void>, ReadBarrier>
  preparing: Map<Promise<void>, Child | undefined>
  exclusive?: Child
}
export type CodeModeToolSlot = {
  release(): void
  allowReads(stillSafe?: () => boolean): void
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

/** Only actual read slots qualify, not a tool name or a past approval. */
export function codeModeReadSlotsCover(context: ToolUseContext, cellId: string, toolUseIds: readonly string[]): boolean {
  const reads = lanes.get(owner(context))?.reads
  if (!reads?.size || !toolUseIds.length) return false
  const released = new Set<string>()
  for (const { child, stillSafe } of reads.values()) {
    if (!stillSafe && child?.cellId === cellId) released.add(child.toolUseId)
  }
  return toolUseIds.every(id => released.has(id))
}

/** Ordinary direct scheduling is unchanged unless detached code can overlap it.
 * Prepare one tool at a time. An authorized read can then continue while the
 * next read prepares. Other tools wait for those readers before preparation.
 * The REPL wrapper must never acquire this lane: its children acquire it instead.
 */
export function ownBackgroundToolLane(context: ToolUseContext): () => void {
  const key = owner(context)
  const lane = lanes.get(key) ?? { backgrounds: 0, pending: 0, tail: Promise.resolve(), reads: new Map(), preparing: new Map() }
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
  child?: Child,
): Promise<CodeModeToolSlot | null | undefined> {
  const signal = context.abortController.signal
  if (signal.aborted) return undefined
  const key = owner(context)
  const lane = lanes.get(key)
  if (!lane) return null
  const reportWait = (blocker?: Child) => child && context.codeModeHost?.setToolWait(
    child.cellId, child.toolUseId, child.toolName, blocker?.cellId,
  )
  const ahead = lane.preparing.size
  const blocker = ahead === 1 ? lane.preparing.values().next().value : undefined
  const previous = lane.tail
  const preparation = Promise.withResolvers<void>()
  const completion = Promise.withResolvers<void>()
  // A cancelled waiter can leave immediately, but its successor still waits
  // for the owner ahead of it to finish.
  lane.tail = previous.then(() => preparation.promise)
  lane.pending++
  lane.preparing.set(completion.promise, child)
  let released = false
  const release = () => {
    if (released) return
    released = true
    lane.pending--
    lane.preparing.delete(completion.promise)
    if (child && lane.exclusive === child) lane.exclusive = undefined
    lane.reads.delete(completion.promise)
    completion.resolve()
    preparation.resolve()
    if (!lane.backgrounds && !lane.pending) lanes.delete(key)
  }
  const openPreparation = (stillSafe?: () => boolean) => {
    if (released) return
    lane.preparing.delete(completion.promise)
    lane.reads.set(completion.promise, { child, stillSafe })
    preparation.resolve()
  }
  // A managed shell keeps the write barrier, even when it opens preparation
  // for readers. The normal read classification governs Bash and native calls.
  const blocksRead = ({ stillSafe }: ReadBarrier) => stillSafe?.() === false
  const cancelled = Promise.withResolvers<void>()
  const onAbort = () => cancelled.resolve()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const clear = ahead > 0 ? reportWait(blocker) : undefined
    try { await Promise.race([previous, cancelled.promise]) }
    finally { clear?.() }
    while (!signal.aborted && lane.reads.size) {
      const prepareRead = canPrepareRead?.()
      const blockers = [...lane.reads].filter(([, active]) => !prepareRead || blocksRead(active))
      if (!blockers.length) break
      const clear = reportWait(blockers.length === 1 ? blockers[0]?.[1].child : lane.exclusive)
      try { await Promise.race([Promise.all(blockers.map(([completed]) => completed)), cancelled.promise]) }
      finally { clear?.() }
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
    allowReads: (stillSafe = () => true) => openPreparation(stillSafe),
    waitForExclusive() {
      if (!lane.reads.size) return
      // Keep this call's preparation slot while its earlier readers drain.
      // A later admission must not start a new reader or overtake this call.
      return (async () => {
        if (signal.aborted) return
        signal.addEventListener('abort', onAbort, { once: true })
        const clear = reportWait(lane.exclusive)
        try {
          await Promise.race([Promise.all(lane.reads.keys()), cancelled.promise])
          if (!signal.aborted) assertExclusive()
        } finally {
          clear?.()
          signal.removeEventListener('abort', onAbort)
        }
      })()
    },
    beginExecution(read) {
      if (!read) {
        assertExclusive()
        lane.exclusive = child
      } else {
        if ([...lane.reads.values()].some(blocksRead)) {
          throw new Error('Read overlap eligibility changed before execution. Retry the tool call.')
        }
        openPreparation()
      }
    },
  }
}
