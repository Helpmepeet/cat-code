import { AgentFace } from './AgentChrome.js'
import { useAgentFaceRegistry } from './agentFace.js'
import { deriveAgentDisplayVocabulary } from './agentIdentity.js'
import { agentToolSourceOf } from './transcriptAgent.js'
import { useFilePaneOpener } from './filePaneContext.js'
import { isPaneFilePath } from './filePaneState.js'
import { FileTypeIcon } from './FileTypeIcon.js'
import { commandKindsOf, focusedGist, type FocusedGistIcon } from './focusedGist.js'
import { useToast } from './toastContext.js'
import { scopedTranscriptFilePath, TranscriptFileScopeContext } from './transcriptFileScope.js'
import { displayFilePath } from './transcriptToolTarget.js'
import { duration, preparingCalls, rollingCalls, scriptOutputActivity, type FocusedCall } from './focusedLive.js'
import { focusedCallLine, focusedCallMark, type FocusedCallContext, type FocusedCallLine } from './focusedCallText.js'
import { isPeerSpeechCall } from './peerSurfaces.js'
import type { FocusedLiveState } from './transcriptProjector.js'
import type { TasksSnapshot } from '../../shared/protocol.js'
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { FocusedDisclosure } from './FocusedDisclosure.js'
import { BoundedChildList } from './BoundedChildList.js'
import { focusedNamedCall, isFocusedDeliverable, latestComputerScreenshot, separateFinishedScripts, summarizeFocusedWork, type FocusedChangedFile, type FocusedSegment, type FocusedSummary, type FocusedTurnItem } from './focusedTranscriptLayout.js'
import { RetainToolCardAncestorsContext, useToolCardExpanded, useToolCardExpansionStore } from './toolCardExpansion.js'
import type { NestedTranscriptRow } from './transcriptProjector.js'
import { AgentRevealContext, containsAgentTool } from './transcriptAgentReveal.js'
import { TranscriptMotionContext } from './transcriptMotion.js'
import { FocusedNamedCallContext, FocusedTurnSettledContext } from './transcriptMode.js'
import { AutoModeReviewMark, ReviewShield } from './AutoModeReviewMark.js'
import { commandAutoModeReview, summarizeAutoModeReviews } from './autoModeReview.js'
import { classifyCodeModeCommandIcon, commandIconForKinds, type CodeModeCommandIconIntent } from './codeModeCommandIcon.js'
import { CodeModeCommandIcon } from './CodeModeCommandIconSvg.js'
import { codeModeLiveView, codeModeReviewingChild, codeModeScriptReview } from './codeModeLiveView.js'
import { BrowserToolRow } from './BrowserToolRow.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'
import './focusedTranscript.css'

type RowRenderer = (rows: readonly NestedTranscriptRow[], narration: boolean, output?: ReadonlyMap<string, ReactNode>) => ReactNode
type ReasoningRenderer = (rows: readonly NestedTranscriptRow[], live: boolean) => ReactNode

/** Covers the stylesheet's settle: content fades, then the height closes. */
const TURN_BODY_EXIT_MS = 480
/** The head keeps its live wording until the body has started to settle. */
const HEAD_SETTLE_MS = 320
const CASCADE_MS = 1200
/** The stylesheet's `.focused-tick-out` duration. */
const TICK_OUT_MS = 180

