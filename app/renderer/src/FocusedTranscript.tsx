import type { TasksSnapshot } from '../../shared/protocol.js'
import { Fragment, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { AgentFace } from './AgentChrome.js'
import { useAgentFaceRegistry } from './agentFace.js'
import { ReviewShield } from './AutoModeReviewMark.js'
import { BoundedChildList } from './BoundedChildList.js'
import { BrowserToolRow } from './BrowserToolRow.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'
import { CodeModeCommandIcon } from './CodeModeCommandIconSvg.js'
import { codeModeLiveView } from './codeModeLiveView.js'
import { prefersReducedMotion } from './composerSendMotion.js'
import { useLiveClock } from './focusedClock.js'
import type { FocusedCallContext } from './focusedCallText.js'
import { FocusedChevron } from './FocusedChevron.js'
import { FocusedDisclosure } from './FocusedDisclosure.js'
import { focusedGist, type FocusedGistIcon } from './focusedGist.js'
import { CopyButton } from './FocusedLineBody.js'
import { duration, preparingCalls } from './focusedLive.js'
import { FocusedStep } from './FocusedStep.js'
import { DiffTotals, FocusedStepLines } from './FocusedStepLines.js'
import { FocusedTicker } from './FocusedTicker.js'
import { focusedStepId, isFocusedDeliverable, separateSteps, summarizeFocusedWork, type FocusedSegment, type FocusedTurnItem } from './focusedTranscriptLayout.js'
import { netChangedFiles, type FileLine, type NetChangedFile } from './stepTimeline.js'
import { RetainToolCardAncestorsContext, useToolCardExpanded } from './toolCardExpansion.js'
import { AgentRevealContext, containsAgentTool } from './transcriptAgentReveal.js'
import { FocusedTurnSettledContext } from './transcriptMode.js'
import { TranscriptMotionContext } from './transcriptMotion.js'
import type { FocusedLiveState, NestedTranscriptRow } from './transcriptProjector.js'
import './focusedTranscript.css'

type RowRenderer = (rows: readonly NestedTranscriptRow[], narration: boolean) => ReactNode
type ReasoningRenderer = (rows: readonly NestedTranscriptRow[], live: boolean) => ReactNode

/** Covers the stylesheet's settle: content fades, then the height closes. */
const TURN_BODY_EXIT_MS = 480
/** The head keeps its live wording until the body has started to settle. */
const HEAD_SETTLE_MS = 320
const CASCADE_MS = 1200

export function RestingStatus({ until }: { until: number }) {
  const date = new Date(until)
  return <span role="status" className="text-sm text-text-muted">Resting until <time dateTime={date.toISOString()}>
    {date.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
  </time></span>
}

export const FocusedTranscript = memo(function FocusedTranscript({ turn, renderRows, renderReasoning, liveState = null, tasks = null, cwd = null, latestLive = true, restingUntil, agentWaiting = false }: {
  turn: FocusedTurnItem
  latestLive?: boolean
  restingUntil?: number
  agentWaiting?: boolean
  liveState?: FocusedLiveState | null
  tasks?: TasksSnapshot | null
  /** Project folder trimmed from path targets, as Full does. */
  cwd?: string | null
  renderRows: RowRenderer
  renderReasoning: ReasoningRenderer
}) {
  const bodyId = useId()
  const preparingNow = turn.live && latestLive && !turn.answering ? preparingCalls(liveState, turn.rows[0]?.sessionId ?? '') : []
  const preparing = preparingNow.filter(call => !isSessionBrowserTool(call.toolName))
  // Disclosure choices are independent of the Tool call detail preference.
  const [open, setOpen] = useToolCardExpanded(turn.id, !turn.completed)
  const retainTurn = useCallback(() => setOpen(true), [setOpen])
  const reveal = useContext(AgentRevealContext)
  const revealMatch = reveal !== null && containsAgentTool(turn.rows, reveal.toolUseId)
  useEffect(() => {
    if (revealMatch) setOpen(true)
  }, [reveal?.sequence, revealMatch])
  const [cascading, setCascading] = useState(false)
  const cascadeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (cascadeTimer.current) clearTimeout(cascadeTimer.current) }, [])
  const headLive = useSettling(turn.live, HEAD_SETTLE_MS)
  const resting = turn.live && latestLive && restingUntil !== undefined
  const label = resting ? 'Resting' : 'Working'
  const time = headLive || turn.durationMs === null ? '' : formatDuration(turn.durationMs)
  // A running Script can already own completed inner work.
  const settled = useMemo(() => headLive
    ? summarizeFocusedWork(turn.rows.filter(row => row.kind === 'tool-use' && (row.status !== 'pending' || row.toolName === 'REPL')))
    : turn, [turn, headLive])
  const tools = useStableRows(turn.rows)
  const totals = useMemo(() => {
    if (!headLive) return null
    const files = netChangedFiles(tools)
    return { additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0) }
  }, [headLive, tools])
  const detail = settled.toolCalls > 0 || settled.detachedScriptStatus ? settled.compact : ''
  const preparingIds = preparing.map(call => call.toolUseId).join('\n')
  const imageResults = useMemo(() => turn.segments.filter(segment =>
    segment.kind === 'image' && segment.rows.some(isFocusedDeliverable)), [turn.segments])
  // Keep the same keyed list when work folds so visible previews do not remount.
  const previewsOnly = !open && imageResults.length > 0
  const segments = useMemo(() => {
    if (previewsOnly) return imageResults
    const result = turn.segments.filter(segment => segment.kind !== 'stretch' || segment.toolCalls > 0 ||
      segment.rows.some(row => row.kind === 'tool-use')).flatMap(separateSteps)
    if (preparingIds) for (const id of preparingIds.split('\n')) {
      result.push({ kind: 'stretch', id: focusedStepId(id), rows: [], ...summarizeFocusedWork([]) })
    }
    return result
  }, [turn.segments, preparingIds, previewsOnly, imageResults])
  const segmentKeys = useMemo(() => segments.map(segment => segment.id), [segments])
  const revealSegment = reveal ? segments.find(segment => containsAgentTool(segment.rows, reveal.toolUseId)) : null
  const latestStretch = [...segments].reverse().find(segment => segment.kind === 'stretch' || segment.kind === 'image' || segment.kind === 'browser')
  const pending = turn.rows.some(row => row.kind === 'tool-use' && row.status === 'pending') || preparingNow.length > 0
  const issuedCalls = new Set(turn.rows.flatMap(row => row.kind === 'tool-use' ? [row.toolUseId] : []))
  const background = turn.live && latestLive ? tasks?.focusedBashJobs?.filter(job => job.toolUseId &&
    (issuedCalls.has(job.toolUseId) || !!liveState?.activities[job.toolUseId]) &&
    (job.status === 'running' || job.endTime !== undefined)) ?? [] : []
  const last = segments.at(-1)
  const signalled = liveState !== null
  const callContext = useMemo((): FocusedCallContext => ({ signalled, cwd, tasks, turnRows: tools }), [signalled, cwd, tasks, tools])
  const latestUpdate = turn.live ? [...segments].reverse().find(segment => segment.kind === 'update')?.id : undefined
  const toggle = () => {
    setOpen(!open)
    if (open || prefersReducedMotion()) return
    if (cascadeTimer.current) clearTimeout(cascadeTimer.current)
    setCascading(true)
    cascadeTimer.current = setTimeout(() => setCascading(false), CASCADE_MS)
  }
  return (
    <section className="focused-turn" data-focused-turn={turn.id} data-focused-completed={turn.completed ? '' : undefined}
      data-focused-live={turn.live ? '' : undefined}>
      <button type="button" className="focused-fold-head" aria-expanded={open} aria-controls={bodyId} onClick={toggle}
        data-pane-anchor-exclude={turn.live ? '' : undefined}>
        {headLive ? <>
          <FocusedTicker tickKey={label} className="focused-fold-label"><span className={resting ? undefined : 'focused-shimmer'}>{label}</span></FocusedTicker>
          <FocusedTicker tickKey={detail} className="focused-fold-detail">{detail}</FocusedTicker>
          {totals ? <DiffTotals summary={totals} /> : null}
          {turn.notRunCount > 0 ? <span className="code-mode-not-run-note">{turn.notRunCount} not run</span> : null}
          {turn.stoppedCount > 0 ? <span className="focused-warn-note">{turn.stoppedCount} stopped</span> : null}
          <span className="focused-end-chevron" aria-hidden><FocusedChevron /></span>
        </> : <FinishedLine turn={turn} time={time} />}
      </button>
      <FocusedDisclosure open={open || imageResults.length > 0} id={bodyId} exitMs={TURN_BODY_EXIT_MS} className="focused-turn-disclosure">
        <RetainToolCardAncestorsContext.Provider value={retainTurn}>
        <FocusedTurnSettledContext.Provider value={!turn.live}>
        <BoundedChildList keys={segmentKeys} estimatedChildHeight={82} directChildren
          className="focused-turn-body" cascading={cascading}
          initialAnchorKey={turn.live ? segments.at(-1)?.id : null}
          revealRequest={revealSegment && reveal ? { key: revealSegment.id, sequence: reveal.sequence } : null}
          renderChild={index => {
            const segment = segments[index]
            if (!segment) return null
            return <FocusedSegmentBlock key={segment.id} segment={segment} live={turn.live} gap={segmentGap(segments[index - 1], segment)}>
            {segment.kind === 'update'
              ? <div data-focused-update data-latest={segment.id === latestUpdate ? '' : undefined}><FocusedStaticRows segment={segment} narration renderRows={renderRows} /></div>
              : segment.kind === 'speech' ? <div className="focused-lifted-speech"><FocusedStaticRows segment={segment} narration={false} renderRows={renderRows} /></div>
              : segment.kind === 'recall' ? <FocusedStaticRows segment={segment} narration={false} renderRows={renderRows} />
              : segment.kind === 'browser' ? <FocusedStep segment={segment} live={turn.live && !resting} latest={segment === latestStretch} liveState={liveState} callContext={callContext} renderRows={renderRows} />
              : segment.kind === 'reasoning' ? <FocusedStaticReasoning segment={segment} live={turn.live && !resting && !turn.answering && segment === last} renderReasoning={renderReasoning} />
              : !previewsOnly && <FocusedStep segment={segment} live={turn.live && !resting} latest={segment === latestStretch}
                preparing={segment.rows.length ? undefined : preparing.find(call => focusedStepId(call.toolUseId) === segment.id)}
                liveState={isRunning(segment) ? liveState : null} callContext={callContext} renderRows={renderRows} />}
            {segment.kind === 'image' && segment.rows.some(isFocusedDeliverable) ?
              <div className="focused-image-preview"><FocusedStaticRows segment={segment} narration={false} renderRows={renderRows} /></div> : null}
          </FocusedSegmentBlock>
          }}
          footer={!previewsOnly && <>
          {preparingNow.some(call => isSessionBrowserTool(call.toolName)) && <div className="focused-browser-rows">
            {preparingNow.map(call => isSessionBrowserTool(call.toolName)
              ? <BrowserToolRow key={call.toolUseId} row={call} tool={call.toolName} /> : null)}
          </div>}
          {background.length ? <FocusedBackground jobs={background} /> : null}
          {turn.live && latestLive && !resting && !agentWaiting && !turn.answering && !pending && !liveState?.streaming
            ? <FocusedThinking liveState={liveState} /> : null}
          </>}
        />
        </FocusedTurnSettledContext.Provider>
        </RetainToolCardAncestorsContext.Provider>
      </FocusedDisclosure>
    </section>
  )
})

