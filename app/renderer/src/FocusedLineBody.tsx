import { memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ToolActivity } from '../../../src/app-runtime/toolActivityContract.js'
import { highlightedWordSegments } from './diffHighlight.js'
import { selectDiffRows, selectRowWordSegments, type DiffRow } from './diffRowModel.js'
import { localhostPreviewHostPort } from '../../shared/filePreview.js'
import { useFilePaneOpener } from './filePaneContext.js'
import type { StepLine } from './stepTimeline.js'
import { firstLocalhostUrlInOutput } from './transcriptFileLinks.js'
import { focusedSearchRows, hitSegments, shownOutput, toolErrorText } from './focusedLineText.js'
import { parseReadSource, readSourceLanguage } from './readSource.js'
import { selectHighlightedSourceRows } from './sourceHighlight.js'
import { useToast } from './toastContext.js'
import { WORD_DIM_CLASS, WORD_EMPH_CLASS } from './toolCardPalette.js'
import { ToolOutputContext } from './toolOutputPanel.js'
import { FocusedNamedCallContext } from './transcriptMode.js'
import type { NestedTranscriptRow, ToolDiffProjection } from './transcriptProjector.js'
import { logLineClass } from './transcriptViewModel.js'
import { VirtualLineList } from './VirtualLineList.js'