export function RestingStatus({ until }: { until: number }) {
  const date = new Date(until)
  return <span role="status" className="text-sm text-text-muted">Resting until <time dateTime={date.toISOString()}>
    {date.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
  </time></span>
}

export const PollWaitStatus = memo(function PollWaitStatus({ startedAt }: { startedAt: number }) {
  const now = useLiveClock(true)
  return <div className="focused-poll-wait" role="status">
    <svg className="focused-poll-clock" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round">
      <circle cx="8" cy="8" r="5.75" /><path d="M8 4.8v3.5l2.1 1.2" />
    </svg>
    <span>Waiting for an update</span><span className="focused-meta" aria-hidden="true">{duration(now - startedAt)}</span>
  </div>
})

export const FocusedTranscript = memo(function FocusedTranscript({ turn, renderRows, renderReasoning, liveState = null, tasks = null, cwd = null, latestLive = true, restingUntil, waitingForUpdate = false }: {
  turn: FocusedTurnItem
  latestLive?: boolean
  restingUntil?: number
  waitingForUpdate?: boolean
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
  // Regrouping waits for the fold to finish closing, so its height never changes on the way.
  const stepsLive = useSettling(turn.live, TURN_BODY_EXIT_MS + 20)
  const resting = turn.live && latestLive && restingUntil !== undefined
  const label = resting ? 'Resting' : 'Working'
  const time = headLive || turn.durationMs === null ? '' : formatDuration(turn.durationMs)
  // A running Script can already own completed inner work.
  const settled = useMemo(() => headLive
    ? summarizeFocusedWork(turn.rows.filter(row => row.kind === 'tool-use' && (row.status !== 'pending' || row.toolName === 'REPL')))
    : turn, [turn, headLive])
  const detail = settled.toolCalls > 0 || settled.detachedScriptStatus ? settled.compact : ''
  const preparingId = preparing[0]?.toolUseId
  const imageResults = useMemo(() => turn.segments.filter(segment =>
    segment.kind === 'image' && segment.rows.some(isFocusedDeliverable)), [turn.segments])
  // Keep the same keyed list when work folds so visible previews do not remount.
  const previewsOnly = !open && imageResults.length > 0
  const segments = useMemo(() => {
    if (previewsOnly) return imageResults
    const result = turn.segments.filter(segment => segment.kind !== 'stretch' || segment.toolCalls > 0 ||
      segment.rows.some(row => row.kind === 'tool-use')).flatMap(segment => stepsLive ? [segment] : separateFinishedScripts(segment))
    if (preparingId && result.at(-1)?.kind !== 'stretch') {
      result.push({ kind: 'stretch', id: `focused-preparing:${preparingId}`, rows: [], ...summarizeFocusedWork([]) })
    }
    return result
  }, [turn.segments, preparingId, previewsOnly, imageResults, stepsLive])
  const segmentKeys = useMemo(() => segments.map(segment => segment.id), [segments])
  const revealSegment = reveal ? segments.find(segment => containsAgentTool(segment.rows, reveal.toolUseId)) : null
  const latestStretch = [...segments].reverse().find(segment => segment.kind === 'stretch' || segment.kind === 'image' || segment.kind === 'browser')
  const pending = turn.rows.some(row => row.kind === 'tool-use' && row.status === 'pending') || preparingNow.length > 0
  const issuedCalls = new Set(turn.rows.flatMap(row => row.kind === 'tool-use' ? [row.toolUseId] : []))
  const background = turn.live && latestLive ? tasks?.focusedBashJobs?.filter(job => job.toolUseId &&
    (issuedCalls.has(job.toolUseId) || !!liveState?.activities[job.toolUseId]) &&
    (job.status === 'running' || job.endTime !== undefined)) ?? [] : []
  const last = segments.at(-1)
  const callContext: FocusedCallContext = { signalled: liveState !== null, cwd, tasks, turnRows: turn.rows }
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
      <button type="button" className="focused-fold-head" aria-expanded={open} aria-controls={bodyId} onClick={toggle} data-pane-anchor-exclude="">
        {headLive ? <>
          <FocusedTicker tickKey={label} className="focused-fold-label"><span className={resting ? undefined : 'focused-shimmer'}>{label}</span></FocusedTicker>
          <FocusedTicker tickKey={detail} className="focused-fold-detail">{detail}</FocusedTicker>
          <DiffTotals summary={settled} />
          <StepInterruptions summary={turn} />
          <span className="focused-end-chevron" aria-hidden><FocusedChevron /></span>
        </> : <FinishedLine turn={turn} time={time} />}
      </button>
      <FocusedDisclosure open={open || imageResults.length > 0} id={bodyId} exitMs={TURN_BODY_EXIT_MS} className="focused-turn-disclosure">
        <RetainToolCardAncestorsContext.Provider value={retainTurn}>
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
              : segment.kind === 'browser' ? <FocusedTurnSettledContext.Provider value={!turn.live}>
                <FocusedStaticRows segment={segment} narration={false} renderRows={renderRows} />
              </FocusedTurnSettledContext.Provider>
              : segment.kind === 'reasoning' ? <FocusedStaticReasoning segment={segment} live={turn.live && !resting && !turn.answering && segment === last} renderReasoning={renderReasoning} />
              : !previewsOnly && <FocusedStep segment={segment} live={turn.live && !resting} rolling={latestLive && segment === latestStretch && !turn.answering} preparing={segment === latestStretch ? preparing : []} liveState={liveState} callContext={callContext} renderRows={renderRows} />}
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
          {turn.live && latestLive && !resting && !waitingForUpdate && !turn.answering && !pending && !liveState?.streaming
            ? <FocusedThinking liveState={liveState} /> : null}
          </>}
        />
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
  if (icon.kind === 'command') return <CommandMark icon={icon.icon} />
  if (icon.kind === 'face') return <span className="focused-icon focused-icon-face" aria-hidden><AgentFace face={faces.faceFor(icon.id, icon.name)} /></span>
  return <span className={`focused-icon focused-icon-glyph ${icon.markClass}`} aria-hidden>{icon.mark}</span>
}

function CommandMark({ icon }: { icon: CodeModeCommandIconIntent }) {
  return <span className="focused-icon code-mode-identity" data-script-icon={icon.key} aria-hidden><CodeModeCommandIcon icon={icon} size={17} /></span>
}

/** The file's name, with its folder when another changed file shares the name. */
function fileLabels(files: readonly FocusedChangedFile[]): readonly string[] {
  const parts = files.map(file => file.path.split('/'))
  return parts.map(path => parts.filter(other => other.at(-1) === path.at(-1)).length > 1 ? path.slice(-2).join('/') : path.at(-1)!)
}

/** One line under the answer: the largest changes by name, then every file once opened. */
export const ChangedFiles = memo(function ChangedFiles({ id, files, sessionId, cwd }: { id: string; files: readonly FocusedChangedFile[]; sessionId: string; cwd: string | null }) {
  const [open, setOpen] = useToolCardExpanded(id, false)
  const listId = useId()
  const { largest, names, totals, folders } = useMemo(() => {
    const labels = fileLabels(files)
    const order = files.map((_, index) => index).sort((a, b) => files[b]!.additions + files[b]!.deletions - files[a]!.additions - files[a]!.deletions)
    return {
      largest: files[order[0]!]!,
      names: order.slice(0, 2).map(index => labels[index]).join(', '),
      totals: { additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0) },
      folders: new Set(files.map(file => file.path.slice(0, file.path.lastIndexOf('/')))).size,
    }
  }, [files])
  if (files.length === 1) return <div className="focused-files"><ChangedFile file={files[0]!} folder sessionId={sessionId} cwd={cwd} /></div>
  return <div className="focused-files">
    <button type="button" className="focused-files-head" aria-expanded={open} aria-controls={listId} onClick={() => setOpen(!open)}>
      <FileTypeIcon path={largest.path} />
      <span className="focused-file-name">{open ? `${files.length} files` : names}</span>
      {!open && files.length > 2 ? <span className="focused-files-rest">and {files.length - 2} more</span> : null}
      <DiffTotals summary={totals} />
      <span className="focused-end-chevron" aria-hidden><FocusedChevron /></span>
    </button>
    <FocusedDisclosure open={open} id={listId}>
      <div className="focused-files-list">
        {files.map(file => <ChangedFile key={file.path} file={file} folder={folders > 1} sessionId={sessionId} cwd={cwd} />)}
      </div>
    </FocusedDisclosure>
  </div>
})