/** What a finished turn came down to. Phrases wrap as units, never mid-phrase. */
const FinishedLine = memo(function FinishedLine({ turn, time }: { turn: FocusedTurnItem; time: string }) {
  const items = useMemo(() => focusedGist(turn.rows, turn), [turn])
  // The spaces separate the phrases for a screen reader; the flex row does not draw them.
  return <>
    {items.map(item => <Fragment key={item.key}><span className="focused-gist"><GistIcon icon={item.icon} />{item.text}</span>{' '}</Fragment>)}
    {turn.notRunCount > 0 ? <><span className="focused-gist focused-gist-refused"><ReviewShield outcome="blocked" size={17} />{turn.notRunCount} not run</span>{' '}</> : null}
    {turn.stoppedCount > 0 ? <><span className="focused-warn-note">{turn.stoppedCount} stopped</span>{' '}</> : null}
    <span className="focused-gist-end" data-bare={!time && !turn.detachedScriptStatus ? '' : undefined}>
      {[turn.detachedScriptStatus, time].filter(Boolean).join(' · ')}
      <span className="focused-end-chevron" aria-hidden><FocusedChevron /></span>
    </span>
  </>
})

function GistIcon({ icon }: { icon: FocusedGistIcon | null }) {
  const faces = useAgentFaceRegistry()
  if (icon === null) return null
  if (icon.kind === 'command') return <span className="focused-icon code-mode-identity" data-script-icon={icon.icon.key} aria-hidden><CodeModeCommandIcon icon={icon.icon} size={17} /></span>
  if (icon.kind === 'face') return <span className="focused-icon focused-icon-face" aria-hidden><AgentFace face={faces.faceFor(icon.id, icon.name)} /></span>
  return <span className={`focused-icon focused-icon-glyph ${icon.markClass}`} aria-hidden>{icon.mark}</span>
}

