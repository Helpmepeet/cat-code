import { memo, useContext, useEffect, useState, type ReactNode } from 'react'
import type { ToolActivity } from '../../../src/app-runtime/toolActivityContract.js'
import { AutoModeReviewMark, ReviewShield } from './AutoModeReviewMark.js'
import { FocusedClockContext } from './focusedClock.js'
import { focusedCallLine, focusedCallMark, type FocusedCallContext } from './focusedCallText.js'
import { duration } from './focusedLive.js'
import { FocusedLineBody } from './FocusedLineBody.js'
import { toolErrorText } from './focusedLineText.js'
import { shellTokens } from './focusedShell.js'
import { REFUSED, type StepLine } from './stepTimeline.js'
import { useToolCardExpanded, useToolCardExpansionStore } from './toolCardExpansion.js'
import { FocusedTurnSettledContext } from './transcriptMode.js'
import { AgentRevealContext, containsAgentTool } from './transcriptAgentReveal.js'
import type { FocusedLiveState, NestedTranscriptRow } from './transcriptProjector.js'

type RenderRows = (rows: readonly NestedTranscriptRow[], narration: boolean) => ReactNode

/** A step longer than this folds the lines past it, where they are. */
const SHOWN_LINES = 7
const MIN_FOLD = 3

/**
 * Everything one step did, in order. A long step folds quiet lines in place and
 * keeps the ones that need the reader, so nothing moves past anything else.
 */
export const FocusedStepLines = memo(function FocusedStepLines({ lines, liveState, callContext, renderRows, showAll = false }: {
  lines: readonly StepLine[]
  liveState: FocusedLiveState | null
  callContext: FocusedCallContext
  renderRows: RenderRows
  showAll?: boolean
}) {
  const store = useToolCardExpansionStore()
  const [, setRevealed] = useState(0)
  const names = new Set<string>(), repeated = new Set<string>()
  const paths = new Set(lines.flatMap(line => line.kind === 'file' ? [line.path] : []))
  for (const path of paths) (names.has(fileName(path)) ? repeated : names).add(fileName(path))
  const parts: ReactNode[] = []
  let fold: StepLine[] = []
  const draw = (line: StepLine) => <FocusedLine key={line.key} line={line} callContext={callContext} renderRows={renderRows}
    withFolder={line.kind === 'file' && repeated.has(fileName(line.path))}
    activity={line.state === 'running' || line.state === 'reviewing' ? liveState?.activities[line.row.toolUseId] : undefined}
    awaiting={!!liveState?.awaitingApproval[line.row.toolUseId]} />
  const flush = () => {
    if (!fold.length) return
    // Kept per line, so a list that grows or settles does not fold them again.
    const shown = (line: StepLine) => 'step-line:' + line.key
    if (fold.length < MIN_FOLD || showAll || fold.some(line => store?.getDisclosureState(shown(line)))) parts.push(...fold.map(draw))
    else {
      const folded = fold
      parts.push(<button key={'fold:' + folded[0]!.key} type="button" className="focused-lines-more" onClick={() => {
        for (const line of folded) store?.setDisclosureState(shown(line), true)
        setRevealed(value => value + 1)
      }}>{folded.length} more</button>)
    }
    fold = []
  }
  lines.forEach((line, index) => {
    const quiet = line.state === 'done' && !(line.kind === 'command' && line.verdict.tone === 'bad') || line.state === 'not-run'
    // A line the reader opened or closed stays where they left it.
    if (index >= SHOWN_LINES && quiet && store?.get(line.key) === undefined && lines.length > SHOWN_LINES + MIN_FOLD - 1) fold.push(line)
    else { flush(); parts.push(draw(line)) }
  })
  flush()
  return <div className="focused-lines">{parts}</div>
})

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

