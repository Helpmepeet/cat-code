import { memo, useCallback, useContext, useId, useMemo, useState } from 'react'
import { AutoModeReviewMark } from './AutoModeReviewMark.js'
import { visibleAutoModeReason } from './autoModeReview.js'
import { browserToolView, type BrowserToolView, type SessionBrowserTool } from './browserToolPresentation.js'
import { focusedCallPhase } from './focusedCallText.js'
import type { FocusedCall } from './focusedLive.js'
import { ImagePreview } from './ImagePreview.js'
import { RetainToolCardAncestorsContext, useToolCardExpanded } from './toolCardExpansion.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import type { ToolResultImageProjection } from './transcriptProjector.js'
import { FocusedTurnSettledContext } from './transcriptMode.js'
import './browserToolRow.css'

function BrowserIcon({ tool }: { tool: SessionBrowserTool }) {
  return <svg className="browser-tool-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"
    fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    {tool === 'BrowserNavigate' ? <><circle cx="8" cy="8" r="6" /><path d="M2 8h12M8 2c3.4 3.25 3.4 8.75 0 12-3.4-3.25-3.4-8.75 0-12Z" /></>
      : tool === 'BrowserRead' ? <><rect x="2" y="2.5" width="12" height="11" rx="1.7" /><path d="M2 5.5h12M5 8.5h6M5 11h4" /></>
      : tool === 'BrowserAct' ? <path d="M3 1.3 13.2 9H8.8l2.1 4.6-2.4 1.1-2.1-4.6L3 13.2Z" />
      : <><path d="M3 4.5h2L6.2 3h3.6L11 4.5h2a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3H3a1.3 1.3 0 0 1-1.3-1.3v-6A1.3 1.3 0 0 1 3 4.5Z" /><circle cx="8" cy="8.7" r="2.2" /></>}
  </svg>
}

function BrowserWords({ tool, view, expandable }: { tool: SessionBrowserTool; view: BrowserToolView; expandable?: boolean }) {
  return <>
    <span className="browser-tool-glyph" aria-hidden="true">
      <BrowserIcon tool={tool} />
      {expandable && <svg className="browser-tool-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none">
        <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      </svg>}
    </span>
    <span className="browser-tool-words">
      <span className="browser-tool-verb">{view.verb}</span>
      {view.label ? <span className="browser-tool-label" title={view.label}>{view.label}</span> : null}
      {view.arrivedAt ? <span className="browser-tool-arrow" aria-hidden="true">→</span> : null}
      {view.location ? <span className="browser-tool-path" title={view.location.title}>
        {view.location.host && <span className="browser-tool-host">{view.location.host}</span>}{view.location.path}
      </span> : null}
    </span>
    {view.meta && <span className="browser-tool-meta">{view.meta}{view.overflow && <span className="browser-tool-overflow">Horizontal overflow</span>}</span>}
  </>
}

function BrowserReadDetail({ toolUseId, tool, view }: { toolUseId: string; tool: SessionBrowserTool; view: BrowserToolView }) {
  const { expanded } = useContext(ToolsExpandedContext)
  const [open, setOpen] = useToolCardExpanded(toolUseId, expanded)
  const id = useId()
  return <>
    <button type="button" className="browser-tool-line" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
      <BrowserWords tool={tool} view={view} expandable />
    </button>
    {open && <div id={id} className="browser-tool-text" role="region" aria-label="Page text" tabIndex={0}>{view.text}</div>}
  </>
}

const BrowserScreenshotPreview = memo(function BrowserScreenshotPreview({ image }: { image: ToolResultImageProjection }) {
  const [open, setOpen] = useState(false)
  const retain = useContext(RetainToolCardAncestorsContext)
  const close = useCallback(() => setOpen(false), [])
  const src = useMemo(() => `data:${image.mediaType};base64,${image.data}`, [image])
  return <>
    <button type="button" className="browser-tool-shot" aria-label="Open screenshot" aria-haspopup="dialog" onClick={() => {
      retain?.()
      setOpen(true)
    }}>
      <img src={src} alt="" decoding="async" loading="lazy" />
    </button>
    {open && <ImagePreview src={src} label="Browser screenshot" onClose={close} />}
  </>
})

export const BrowserToolRow = memo(function BrowserToolRow({ tool, row, waiting = false, auditStatus, auditError }: {
  tool: SessionBrowserTool
  row: FocusedCall
  waiting?: boolean
  auditStatus?: string
  auditError?: string
}) {
  const settled = useContext(FocusedTurnSettledContext)
  const phase = auditStatus === 'unknown' ? 'unknown' : auditStatus === 'blocked' ? 'blocked' : auditStatus === 'failed' ? 'failed'
    : row.status === 'pending' && settled && !auditStatus ? 'stopped'
    : focusedCallPhase(waiting ? { ...row, awaitingApproval: true } : row, !!row.activity)
  const reason = visibleAutoModeReason(row.autoModeReview) ?? (phase === 'blocked' || phase === 'failed' ? auditError : undefined)
  const view = useMemo(() => browserToolView(tool, row.input, phase, row.result, reason), [tool, row.input, phase, row.result, reason])
  return <div className="browser-tool" data-browser-tool={tool} data-browser-phase={phase}>
    {view.text !== undefined ? <BrowserReadDetail tool={tool} toolUseId={row.toolUseId} view={view} />
      : <div className="browser-tool-line"><BrowserWords tool={tool} view={view} /></div>}
    {row.autoModeReview && <div className="browser-tool-review"><AutoModeReviewMark review={row.autoModeReview} /></div>}
    {view.error && <div className="browser-tool-error">{view.error}</div>}
    {view.image && <BrowserScreenshotPreview image={view.image} />}
  </div>
})
