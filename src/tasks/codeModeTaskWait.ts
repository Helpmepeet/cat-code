import { AbortError } from '../utils/errors.js'

/** Waiters attach to one registered run and can leave without retaining a promise continuation. */
export function createCodeModeTaskSettlement() {
  const listeners = new Set<() => void>()
  let settled = false

  return {
    settle() {
      if (settled) return
      settled = true
      for (const listener of listeners) listener()
      listeners.clear()
    },
    async wait(timeoutMs: number, signal: AbortSignal): Promise<void> {
      if (signal.aborted) throw new AbortError()
      if (settled || timeoutMs <= 0) return

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(finish, timeoutMs)
        function finish() {
          clearTimeout(timer)
          listeners.delete(finish)
          signal.removeEventListener('abort', finish)
          if (signal.aborted) reject(new AbortError())
          else resolve()
        }

        listeners.add(finish)
        signal.addEventListener('abort', finish, { once: true })
      })
    },
  }
}