const FocusedLine = memo(function FocusedLine({ line: recorded, activity, awaiting, withFolder, callContext, renderRows }: {
  line: StepLine; activity: ToolActivity | undefined; awaiting: boolean; withFolder: boolean; callContext: FocusedCallContext; renderRows: RenderRows
}) {
  // A call the turn ended on never got its result.
  const over = useContext(FocusedTurnSettledContext)
  const line: StepLine = over && (recorded.state === 'running' || recorded.state === 'reviewing') ? { ...recorded, state: 'stopped' } : recorded
  const [open, setOpen] = useToolCardExpanded(line.key, false)
  const reveal = useContext(AgentRevealContext)
  const revealed = line.kind === 'row' && reveal !== null && containsAgentTool([line.row], reveal.toolUseId)
  useEffect(() => { if (revealed) setOpen(true) }, [reveal?.sequence, revealed])
  const refused = REFUSED.has(line.state)
  const empty = line.kind === 'look' && line.state === 'done' && isEmptyLook(line)
  const canOpen = !refused && !awaiting && !empty
  const reason = line.reason && (line.state === 'blocked' || line.state === 'declined' || line.state === 'failed' && line.kind !== 'command') ? toolErrorText(line.reason) : null
  const review = line.row.autoModeReview?.scope !== 'script' && line.row.autoModeReview?.outcome === 'allowed' ? line.row.autoModeReview : undefined
  const head = <>
    <LineMark line={line} />
    <span className="focused-line-text"><LineWords line={line} withFolder={withFolder} callContext={callContext} /></span>
    <span className="focused-line-result">
      {empty ? 'No matches' : <LineResult line={line} activity={activity} awaiting={awaiting} callContext={callContext} />}
      {review ? <AutoModeReviewMark review={review} /> : null}
    </span>
  </>
  return <div className="focused-line" data-kind={line.kind} data-state={line.state}>
    {canOpen ? <button type="button" className="focused-line-head" aria-expanded={open} title={line.kind === 'file' ? line.path : undefined} onClick={() => setOpen(!open)}>{head}</button>
      : <div className="focused-line-head">{head}</div>}
    {reason ? <div className="focused-line-reason">{reason}</div> : null}
    {!open && line.kind === 'command' && line.state === 'running' && activity ? <LiveOutput activity={activity} /> : null}
    {open && canOpen ? <FocusedLineBody line={line} activity={activity} renderRows={renderRows} /> : null}
  </div>
})

function isEmptyLook(line: Extract<StepLine, { kind: 'look' }>): boolean {
  if (line.verb === 'Read') return false
  const text = (line.output ?? line.row.result?.content ?? '').trim()
  return text === '' || text === '(Bash completed with no output)' || /^No (?:matches|files) found/.test(text)
}

function LineMark({ line }: { line: StepLine }) {
  if (line.kind === 'command') return <span className="focused-line-mark" data-mark="command" aria-hidden>$</span>
  if (line.kind === 'file') return <span className="focused-line-mark" data-mark="file" aria-hidden>{line.deleted ? '−' : line.created ? '+' : '±'}</span>
  if (line.kind === 'look') return <span className="focused-line-mark" data-mark={line.verb === 'Searched' ? 'search' : 'read'} aria-hidden>{line.verb === 'Searched' ? '⌕' : '≡'}</span>
  const { mark, markClass } = focusedCallMark(line.row)
  return <span className={'focused-line-mark ' + markClass} aria-hidden>{mark}</span>
}

// The code theme's own classes, so commands follow the reader's choice.
const TOKEN_CLASS = { program: 'hljs-title', flag: 'hljs-number', number: 'hljs-number', string: 'hljs-string', operator: 'hljs-keyword', variable: 'hljs-type', path: 'hljs-attr' } as const

const MAX_TITLE_CHARS = 2000

export function ShellText({ command, full = command }: { command: string; full?: string }) {
  const [first = '', ...rest] = command.split('\n')
  return <code className="focused-shell" title={full.slice(0, MAX_TITLE_CHARS)}>{shellTokens(first).map((token, index) => token.kind ? <span key={index} className={TOKEN_CLASS[token.kind]}>{token.text}</span> : token.text)}{rest.length ? ' …' : null}</code>
}

const PRESENT = { Read: 'Reading', Searched: 'Searching for', Listed: 'Listing' } as const

/** The words of a read, search or listing, shared with a step that is only one of them. */
export function LookText({ line }: { line: Extract<StepLine, { kind: 'look' }> }) {
  const running = line.state === 'running' || line.state === 'reviewing'
  const plain = line.verb === 'Read' ? 'read' : line.verb === 'Searched' ? 'search for' : 'list'
  const verb = running ? PRESENT[line.verb] : line.state === 'failed' ? 'Failed to ' + plain
    : line.state === 'done' ? line.verb : plain[0]!.toUpperCase() + plain.slice(1)
  const where = line.where.map(path => fileName(path.replace(/\/$/, '')) || path)
  return <>
    <span className="focused-line-verb">{verb}</span>{' '}
    {line.verb === 'Searched' ? <code className="hljs-string">{line.target}</code> : <code title={line.target}>{line.verb === 'Read' ? fileName(line.target) : line.target}</code>}
    {line.range ? <> <span className="focused-line-range">{line.range}</span></> : null}
    {where.length ? <span className="focused-line-where"> in {where.length > 3 ? where.slice(0, 2).join(', ') + ' and ' + (where.length - 2) + ' more' : where.join(', ')}</span> : null}
  </>
}

