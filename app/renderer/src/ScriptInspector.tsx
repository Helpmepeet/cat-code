import { memo, useId, useMemo, useRef, useState } from 'react'
import { codeModeForRow, type CodeModeStatus } from './codeMode.js'
import { codeModeDisplayOutput } from './codeModeDisplayOutput.js'
import { useModalFocus } from './overlayFocus.js'
import type { NestedToolUseRow, NestedTranscriptRow } from './transcriptProjector.js'

const statusLabels: Record<CodeModeStatus, string> = {
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  blocked: 'Blocked',
  cancelled: 'Stopped',
  yielded: 'Paused',
  unknown: 'Outcome unknown',
}

function selectScripts(rows: readonly NestedTranscriptRow[]): NestedToolUseRow[] {
  const scripts: NestedToolUseRow[] = []
  const pending = [...rows].reverse()
  while (pending.length) {
    const row = pending.pop()!
    if (row.kind === 'tool-use' && row.toolName === 'REPL') scripts.push(row)
    for (let i = row.children.length - 1; i >= 0; i--) pending.push(row.children[i]!)
  }
  return scripts.reverse()
}

function scriptDescription(row: NestedToolUseRow): string {
  const description = codeModeForRow(row)?.description ?? row.input.description
  return typeof description === 'string' && description.trim() ? description.trim() : 'Script'
}

function InspectorText({ text, limit }: { text: string; limit: number }) {
  const truncated = text.length > limit
  return <>
    <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-shell-seam p-3 font-mono text-xs text-text-primary">
      {truncated ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') : text}
    </pre>
    {truncated ? <p className="text-xs text-text-muted">Display limit reached. The remaining text is hidden.</p> : null}
  </>
}

const ScriptDetails = memo(function ScriptDetails({ row }: { row: NestedToolUseRow }) {
  const receipt = codeModeForRow(row)
  const source = receipt?.code || (typeof row.input.code === 'string' ? row.input.code : null)
  const error = receipt?.error
  // Render only the correlated parent receipt. Child and live output may contain
  // text that an output hook withheld from the Script result.
  const storedReceipt = row.result?.codeMode
  const output = receipt && storedReceipt && receipt.status !== 'running'
    ? codeModeDisplayOutput(storedReceipt, new Set(error ? [error] : []))
    : ''

  return <div className="min-h-0 space-y-4 overflow-auto px-5 pb-5">
    <section>
      <h3 className="mb-2 text-sm font-medium text-text-primary">Source</h3>
      {source ? <InspectorText text={source} limit={128 * 1024} /> :
        <p className="text-xs text-text-muted">{source === '' ? 'The source is empty.' : 'Source is unavailable in the loaded transcript.'}</p>}
    </section>
    <section>
      <h3 className="mb-2 text-sm font-medium text-text-primary">Outcome</h3>
      {receipt ? <p className="mb-2 text-xs font-medium text-text-primary">{statusLabels[receipt.status]}</p> : null}
      {error ? <InspectorText text={receipt?.line ? `Line ${receipt.line}\n${error}` : error} limit={4096} /> : null}
      {output && output.trim() !== error?.trim() ? <InspectorText text={output} limit={256 * 1024} /> : null}
      {!output && !error ? <p className="text-xs text-text-muted">
        {receipt?.status === 'running' ? 'The final result is pending.' : receipt ? 'No output was recorded.' : 'No Script receipt is available in the loaded transcript.'}
      </p> : null}
    </section>
  </div>
// A child's streaming row can change while the source and reviewed result
// stay identical. Avoid re-rendering either large text block in that case.
}, (before, after) => before.row.input === after.row.input &&
  before.row.toolUseId === after.row.toolUseId && before.row.result?.codeMode === after.row.result?.codeMode)

// Output-only activity updates the Focused line while leaving these rows intact.
export const ScriptInspector = memo(function ScriptInspector({ rows, onClose }: { rows: readonly NestedTranscriptRow[]; onClose: () => void }) {
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const scripts = useMemo(() => selectScripts(rows), [rows])
  const [selectedId, setSelectedId] = useState<string | undefined>(scripts[0]?.id)
  const selected = scripts.find(row => row.id === selectedId) ?? scripts[0]
  const historyIncomplete = rows[0]?.kind === 'history-boundary'
  useModalFocus({ open: true, containerRef: dialogRef, onEscape: onClose })

  return <>
    <div className="fixed inset-0 z-[80] bg-scrim" aria-hidden="true" onClick={onClose} />
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
      className="animate-drawer-in fixed inset-y-0 right-0 z-[81] flex w-[min(680px,92vw)] flex-col border-l border-shell-seam bg-surface-panel shadow-[var(--elev-drawer)]">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-shell-seam px-5 py-4">
        <h2 id={titleId} className="text-sm font-semibold text-text-primary">Inspect Scripts</h2>
        <button type="button" aria-label="Close Script inspector" onClick={onClose}
          className="h-[26px] w-[26px] rounded border border-shell-seam text-base text-text-subtle hover:text-text-primary">×</button>
      </header>
      <div className="shrink-0 space-y-3 px-5 py-4">
        {historyIncomplete ? <p className="text-xs text-text-muted">Earlier history is missing from this view.</p> : null}
        {selected ? <label className="flex items-center gap-2 text-sm text-text-primary">
          Script
          <select className="min-w-0 flex-1 rounded border border-shell-seam bg-surface-panel p-2" value={selected.id}
            onChange={event => setSelectedId(event.target.value)}>
            {scripts.map((row, index) => <option key={row.id} value={row.id}>{scripts.length - index}. {scriptDescription(row)}</option>)}
          </select>
        </label> : <p className="text-xs text-text-muted">No Scripts in the loaded transcript.</p>}
      </div>
      {selected ? <ScriptDetails key={selected.id} row={selected} /> : null}
    </div>
  </>
})
