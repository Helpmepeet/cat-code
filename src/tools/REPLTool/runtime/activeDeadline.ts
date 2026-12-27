/** Counts runnable wall time. A suspended owner retains its remaining budget. */
export function activeDeadline(durationMs: number, onExpiry: () => void) {
  let remaining = durationMs
  let began: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let ended = false
  function dispose() {
    ended = true
    began = undefined
    clearTimeout(timer)
    timer = undefined
  }
  function expire() {
    if (ended) return
    dispose()
    onExpiry()
  }
  function schedule(delayMs: number) {
    const scheduled = setTimeout(() => {
      if (timer !== scheduled || began === undefined) return
      // Check the runnable clock again when the event loop delivers the timer.
      const left = remaining - (performance.now() - began)
      if (left <= 0) expire()
      else schedule(left)
    }, Math.max(1, Math.ceil(delayMs)))
    timer = scheduled
  }
  return {
    expireIfActive() {
      if (began !== undefined) expire()
    },
    extend(ms: number) {
      if (ended || ms <= 0) return
      const running = began !== undefined
      if (!this.pause()) return
      remaining += ms
      if (running) this.resume()
    },
    pause(): boolean {
      if (began === undefined) return !ended
      remaining -= performance.now() - began
      began = undefined
      clearTimeout(timer)
      timer = undefined
      // The worker acknowledgement can win the event-loop race with an
      // already-due timer. It still cannot extend an exhausted budget.
      if (remaining <= 0) expire()
      return !ended
    },
    resume() {
      if (ended || began !== undefined) return
      began = performance.now()
      schedule(remaining)
    },
    dispose,
  }
}