function LineWords({ line, withFolder, callContext }: { line: StepLine; withFolder: boolean; callContext: FocusedCallContext }) {
  if (line.kind === 'command') return <ShellText command={line.short} full={line.command} />
  if (line.kind === 'look') return <LookText line={line} />
  if (line.kind === 'file') {
    const name = withFolder ? line.path.split('/').slice(-2).join('/') : fileName(line.path)
    const verb = line.state === 'failed' ? 'Failed to edit ' : line.state === 'running' ? 'Editing ' : ''
    return <>{verb}<code>{name || 'a file'}</code></>
  }
  const words = focusedCallLine(line.row, { ...callContext, signalled: false })
  return <>{words.verb ? words.verb + ' ' : ''}{words.targetFace === 'mono' ? <code>{words.target}</code> : words.target}{words.detail ? <span className="focused-line-where"> · {words.detail}</span> : null}</>
}

export function DiffTotals({ summary }: { summary: { additions: number; deletions: number } }) {
  return summary.additions + summary.deletions > 0 ? <span className="focused-diff">
    {summary.additions > 0 ? <span className="focused-diff-add">+{summary.additions}</span> : null}
    {summary.deletions > 0 ? <span className="focused-diff-remove">−{summary.deletions}</span> : null}
  </span> : null
}

/** The newest line a running command printed, once it has run long enough to read. */
export function LiveOutput({ activity }: { activity: ToolActivity }) {
  const now = useContext(FocusedClockContext)
  if (activity.phase !== 'executing' || activity.output === undefined || now - activity.startedAt < 1000) return null
  const last = activity.output.replace(/\r\n/g, '\n').replace(/\n$/, '').split(/[\n\r]/).at(-1) ?? ''
  const lines = activity.totalLines ?? 0
  const count = lines >= 1_000_000 ? (lines / 1_000_000).toFixed(1) + 'M' : lines >= 1000 ? Math.round(lines / 1000) + 'k' : String(lines)
  return <div className="focused-live-out"><span className="focused-live-line">{last}</span><span className="focused-live-count">{count} lines</span></div>
}

const Tick = () => <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 8.5 3.2 3.2L13 4.8" /></svg>
const Cross = () => <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="m3.5 3.5 9 9m0-9-9 9" /></svg>

/** What came of a line. A tick appears only when the record proves the outcome. */
export function LineResult({ line, activity, awaiting, callContext }: { line: StepLine; activity?: ToolActivity; awaiting: boolean; callContext: FocusedCallContext }) {
  const now = useContext(FocusedClockContext)
  const ran = line.row.result?.durationMs
  const time = ran !== undefined && ran >= 1000 && line.state !== 'background' ? <span className="focused-line-time">{duration(ran)}</span> : null
  if (awaiting) return <span className="focused-warn-verb">Waiting for approval</span>
  switch (line.state) {
    case 'blocked': return <span className="focused-line-bad"><ReviewShield outcome="blocked" size={12} />Blocked</span>
    case 'declined': return <>Declined</>
    case 'not-run': return <>Not run</>
    case 'stopped': return <>Stopped</>
    case 'unknown': return <>Outcome unknown</>
    case 'reviewing': return <>Reviewing</>
    case 'running': return <span className="focused-line-running"><span className="focused-line-dot" aria-hidden />{activity ? duration(Math.max(0, now - activity.startedAt)) : 'Running'}</span>
    case 'background': {
      const job = focusedCallLine(line.row, callContext).background
      return job?.state === 'running' ? <span className="focused-line-running"><span className="focused-line-dot" aria-hidden />Running in background</span>
        : job?.state === 'failed' ? <span className="focused-line-bad"><Cross />Failed in background</span>
        : job?.state === 'stopped' ? <>Stopped</> : <>In background</>
    }
  }
  if (line.kind === 'file') return line.state === 'failed' ? null : <DiffTotals summary={line} />
  if (line.kind !== 'command') return line.state === 'failed' ? <span className="focused-line-bad"><Cross />Failed</span> : time
  const { tone, text } = line.verdict
  return <>
    {tone === 'bad' ? <span className="focused-line-bad"><Cross />{text}</span>
      : tone === 'good' ? <span className="focused-line-good" role={text ? undefined : 'img'} aria-label={text ? undefined : 'Succeeded'}><Tick />{text}</span> : text}
    {time}
  </>
}
