import { useContext, type ReactNode } from 'react'
import { FilePathMenuContext } from './filePathActions.js'
import { useToolCardExpanded } from './toolCardExpansion.js'
import { selectedTextInside } from './transcriptPaneFiles.js'
import { deriveTarget, displayFilePath } from './transcriptToolTarget.js'
import type { NestedToolUseRow, ToolFamily } from './transcriptProjector.js'
import { FAMILY_STYLE } from './toolCardPalette.js'

const STATUS_LABELS: Record<string, string> = {
  completed: 'Completed', failed: 'Failed', blocked: 'Blocked', cancelled: 'Stopped',
  running: 'Running', unknown: 'Outcome unknown',
}

export function CodeModeDot({ status, pulse }: { status?: string; pulse?: boolean }) {
  const label = status && STATUS_LABELS[status]
  return <span className={`code-mode-dot${status ? ` code-mode-dot-${status}` : ''}${pulse ? ' animate-pulse' : ''}`}
    role={label ? 'img' : undefined} aria-label={label || undefined} aria-hidden={label ? undefined : true} />
}

function CodeModeCaret({ open }: { open: boolean }) {
  return <svg className={`code-mode-caret${open ? ' is-open' : ''}`} viewBox="0 0 10 10" aria-hidden>
    <path d="M3.5 1.8 6.7 5 3.5 8.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
  </svg>
}

export function CodeModePath({ path, sessionId, cwd, prefix = '' }: {
  path: string; sessionId: NestedToolUseRow['sessionId']; cwd: string | null; prefix?: string
}) {
  const fileMenu = useContext(FilePathMenuContext)
  const relative = displayFilePath(path, cwd)
  const shown = relative.startsWith(prefix) ? relative.slice(prefix.length) : relative
  const at = Math.max(shown.lastIndexOf('/'), shown.lastIndexOf('\\')) + 1
  return <span className="code-mode-path" title={path} data-file-actions=""
    onContextMenu={event => {
      if (!fileMenu || selectedTextInside(event.currentTarget)) return
      event.preventDefault()
      event.stopPropagation()
      fileMenu.openFilePathMenu({ type: 'pointer', x: event.clientX, y: event.clientY },
        path, sessionId, cwd ? { sourceCwd: cwd } : undefined)
    }}>
    {at > 0 ? <span className="code-mode-path-dir">{shown.slice(0, at)}</span> : null}
    <span className="code-mode-path-base">{shown.slice(at) || shown}</span>
  </span>
}

export function CodeModeStepHeader({ className, expanded, onToggle, family, label, digest, status, outcomeLabel, phase, review,
  fileOpen, pulse }: {
  className: string; expanded: boolean; onToggle?(): void; family?: ToolFamily; label: ReactNode
  digest?: ReactNode; status?: string; outcomeLabel?: string; phase?: string; review?: ReactNode
  fileOpen?: ReactNode; pulse?: boolean
}) {
  const mark = family && FAMILY_STYLE[family]
  const Head = onToggle ? 'button' : 'div'
  return <div className={`code-mode-step-header ${className}`}>
    <Head className="code-mode-member" {...(onToggle ? { type: 'button' as const, 'aria-expanded': expanded, onClick: onToggle } : {})}>
      {onToggle ? <CodeModeCaret open={expanded} /> : <span className="code-mode-caret" aria-hidden />}
      {mark ? <span className={`code-mode-member-mark ${mark.color}`} aria-hidden>{mark.mark}</span> : null}
      <span className="code-mode-member-target">{label}</span>
      {digest ? <span className="code-mode-member-digest">{digest}</span> : null}
      {outcomeLabel || status === 'failed' ? <span className="code-mode-status">{outcomeLabel ?? 'Failed'}</span> : null}
    </Head>
    {review}
    {status === 'not-run' || status === 'skipped' || status === 'held' ? <span className="code-mode-not-run-note">{status === 'held' ? 'Held' : status === 'skipped' ? 'Skipped' : 'Not run'}</span>
      : phase ? <span className="code-mode-member-status">{phase}</span>
        : status === 'blocked' || status === 'unknown' || status === 'cancelled' ? <span className="code-mode-status">{STATUS_LABELS[status]}</span> : null}
    {fileOpen}
    {status === 'running' ? <CodeModeDot status={status} pulse={pulse} /> : null}
  </div>
}

export function CodeModeNotRunMember({ row, file, cwd, status }: {
  row: NestedToolUseRow; file: string | null; cwd: string | null; status: 'held' | 'not-run' | 'skipped'
}) {
  const [open, setOpen] = useToolCardExpanded(row.toolUseId, false)
  return <>
    {row.codeModeInputOmitted ? <div className="code-mode-input-note">Final input is too large to display</div> : null}
    <CodeModeStepHeader className="code-mode-single" expanded={open} onToggle={() => setOpen(!open)}
      family={row.toolFamily} status={status}
      label={file ? <CodeModePath path={file} cwd={cwd} sessionId={row.sessionId} />
        : <span className="code-mode-member-main">{deriveTarget(row, cwd)}</span>} />
    {open ? <div className="code-mode-member-body">
      <div className="code-mode-not-run-explanation">{status === 'held' ? 'Auto Mode held this call while reviewing the Script. This call did not run.'
        : status === 'skipped' ? 'You skipped this call.' : <>The script stopped before this {row.toolFamily === 'bash' ? 'command' : 'step'} could run.</>}</div>
    </div> : null}
  </>
}