function ChangedFile({ file, folder, sessionId, cwd }: { file: FocusedChangedFile; folder: boolean; sessionId: string; cwd: string | null }) {
  const opener = useFilePaneOpener()
  const scopes = useContext(TranscriptFileScopeContext)
  const toast = useToast()
  const path = displayFilePath(file.path, cwd)
  const slash = path.lastIndexOf('/')
  const words = <>
    <FileTypeIcon path={file.path} />
    <span className="focused-file-name">{path.slice(slash + 1)}</span>
    {folder && slash > 0 ? <span className="focused-file-folder">{path.slice(0, slash)}</span> : null}
    <DiffTotals summary={file} />
  </>
  return opener && isPaneFilePath(file.path)
    ? <button type="button" className="focused-file" title={path} onClick={event => {
      void opener(sessionId, scopedTranscriptFilePath(file.path, scopes?.get(file.rowId) ?? cwd ?? undefined), { external: event.metaKey }).then(result => {
        if (!result.ok) toast(result.message, { tone: 'warn' })
      }).catch(() => toast('Could not open this file', { tone: 'warn' }))
    }}>{words}</button>
    : <span className="focused-file" title={path}>{words}</span>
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

/** Only time-dependent presentation consumes this value; the step's rows stay outside clock renders. */
const FocusedClockContext = createContext(0)

function FocusedCallClock({ live, children }: { live: boolean; children: ReactNode }) {
  const now = useLiveClock(live)
  return <FocusedClockContext.Provider value={now}>{children}</FocusedClockContext.Provider>
}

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

function FocusedStep({ segment, live, rolling, preparing, liveState, callContext, renderRows }: {
  segment: FocusedSegment; live: boolean; rolling: boolean; preparing: FocusedCall[]; liveState: FocusedLiveState | null; callContext: FocusedCallContext; renderRows: RowRenderer
}) {
  const bodyId = useId()
  // A denied Script shows its reason without waiting for the turn to settle.
  const [open, setOpen] = useToolCardExpanded(segment.id, segment.scriptAutoDenied)
  // A finished step separates into its Scripts; each part keeps the choice made here.
  const expansion = useToolCardExpansionStore()
  useEffect(() => {
    if (!live || expansion?.get(segment.id) === undefined) return
    for (const part of separateFinishedScripts(segment)) if (part.id !== segment.id) expansion.set(part.id, open)
  }, [live, open, segment, expansion])
  const retainStep = useCallback(() => setOpen(true), [setOpen])
  const reveal = useContext(AgentRevealContext)
  const revealMatch = reveal !== null && containsAgentTool(segment.rows, reveal.toolUseId)
  useEffect(() => {
    if (revealMatch) setOpen(true)
  }, [reveal?.sequence, revealMatch])
  const calls: FocusedCall[] = [...segment.rows.filter((row): row is Extract<NestedTranscriptRow, { kind: 'tool-use' }> => row.kind === 'tool-use').map((row): FocusedCall => ({
    ...row, activity: liveState?.activities[row.toolUseId] ?? row.activity,
    scriptOutput: live ? scriptOutputActivity(row, liveState) : undefined,
    awaitingApproval: liveState?.awaitingApproval[row.toolUseId] || row.toolName === 'REPL' &&
      row.children.some(child => child.kind === 'tool-use' && !!liveState?.awaitingApproval[child.toolUseId]) ? true : undefined,
  })), ...preparing]
  const messageOrder = new Map([...new Set(calls.map(call => call.messageId))].map((id, index) => [id, index]))
  calls.sort((a, b) => messageOrder.get(a.messageId)! - messageOrder.get(b.messageId)! || a.blockIndex - b.blockIndex)
  const grouped = calls.length > 1 && (!live || calls.some(call => call.toolName === 'REPL' || call.status !== 'pending'))
  const rollingNow = live && !open && (rolling || calls.some(call => call.status === 'pending'))
  const scriptDenials = useMemo(() => {
    const denials = new Map<string, FocusedSummary>()
    if (segment.scriptAutoDenied) for (const row of segment.rows) {
      if (row.kind !== 'tool-use' || row.toolName !== 'REPL') continue
      const summary = summarizeFocusedWork([row])
      if (summary.scriptAutoDenied) denials.set(row.toolUseId, summary)
    }
    return denials
  }, [segment])
  const activeCall = calls.find(call => call.status === 'pending' && call.awaitingApproval) ?? calls.find(call => call.status === 'pending' && call.activity) ?? calls.find(call => call.status === 'pending')
  const liveHead = live && !grouped ? activeCall : undefined
  const liveLine = liveHead ? focusedCallLine(liveHead, callContext) : null
  const liveDenial = liveHead && liveLine && scriptDenialOverrides(liveLine) && scriptDenials.has(liveHead.toolUseId)
  const headLine = liveDenial ? scriptDenialTitle(liveLine) : liveLine
  const reviewingChild = liveHead && headLine?.phase === 'reviewing' ? codeModeReviewingChild(liveHead) : undefined
  const reviewStartedAt = reviewingChild?.activity?.startedAt ?? reviewingChild?.autoModeReview?.startedAt
  const namedLiveId = liveHead?.toolUseId
  const summary = useMemo(() => {
    if (!live) return segment
    if (namedLiveId) {
      return summarizeFocusedWork(segment.rows.filter(row => row.kind === 'tool-use' && row.toolUseId === namedLiveId))
    }
    if (!grouped) return segment
    const settled = segment.rows.filter(row => row.kind !== 'tool-use' || row.status !== 'pending' || row.toolName === 'REPL')
    return settled.length === segment.rows.length ? segment : summarizeFocusedWork(settled)
  }, [live, grouped, segment, namedLiveId])
  const named = !grouped && segment.activeCall === null ? focusedNamedCall(segment.rows, callContext) : null
  // A turn stopped mid-call names the call it was making, from its row so the path is trimmed like any other.
  const stopped = !grouped && !live ? segment.activeCall : null
  const stoppedRow = stopped ? calls.find(call => call.toolUseId === stopped.toolUseId) : undefined
  const stoppedLine = stoppedRow?.kind === 'tool-use' ? focusedCallLine(stoppedRow, callContext) : null
  const headNames = !liveHead && !stopped ? named : null
  const namedScriptDenial = !!headNames && scriptDenials.has(headNames.toolUseId) && headNames.line.phase === 'blocked'
  const stoppedNamed = headNames?.line.phase === 'stopped'
  const [key, text] = liveHead && headLine
    ? [`run:${liveHead.toolUseId}:${headLine.phase}:${headLine.verb}`, <CallWords line={headLine} call={liveHead} kind="head" />]
    : stopped
      ? [`stop:${stopped.toolUseId}:${summary.detachedScriptStatus}`, <>Stopped <span className={(stoppedLine?.targetFace ?? 'mono') === 'mono' ? 'focused-step-target' : 'focused-step-title'}>{stoppedLine?.target ?? stopped.target}</span>{summary.detachedScriptStatus ? ` · ${summary.detachedScriptStatus}` : ''}</>]
      : named
        ? [`named:${named.line.verb}:${named.line.target}`, <CallWords line={namedScriptDenial ? scriptDenialTitle(named.line) : withoutScriptWord(named.line)} call={null} kind="named" />]
        : [`sum:${summary.summary}`, summary.summary === 'Tool activity' && live && activeCall ? 'Working' : capitalize(summary.summary)]
  const mainTool = grouped ? undefined : liveHead ?? stoppedRow ?? calls[0]
  const first = calls[0]
  const groupMark = grouped && first?.toolName !== 'REPL' && calls.every(call => call.toolFamily === first?.toolFamily) ? first : undefined
  const mainMark = mainTool ? focusedCallMark(mainTool) : groupMark ? focusedCallMark(groupMark) : null
  const blockedHead = headLine?.phase === 'blocked' || headNames?.line.phase === 'blocked'
  const scriptHeading = mainTool?.toolName === 'REPL'
  const review = scriptHeading ? codeModeScriptReview(mainTool) : mainTool?.autoModeReview
  const reviewSummary = grouped ? summarizeAutoModeReviews(calls.map(call =>
    call.toolName === 'REPL' ? undefined : commandAutoModeReview(call.autoModeReview))) : undefined
  // A refused step leads with its shield, which carries the reason.
  const leadsWithReview = blockedHead && !grouped && review?.outcome === 'blocked' && (scriptHeading || review.scope !== 'script')
  const screenshot = latestComputerScreenshot(segment.rows)
  // A running agent's own newest calls show what it is doing; child calls get no activity reports, so none is "queued".
  const agentHead = live && !open && liveHead?.toolFamily === 'agent' && liveHead.status === 'pending' ? liveHead : null
  const childCalls: FocusedCall[] = agentHead ? agentHead.children
    .filter((row): row is Extract<NestedTranscriptRow, { kind: 'tool-use' }> => row.kind === 'tool-use' && !isPeerSpeechCall(row.toolName))
    .slice(-3).map(row => ({ ...row, activity: liveState?.activities[row.toolUseId], awaitingApproval: liveState?.awaitingApproval[row.toolUseId] })) : []
  const rollingList = rollingNow ? rollingCalls(calls.filter(call => call !== liveHead && call.toolUseId !== named?.toolUseId)) : []
  const detailRows = useMemo(() => segment.rows.filter(row => !isFocusedDeliverable(row)), [segment.rows])
  const expandedOutput = open && calls.length > 1 && live ? new Map(calls.flatMap(call => {
    const activity = call === liveHead ? undefined : liveOutputActivity(call)
    return activity ? [[call.toolUseId, <LiveOutput activity={activity} className="focused-item-out" />] as const] : []
  })) : undefined
  const clockCalls = [...(liveHead && !liveDenial ? [liveHead] : []), ...childCalls, ...rollingList]
  return (
    <FocusedCallClock live={live && (Boolean(expandedOutput?.size) || clockCalls.some(call =>
      call.status === 'pending' && (call.activity && call.activity.phase !== 'queued' || !!call.scriptOutput) && !call.preparing && !call.awaitingApproval))}>
    <div className="focused-step">
      <button type="button" className="focused-step-head" data-script-heading={scriptHeading ? '' : undefined} data-blocked={blockedHead ? '' : undefined} data-running={headLine?.verbTone === 'live' && headLine.phase !== 'preparing' ? '' : undefined}
        aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <span className="focused-step-gutter" aria-hidden={leadsWithReview ? undefined : true}>
          {leadsWithReview ? <AutoModeReviewMark review={review} script={scriptHeading} />
            : blockedHead ? <span className="focused-icon"><ReviewShield outcome="blocked" size={17} /></span>
            : <StepMark main={mainTool} calls={calls} fallback={mainMark} />}
        </span>
        <FocusedTicker tickKey={key} className="focused-step-text">{text}</FocusedTicker>
        {leadsWithReview ? null : <AutoModeReviewMark review={review} summary={reviewSummary} script={scriptHeading} />}
        <DiffTotals summary={summary} />
        <StepInterruptions summary={summary} omitStopped={stoppedNamed} />
        <span className="focused-end-chevron" aria-hidden><FocusedChevron /></span>
        {liveHead && headLine && !liveDenial ? <CallMeta call={liveHead} line={headLine} reviewStartedAt={reviewStartedAt} />
          : headNames && mainTool ? <CallMeta call={mainTool} line={headNames.line} scriptFailedCalls={scriptHeading ? summary.errorCount : 0} /> : null}
      </button>
      {liveHead ? <LiveOutput activity={liveOutputActivity(liveHead)} className="focused-head-out" /> : null}
      {agentHead ? <RollingCalls calls={childCalls} callContext={{ ...callContext, signalled: false }} /> : null}
      <RollingCalls calls={rollingList} callContext={callContext} scriptDenials={scriptDenials} />
      {!open && screenshot ? <button type="button" className="focused-shot" aria-label="Open this step" onClick={() => setOpen(true)}>
        <img alt="Latest screenshot" decoding="async" loading="lazy" src={`data:${screenshot.mediaType};base64,${screenshot.data}`} />
      </button> : null}
      <FocusedDisclosure open={open} id={bodyId}>
        <FocusedNamedCallContext.Provider value={headNames?.toolUseId ??
          (liveHead?.toolName === 'REPL' ? liveHead.toolUseId :
            stoppedRow?.kind === 'tool-use' && stoppedRow.toolName === 'REPL' ? stoppedRow.toolUseId : null)}>
          <RetainToolCardAncestorsContext.Provider value={retainStep}>
            <div className="focused-step-body">{renderRows(detailRows, false, expandedOutput)}</div>
          </RetainToolCardAncestorsContext.Provider>
        </FocusedNamedCallContext.Provider>
      </FocusedDisclosure>
    </div>
    </FocusedCallClock>
  )
}

/** The step's icon already says a finished Script is one. */
function withoutScriptWord(line: FocusedCallLine): FocusedCallLine {
  return line.verb === 'Script' && line.target ? { ...line, verb: '' } : line
}

function scriptDenialOverrides(line: FocusedCallLine): boolean {
  return line.phase === 'blocked' || line.phase === 'running' || line.phase === 'queued'
}

function scriptDenialTitle(line: FocusedCallLine): FocusedCallLine {
  return { ...line, phase: 'blocked', verb: 'Blocked', verbTone: null, detail: null }
}

/** One call's words from its line; the verb is dressed by tone and never split from the target. */
function CallWords({ line, call, kind }: { line: FocusedCallLine; call: FocusedCall | null; kind: 'head' | 'row' | 'named' }) {
  const plain = kind === 'head' ? 'focused-step-verb' : ''
  const verbClass = line.verbTone === 'live' ? kind === 'head' ? `focused-step-verb${call?.preparing ? ' focused-live-verb' : ''}` : 'focused-live-verb'
    : line.verbTone === 'queued' ? 'focused-queued-verb' : line.verbTone === 'warn' ? 'focused-warn-verb' : plain
  const targetClass = line.targetFace === 'mono' ? 'focused-step-target' : 'focused-step-title'
  return <>
    {line.verb === ''
      ? <span className={verbClass || (kind === 'named' ? 'focused-step-verb' : '')}>{line.target}</span>
      : <><span className={verbClass}>{line.verb}</span>{' '}<span className={targetClass}>{line.target}</span></>}
    {line.detail ? <span className="focused-step-title"> · {line.detail}</span> : null}
    {call?.additions ? <span className="focused-diff-add"> +{call.additions}</span> : null}
    {call?.preparing ? <span className="focused-caret" /> : null}
  </>
}

function CallMeta({ call, line, reviewStartedAt, scriptFailedCalls = 0 }: {
  call: FocusedCall; line: FocusedCallLine; reviewStartedAt?: number; scriptFailedCalls?: number
}) {
  const now = useContext(FocusedClockContext)
  if (line.verbTone === 'fail' || line.phase === 'blocked' || line.phase === 'queued') return null
  if (line.phase === 'failed') return <span className="focused-meta">Failed</span>
  if (line.phase === 'done' && scriptFailedCalls > 0) {
    return <span className="focused-meta">{scriptFailedCalls} {scriptFailedCalls === 1 ? 'call' : 'calls'} failed</span>
  }
  if (call.status === 'pending' && call.activity && !call.preparing && !call.awaitingApproval) {
    const elapsed = now - (reviewStartedAt ?? call.activity.startedAt)
    if (elapsed >= 2000) {
      const timeout = call.activity.timeoutMs ?? (typeof call.input.timeout === 'number' ? call.input.timeout : null)
      const limit = call.toolFamily === 'bash' && call.activity.phase === 'executing' && !call.input.run_in_background && timeout !== null && elapsed > timeout / 2
      return <span className="focused-meta">{duration(elapsed)}{limit ? <span className="focused-meta-limit"> of {duration(timeout).replace(/ 0s$/, '')}</span> : null}</span>
    }
  }
  return <BackgroundMeta background={line.background} />
}

/** A launch outlives its tool result, so a finished call can still be working. */
function BackgroundMeta({ background }: { background: FocusedCallLine['background'] }) {
  if (background === null) return null
  return background.state === 'running' ? <span className="focused-meta focused-meta-word">in background</span>
    : background.state === 'failed' ? <span className="focused-meta focused-meta-fail">failed</span>
    : <span className="focused-meta focused-meta-warn">stopped</span>
}

function liveOutputActivity(call: FocusedCall) {
  // An unpaired audit row may belong to a different notebook generation.
  if (call.codeMode || call.status !== 'pending') return
  const activity = call.toolName === 'REPL' ? call.scriptOutput : call.activity
  return activity?.phase === 'executing' && activity.output !== undefined ? activity : undefined
}

const LiveOutput = memo(function LiveOutput({ activity, className = '' }: { activity: ReturnType<typeof liveOutputActivity>; className?: string }) {
  const now = useContext(FocusedClockContext)
  if (activity?.output === undefined || now - activity.startedAt < 1500) return null
  const line = activity.output.replace(/\r\n/g, '\n').replace(/\n$/, '').split(/[\n\r]/).at(-1) ?? ''
  const n = activity.totalLines ?? 0
  const count = n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
  return <div className={`focused-live-out ${className}`}><FocusedTicker tickKey={activity.toolUseId} className="">{line}</FocusedTicker><span className="focused-live-count">{count} lines</span></div>
})

function FocusedScriptMark({ row, rolling = false }: { row: FocusedCall; rolling?: boolean }) {
  const calls = codeModeLiveView(row)?.calls
  const icon = useMemo(() => classifyCodeModeCommandIcon(calls ?? []), [calls])
  if (!rolling) return <CommandMark icon={icon} />
  return <span className="focused-call-mark code-mode-identity" data-script-icon={icon.key} aria-hidden>
    <CodeModeCommandIcon icon={icon} size={12} />
  </span>
}

/** One step's mark, from the same set as the finished line. */
function StepMark({ main, calls, fallback }: { main: FocusedCall | undefined; calls: readonly FocusedCall[]; fallback: { mark: string; markClass: string } | null }) {
  const faces = useAgentFaceRegistry()
  if (main?.toolName === 'REPL') return <FocusedScriptMark row={main} />
  if (main?.toolFamily === 'agent') {
    const { id, name } = deriveAgentDisplayVocabulary(agentToolSourceOf(main)).identity
    return <span className="focused-icon focused-icon-face"><AgentFace face={faces.faceFor(id, name)} /></span>
  }
  const kinds = calls.length ? commandKindsOf(main ? [main] : calls) : null
  if (kinds?.length) return <CommandMark icon={commandIconForKinds(kinds)} />
  return <span className={`focused-icon focused-icon-glyph ${fallback?.markClass ?? ''}`}>{fallback?.mark ?? '·'}</span>
}

function RollingCalls({ calls, callContext, scriptDenials }: {
  calls: FocusedCall[]; callContext: FocusedCallContext; scriptDenials?: ReadonlyMap<string, FocusedSummary>
}) {
  const [retained, setRetained] = useState(calls)
  const ids = calls.map(call => call.toolUseId).join(':')
  useEffect(() => {
    setRetained(previous => [...calls, ...previous.filter(call => !calls.some(next => next.toolUseId === call.toolUseId))])
    const timer = setTimeout(() => setRetained(calls), prefersReducedMotion() ? 0 : 220)
    return () => clearTimeout(timer)
  }, [ids])
  const ordered = [...calls, ...retained.filter(call => !calls.some(next => next.toolUseId === call.toolUseId))]
  return <div className="focused-calls">{ordered.map(call => {
    const present = calls.some(next => next.toolUseId === call.toolUseId)
    const base = focusedCallLine(call, callContext)
    const denial = scriptDenialOverrides(base) ? scriptDenials?.get(call.toolUseId) : undefined
    const line = denial ? scriptDenialTitle(base) : base
    return <div key={call.toolUseId} className={`focused-call ${present ? 'focused-call-enter' : 'focused-call-leave'}`} aria-hidden={!present}>
      <div><div className="focused-call-row">
        {call.toolName === 'REPL' ? <FocusedScriptMark row={call} rolling />
          : <span className={`focused-call-mark ${line.markClass}`} aria-hidden>{line.mark}</span>}
        <FocusedTicker tickKey={`${call.toolUseId}:${line.phase}:${line.verb}`} className=""><CallWords line={line} call={call} kind="row" /></FocusedTicker>
        <AutoModeReviewMark review={call.toolName === 'REPL' ? codeModeScriptReview(call) : call.autoModeReview} script={call.toolName === 'REPL'} />
        {denial ? <StepInterruptions summary={denial} /> : <CallMeta call={call} line={line} />}
      </div>{present ? <LiveOutput activity={liveOutputActivity(call)} /> : null}<AgentLatest call={call} callContext={callContext} /></div>
    </div>
  })}</div>
}

/** An agent that is not the step's head still says what it is doing, on one line under its row. */
function AgentLatest({ call, callContext }: { call: FocusedCall; callContext: FocusedCallContext }) {
  if (call.toolFamily !== 'agent' || call.status !== 'pending') return null
  const children = call.children.filter((row): row is Extract<NestedTranscriptRow, { kind: 'tool-use' }> => row.kind === 'tool-use' && !isPeerSpeechCall(row.toolName))
  const latest = children.at(-1)
  if (!latest) return null
  const line = focusedCallLine(latest, { ...callContext, signalled: false })
  return <div className="focused-live-out"><FocusedTicker tickKey={`${latest.toolUseId}:${line.phase}`} className="">{line.verb ? `${line.verb} ${line.target}` : line.target}</FocusedTicker>
    <span className="focused-live-count">{children.length} {children.length === 1 ? 'call' : 'calls'}</span></div>
}

function useLiveClock(live: boolean): number {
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

/** Text that changes in place leaves upward while its replacement rises in. */
function FocusedTicker({ tickKey, className, children }: { tickKey: string; className: string; children: ReactNode }) {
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

function StepInterruptions({ summary, omitStopped = false }: { summary: FocusedSummary; omitStopped?: boolean }) {
  const stopped = omitStopped ? 0 : summary.stoppedCount
  return <>
    {summary.notRunCount > 0 ? <span className="code-mode-not-run-note">{summary.notRunCount} not run</span> : null}
    {stopped > 0 ? <span className="focused-warn-note">{stopped} stopped</span> : null}
  </>
}

function DiffTotals({ summary }: { summary: Pick<FocusedSummary, 'additions' | 'deletions'> }) {
  return summary.additions + summary.deletions > 0 ? <span className="focused-diff">
    {summary.additions > 0 ? <span className="focused-diff-add">+{summary.additions}</span> : null}
    {summary.deletions > 0 ? <span className="focused-diff-remove">−{summary.deletions}</span> : null}
  </span> : null
}

export function FocusedChevron() {
  return (
    <svg className="focused-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="m9 6 6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function prefersReducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}
function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
}
function capitalize(text: string): string { return text.charAt(0).toUpperCase() + text.slice(1) }
