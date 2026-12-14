import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { CodeCopyButton } from './CodeCopyButton.js'

export function ScriptPermissionWell({ source, line, disabled, heldCommand, children }: {
  source: string
  line?: number
  disabled: boolean
  heldCommand?: string
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const lines = useMemo(() => source.split(/\r?\n/), [source])
  const pausedLine = line && Number.isInteger(line) && line > 0 && line <= lines.length ? line : undefined
  const previewId = useId()
  const scroller = useRef<HTMLPreElement>(null)
  const pausedRow = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const view = scroller.current
    const row = pausedRow.current
    if (view && row) view.scrollTop = Math.max(0, row.offsetTop - (view.clientHeight - row.offsetHeight) / 2)
  }, [expanded, source, pausedLine])

  return <fieldset className="command-permission-shell" disabled={disabled} data-window-recess>
    {expanded ? <pre ref={scroller} id={previewId} className="command-permission-script" tabIndex={0} aria-label="Script source"><code>
      {lines.map((text, index) => {
        const number = index + 1
        const paused = number === pausedLine
        return <span key={index} ref={paused ? pausedRow : undefined} className="command-permission-script-row"
          data-paused={paused || undefined} data-before-pause={pausedLine !== undefined && number < pausedLine || undefined}>
          <span className="command-permission-script-gutter" aria-hidden>{number}</span>
          <span className="command-permission-script-code">{text || ' '}</span>
        </span>
      })}
    </code></pre> : <div id={previewId}>{children}</div>}
    {expanded ? <CodeCopyButton key="script" code={source} copyLabel="Copy script" />
      : heldCommand !== undefined ? <CodeCopyButton key="command" code={heldCommand} copyLabel="Copy command" /> : null}
    <button type="button" className="command-permission-fold" aria-controls={previewId} aria-expanded={expanded}
      onClick={() => setExpanded(open => !open)}>
      <span>{expanded ? 'Show held command only' : `Show script (${lines.length} ${lines.length === 1 ? 'line' : 'lines'})`}</span>
      {expanded && pausedLine !== undefined ? <span className="command-permission-fold-meta">paused at line {pausedLine}</span> : null}
    </button>
  </fieldset>
}
