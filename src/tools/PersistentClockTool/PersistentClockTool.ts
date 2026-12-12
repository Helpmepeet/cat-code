import { z } from 'zod/v4'
import { buildTool } from '../../Tool.js'
import { CLOCK_SLEEP, CLOCK_TIME } from '../../utils/clockToolNames.js'
import { formatPersistentUtc, validUtc } from '../../utils/persistentMode.js'
import { subscribeToCommandQueue } from '../../utils/messageQueueManager.js'

export const MAX_CLOCK_SLEEP_MS = 43_200_000

export type PersistentClockContext = {
  utcNow: () => number
  hasInput: () => boolean
  onRest?: (until: number | null) => void
}

export function waitForPersistentActivity(
  durationMs: number,
  signal: AbortSignal,
  hasActivity: () => boolean,
  subscribe: (listener: () => void) => () => void,
  onWait?: () => void,
  monotonicNow = () => performance.now(),
): Promise<{ elapsed_ms: number; interrupted: boolean }> {
  const started = monotonicNow()
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let done = false
    function finish(interrupted: boolean, error?: unknown) {
      if (done) return
      done = true
      clearTimeout(timer)
      unsubscribe()
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(signal.reason)
      else if (error !== undefined) reject(error)
      else resolve({ elapsed_ms: Math.round(monotonicNow() - started), interrupted })
    }
    const cancel = () => finish(true)
    const wake = () => { if (hasActivity()) finish(true) }
    const unsubscribe = subscribe(wake)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    else if (hasActivity()) finish(true)
    else {
      timer = setTimeout(() => finish(false), durationMs)
      try { onWait?.() } catch (error) { finish(true, error) }
    }
  })
}

const presentation = {
  maxResultSizeChars: 1024,
  isReadOnly: () => true,
  renderToolUseMessage: () => null,
}

export const PersistentCurrentTimeTool = buildTool({
  ...presentation,
  name: CLOCK_TIME,
  userFacingName: () => 'Current time',
  inputSchema: z.strictObject({}),
  async description() { return 'Get the current UTC time.' },
  async prompt() { return 'Get the current UTC time.' },
  isConcurrencySafe: () => true,
  async call(_input, context) {
    const clock = context.persistentClock
    if (!clock || context.agentId) throw new Error('The clock is available during a Persistent turn.')
    const now = clock.utcNow()
    if (!validUtc(now)) throw new Error('Current UTC time is unavailable.')
    return { data: formatPersistentUtc(now) }
  },
  mapToolResultToToolResultBlockParam(data, id) {
    return { type: 'tool_result', tool_use_id: id, content: data }
  },
})

export const PersistentSleepTool = buildTool({
  ...presentation,
  name: CLOCK_SLEEP,
  userFacingName: () => 'Rest',
  inputSchema: z.strictObject({ duration_ms: z.number().int().min(1).max(MAX_CLOCK_SLEEP_MS) }),
  async description() { return 'Rest for the given duration in milliseconds, waking early on new input or a completed background task. Returns elapsed milliseconds.' },
  async prompt() { return 'Rest while waiting for an external event. New input or a background result can wake the turn early.' },
  async call({ duration_ms }, context) {
    const clock = context.persistentClock
    if (!clock || context.agentId) throw new Error('The clock is available during a Persistent turn.')
    const host = context.codeModeHost
    let resting = false
    try {
      const data = await waitForPersistentActivity(
        duration_ms,
        context.abortController.signal,
        () => clock.hasInput() || host?.hasPendingBackgroundModelOutput() === true,
        listener => {
          const unsubscribeQueue = subscribeToCommandQueue(listener)
          const unsubscribeHost = host?.subscribeBackgroundModelOutput(listener)
          return () => { unsubscribeQueue(); unsubscribeHost?.() }
        },
        () => {
          resting = true
          const now = clock.utcNow()
          clock.onRest?.((validUtc(now) ? now : Date.now()) + duration_ms)
        },
      )
      context.abortController.signal.throwIfAborted()
      return { data }
    } finally {
      if (resting) clock.onRest?.(null)
    }
  },
  mapToolResultToToolResultBlockParam(data, id) {
    return { type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) }
  },
})