const SCROLLER = 'focused-box-lines'
const FAILURE = /^\(fail\) |^\s*(?:error|Error)\b.*:|^\s*(?:[ℹ#] fail )?[1-9]\d* fail\b/

/** A line is what the agent did. This box is what came back. */
export const FocusedLineBody = memo(function FocusedLineBody({ line, activity, renderRows }: {
  line: StepLine
  /** A running command's newest output. */
  activity?: ToolActivity
  renderRows: (rows: readonly NestedTranscriptRow[], narration: boolean) => ReactNode
}) {
  const openOutput = useContext(ToolOutputContext)
  const content = line.row.result?.content ?? ''
  if (line.kind === 'row') {
    return <FocusedNamedCallContext.Provider value={line.row.toolUseId}><div className="focused-step-body">{renderRows([line.row], false)}</div></FocusedNamedCallContext.Provider>
  }
  if (line.kind === 'file') {
    if (line.diff?.hunks.length) return <Box label="Copy changes" text={() => diffText(line.diff!)}><DiffLines diff={line.diff} /></Box>
    return <Note>{line.state === 'failed' ? toolErrorText(line.reason ?? content) : line.deleted ? 'File deleted' : 'Changed, but the lines were not recorded'}</Note>
  }
  // A large result is saved to a file and only its preview is here.
  const full = openOutput && /<persisted-output>|^Output too large/m.test(content)
    ? <button type="button" className="focused-box-full" onClick={() => openOutput(line.row)}>Open full output</button> : null
  if (line.kind === 'command') {
    const command = line.command.trim() === line.short ? null : line.command
    if (line.savedOutput) return <Box command={command}><Note bare>Output saved to {line.savedOutput.path}</Note></Box>
    const output = shownOutput(line.state === 'running' ? activity?.output ?? '' : content)
    if (!output) return <Box command={command}><Note bare>{line.state === 'running' || line.state === 'background' ? 'No output yet' : 'No output'}</Note></Box>
    return <Box command={command} label="Copy output" text={() => line.state === 'running' ? output : content} footer={<>{full}<OpenServer content={content} sessionId={line.row.sessionId} /></>}>
      <OutputLines output={output} findFailure={line.verdict.tone === 'bad'} />
    </Box>
  }
  const own = line.output ?? content
  if (!own.trim()) return <Note>{line.state === 'running' ? 'No output yet' : 'No output'}</Note>
  const failed = line.state === 'failed'
  // Without its own part of the output, a read or search shows what the whole command printed.
  const whole = failed || line.verb === 'Listed' || line.output === null && line.row.toolFamily === 'bash'
  return <Box label="Copy" text={() => line.verb === 'Read' && !whole ? parseReadSource(own).lines.join('\n') : own} footer={full}>
    {whole ? <OutputLines output={failed ? toolErrorText(own) : own} findFailure={false} />
      : line.verb === 'Read' ? <SourceLines content={own} path={line.target} />
      : <SearchLines output={own} pattern={line.target} path={line.where.length === 1 ? line.where[0]! : null} />}
  </Box>
})

/** A page the command started, opened beside the chat. */
function OpenServer({ content, sessionId }: { content: string; sessionId: string }) {
  const opener = useFilePaneOpener()
  const toast = useToast()
  const url = useMemo(() => firstLocalhostUrlInOutput(content), [content])
  if (!opener || !url) return null
  return <button type="button" className="focused-box-full" onClick={event => {
    void opener(sessionId, url, { external: event.metaKey }).then(result => {
      if (!result.ok) toast(result.message, { tone: 'warn' })
    }).catch(() => toast('Could not open this page', { tone: 'warn' }))
  }}>Open {localhostPreviewHostPort(url) ?? url}</button>
}

function Note({ children, bare = false }: { children: ReactNode; bare?: boolean }) {
  return bare ? <div className="focused-box-note">{children}</div> : <div className="focused-box"><div className="focused-box-note">{children}</div></div>
}

function Box({ label, text, command = null, footer = null, children }: {
  label?: string; text?: () => string; command?: string | null; footer?: ReactNode; children: ReactNode
}) {
  return <div className="focused-box">
    <div className="focused-box-actions">
      {command !== null ? <CopyButton label="Copy command" text={() => command} words /> : null}
      {text ? <CopyButton label={label ?? 'Copy'} text={text} /> : null}
    </div>
    {children}
    {footer}
  </div>
}

export function CopyButton({ label, text, words = false }: { label: string; text: () => string; words?: boolean }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const toast = useToast()
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  const copy = () => {
    void Promise.resolve(navigator.clipboard?.writeText(text())).then(() => {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable')
      setCopied(true)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1300)
    }).catch(() => toast('Could not copy', { tone: 'warn' }))
  }
  return <button type="button" className={words ? 'focused-copy focused-copy-words' : 'focused-copy'} data-copied={copied ? '' : undefined}
    aria-label={copied ? 'Copied' : label} title={label} onClick={copy}>
    {words ? copied ? 'Copied' : label : <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={copied ? 2.5 : 2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {copied ? <path d="M20 6 9 17l-5-5" /> : <><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>}
    </svg>}
  </button>
}

function OutputLines({ output, findFailure }: { output: string; findFailure: boolean }) {
  const lines = useMemo(() => output.replace(/\n$/, '').split('\n'), [output])
  const failure = useMemo(() => findFailure ? lines.findIndex(line => FAILURE.test(line)) : -1, [lines, findFailure])
  return <VirtualLineList lines={lines} className={SCROLLER} activeIndex={failure < 0 ? null : Math.max(0, failure - 2)} align="start"
    renderLine={text => <div className={logLineClass(text)}>{text || ' '}</div>} />
}

function SourceLines({ content, path }: { content: string; path: string }) {
  const lines = useMemo(() => parseReadSource(content.replace(/\n$/, '')).lines, [content])
  const coloured = useMemo(() => selectHighlightedSourceRows(lines, readSourceLanguage(path)), [lines, path])
  return <VirtualLineList lines={lines} className={SCROLLER + ' hljs'} activeIndex={null} renderLine={(text, index) => <div>{coloured?.[index] ?? (text || ' ')}</div>} />
}

function SearchLines({ output, pattern, path }: { output: string; pattern: string; path: string | null }) {
  const rows = useMemo(() => focusedSearchRows(output, path), [output, path])
  const texts = useMemo(() => rows.map(row => row.text), [rows])
  return <VirtualLineList lines={texts} className={SCROLLER + ' hljs'} activeIndex={null} renderLine={(text, index) => {
    const row = rows[index]!
    if (row.kind === 'file') return <div className="focused-box-file">{text}</div>
    const segments = row.kind === 'match' ? hitSegments(text, pattern) : null
    const body = row.coloured ?? text
    return <div className={row.kind === 'context' ? 'focused-box-context' : undefined}>
      {segments ? highlightedWordSegments(Array.isArray(body) ? body : [body], segments, 'focused-hit', '') : body || ' '}
    </div>
  }} />
}

const SIGN = { add: '+', del: '−', ctx: '' } as const
const diffText = (diff: ToolDiffProjection) => diff.hunks.map(hunk => hunk.lines.join('\n')).join('\n\n')

function DiffLines({ diff }: { diff: ToolDiffProjection }) {
  const rows = useMemo(() => selectDiffRows(diff), [diff])
  const bodies = useMemo(() => rows.map(row => row.kind === 'ctx' ? row.body.slice(1) : row.body), [rows])
  const coloured = useMemo(() => selectHighlightedSourceRows(bodies, readSourceLanguage(diff.filePath)), [bodies, diff.filePath])
  return <VirtualLineList lines={bodies} className={SCROLLER + ' focused-box-diff'} activeIndex={null}
    renderBeforeIndex={index => index > 0 && rows[index]!.hunkIndex !== rows[index - 1]!.hunkIndex ? <div className="focused-box-gap" aria-hidden>···</div> : null}
    renderLine={(text, index) => <DiffLine row={rows[index]!} rows={rows} index={index} body={coloured?.[index] ?? text} />} />
}

function DiffLine({ row, rows, index, body }: { row: DiffRow; rows: readonly DiffRow[]; index: number; body: ReactNode }) {
  const segments = row.kind === 'ctx' ? null : selectRowWordSegments(rows, index)
  const side = row.kind === 'del' ? 'del' : 'add'
  return <div className="focused-diff-row" data-kind={row.kind}>
    <span className="focused-diff-sign" aria-hidden={row.kind === 'ctx' ? true : undefined}>{SIGN[row.kind]}</span>
    <span className="hljs">{segments ? highlightedWordSegments(Array.isArray(body) ? body : [body], segments, WORD_EMPH_CLASS[side], WORD_DIM_CLASS[side]) : body || ' '}</span>
  </div>
}
