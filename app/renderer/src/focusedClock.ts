import { createContext, useEffect, useState } from 'react'

/** Only time-dependent text reads this value; a step's lines stay outside clock renders. */
export const FocusedClockContext = createContext(0)

export function useLiveClock(live: boolean): number {
  const [, setNow] = useState(Date.now)
  useEffect(() => {
    if (!live) return
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = () => {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
    }
    const sync = () => {
      stop()
      if (document.visibilityState === 'hidden') return
      setNow(Date.now())
      // Elapsed labels use whole seconds. The 1.5s output gate can wait until
      // the next tick; stream updates still render independently of this clock.
      timer = setInterval(() => setNow(Date.now()), 1000)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [live])
  // Prop updates need current time even while hidden or after the clock stops.
  return Date.now()
}