const NO_CONTEXT: FocusedCallContext = { signalled: false, cwd: null, tasks: null, turnRows: [] }

/** What the turn left changed, one line per file, with the reply's copy button beside the first. */
export const ChangedFiles = memo(function ChangedFiles({ id, files, reply, renderRows }: {
  id: string; files: readonly NetChangedFile[]; reply: string | null; renderRows: RowRenderer
}) {
  const lines = useMemo(() => files.map((file): FileLine => ({ kind: 'file', key: `${id}:${file.path}`, row: file.row, state: 'done', reason: null, deleted: false,
    path: file.path, created: file.created, diff: file.diff, additions: file.additions, deletions: file.deletions })), [files, id])
  return <div className="focused-end-files" data-copy={reply === null ? undefined : ''}>
    <FocusedStepLines id={id} lines={lines} liveState={null} callContext={NO_CONTEXT} renderRows={renderRows} />
    {reply !== null ? <CopyButton label="Copy response" text={() => reply} /> : null}
  </div>
})

/** Only a step with something still running reads the live activity. */
function isRunning(segment: FocusedSegment): boolean {
  return !segment.rows.length || segment.rows.some(row => row.kind === 'tool-use' &&
    (row.status === 'pending' || row.toolName === 'REPL' && codeModeLiveView(row)?.status === 'running'))
}

