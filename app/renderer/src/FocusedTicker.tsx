import { useEffect, useRef, useState, type ReactNode } from 'react'
import { prefersReducedMotion } from './composerSendMotion.js'

/** The stylesheet's `.focused-tick-out` duration. */
const TICK_OUT_MS = 180

/** Text that changes in place leaves upward while its replacement rises in. */
export function FocusedTicker({ tickKey, className, children }: { tickKey: string; className: string; children: ReactNode }) {
  const [shown, setShown] = useState(tickKey)
  const [outgoing, setOutgoing] = useState<{ key: string; node: ReactNode } | null>(null)
  const previous = useRef<ReactNode>(children)
  if (shown !== tickKey) {
    setShown(tickKey)
    setOutgoing(prefersReducedMotion() ? null : { key: shown, node: previous.current })
  }
  useEffect(() => { previous.current = children })
  // `animationend` is not guaranteed (a hidden window, a cancelled animation),
  // so the leaving copy is also cleared once its animation would have finished.
  useEffect(() => {
    if (!outgoing) return
    const timer = setTimeout(() => setOutgoing(null), TICK_OUT_MS + 40)
    return () => clearTimeout(timer)
  }, [outgoing])
  return (
    <span className={`focused-ticker ${className}`}>
      {outgoing ? <span key={`out:${outgoing.key}`} className="focused-tick-out" aria-hidden onAnimationEnd={() => setOutgoing(null)}>{outgoing.node}</span> : null}
      <span key={`in:${tickKey}`} className={outgoing ? 'focused-tick-in' : undefined}>{children}</span>
    </span>
  )
}