/** The turn's calls, keeping one array while only its prose changes. */
function useStableRows(rows: readonly NestedTranscriptRow[]): readonly NestedTranscriptRow[] {
  const calls = rows.filter(row => row.kind === 'tool-use')
  const stable = useRef(calls)
  if (stable.current.length !== calls.length || stable.current.some((row, index) => row !== calls[index])) stable.current = calls
  return stable.current
}

// Keep presentation gates outside row rendering: a new latest update need not rerender its predecessor.
const FocusedStaticRows = memo(function FocusedStaticRows({ segment, narration, renderRows }: {
  segment: FocusedSegment; narration: boolean; renderRows: RowRenderer
}) {
  return renderRows(segment.rows, narration)
})

const FocusedStaticReasoning = memo(function FocusedStaticReasoning({ segment, live, renderReasoning }: {
  segment: FocusedSegment; live: boolean; renderReasoning: ReasoningRenderer
}) {
  return renderReasoning(segment.rows, live)
})

function FocusedThinking({ liveState }: { liveState: FocusedLiveState | null }) {
  const now = useLiveClock(liveState !== null)
  const quietMs = liveState ? now - liveState.lastVisibleChangeAt : 0
  if (quietMs < 1000) return null
  return <div className="focused-thinking">
    <span className="focused-reasoning-gutter" aria-hidden><span className="focused-reasoning-node" /></span>
    <span className="focused-live-verb">Thinking</span><span className="focused-meta">{quietMs >= 2000 ? duration(quietMs) : ''}</span>
  </div>
}

function FocusedBackground({ jobs }: { jobs: NonNullable<TasksSnapshot['focusedBashJobs']> }) {
  const now = useLiveClock(jobs.some(job => job.status === 'running' || (job.endTime !== undefined && Date.now() - job.endTime < 4000)))
  return <>{jobs.filter(job => job.status === 'running' || (job.endTime !== undefined && now - job.endTime < 4000)).map(job =>
    <div key={job.id} className={`focused-bg${job.status !== 'running' ? ' focused-bg-done' : ''}`}>
      <span className="focused-bg-mark" aria-hidden>&amp;</span><span className="focused-bg-text">{job.label}</span>
      <span className={`focused-meta${job.status === 'failed' ? ' focused-meta-fail' : job.status === 'killed' ? ' focused-meta-warn' : ''}`}>{job.status === 'running' ? duration(now - job.startTime) : job.status === 'completed' ? 'finished' : job.status === 'killed' ? 'stopped' : 'failed'}</span>
    </div>)}</>
}

type SegmentGap = 'none' | 'step' | 'near' | 'far'
const SEGMENT_GAP_CLASS: Record<SegmentGap, string> = {
  none: '', step: '', near: ' focused-segment-near', far: ' focused-segment-far',
}
/** Steps sit close together under the update that announced them; a new update opens a new passage. */
function segmentGap(previous: FocusedSegment | undefined, segment: FocusedSegment): SegmentGap {
  if (!previous) return 'none'
  const isStep = (kind: FocusedSegment['kind']) => kind === 'stretch' || kind === 'image' || kind === 'browser'
  if (isStep(segment.kind)) return isStep(previous.kind) ? 'step' : 'near'
  return segment.kind === 'update' ? 'far' : 'near'
}

function FocusedSegmentBlock({ segment, live, gap, children }: { segment: FocusedSegment; live: boolean; gap: SegmentGap; children: ReactNode }) {
  const id = useId()
  const motion = useContext(TranscriptMotionContext)
  const arriving = live && segment.rows.some(row => motion.rows.active.has(row.id) || motion.freshProse.has(row.id))
  return <FocusedDisclosure open id={id} childKey={segment.id} animateArrival={arriving}
    className={`focused-segment${SEGMENT_GAP_CLASS[gap]}`}>{children}</FocusedDisclosure>
}

/** Holds the live wording briefly after the turn ends so the settle reads in order. */
function useSettling(live: boolean, holdMs: number): boolean {
  const [held, setHeld] = useState(live)
  useEffect(() => {
    if (live) { setHeld(true); return }
    if (prefersReducedMotion()) { setHeld(false); return }
    const timer = setTimeout(() => setHeld(false), holdMs)
    return () => clearTimeout(timer)
  }, [live, holdMs])
  return live || held
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
}
