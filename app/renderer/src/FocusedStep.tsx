import { memo, useCallback, useContext, useEffect, useId, useMemo, type ReactNode } from 'react'
import { AgentFace } from './AgentChrome.js'
import { deriveAgentDisplayVocabulary } from './agentIdentity.js'
import { useAgentFaceRegistry } from './agentFace.js'
import { AutoModeReviewMark, ReviewShield } from './AutoModeReviewMark.js'
import { visibleAutoModeReason } from './autoModeReview.js'
import { isSessionBrowserTool, browserToolView } from './browserToolPresentation.js'
import { commandIconForKinds, classifyCodeModeCommandIcon, type CodeModeCommandIconIntent } from './codeModeCommandIcon.js'
import { CodeModeCommandIcon } from './CodeModeCommandIconSvg.js'
import { codeModeEmptyResult } from './codeModeDisplayOutput.js'
import { bashResultHasExit, codeModeForRow } from './codeMode.js'
import { codeModeLiveView, codeModeReviewingChild, codeModeScriptReview } from './codeModeLiveView.js'
import { FocusedClockContext, useLiveClock } from './focusedClock.js'
import { focusedCallLine, focusedCallMark, focusedCallPhase, type FocusedCallContext, type FocusedCallLine } from './focusedCallText.js'
import { FocusedChevron } from './FocusedChevron.js'
import { FocusedDisclosure } from './FocusedDisclosure.js'
import { commandKindsOf } from './focusedGist.js'
import { duration, type FocusedCall } from './focusedLive.js'
import { FocusedLineBody } from './FocusedLineBody.js'
import { shortShellCommand } from './focusedShell.js'
import { toolErrorText } from './focusedLineText.js'
import { DiffTotals, FocusedStepLines, LineResult, LiveOutput, LookText, ShellText } from './FocusedStepLines.js'
import { focusedStepLines, netChangedFiles, REFUSED, scriptEnding, scriptTitle, stepProblems, type StepLine } from './stepTimeline.js'
import { FocusedTicker } from './FocusedTicker.js'
import { focusedToolIconName } from './focusedToolIconName.js'
import { FocusedToolIcon } from './FocusedToolIcon.js'
import { isFocusedDeliverable, latestComputerScreenshot, type FocusedSegment } from './focusedTranscriptLayout.js'
import { isPeerSpeechCall } from './peerSurfaces.js'
import { RetainToolCardAncestorsContext, useToolCardExpanded } from './toolCardExpansion.js'
import { agentToolSourceOf } from './transcriptAgent.js'
import { AgentPanelContext, AgentRevealContext, containsAgentTool } from './transcriptAgentReveal.js'
import { FocusedNamedCallContext, FocusedTurnSettledContext } from './transcriptMode.js'
import type { FocusedLiveState, NestedToolUseRow, NestedTranscriptRow } from './transcriptProjector.js'

type RowRenderer = (rows: readonly NestedTranscriptRow[], narration: boolean) => ReactNode
type StepProps = {
  segment: FocusedSegment
  live: boolean
  /** The newest step; an older one still running says so on its own line. */
  latest: boolean
  preparing?: FocusedCall
  liveState: FocusedLiveState | null
  callContext: FocusedCallContext
  renderRows: RowRenderer
}

const NO_LINES: readonly StepLine[] = []

/** Memoized: only a step with something running receives the live activity. */
export const FocusedStep = memo(function FocusedStep(props: StepProps) {
  const tools = props.segment.rows.filter((row): row is NestedToolUseRow => row.kind === 'tool-use')
  if (props.segment.kind === 'browser') return <BrowserStep {...props} rows={tools} />
  if (tools.length > 1 && tools.every(row => row.toolFamily === 'agent')) return <AgentsStep {...props} rows={tools} />
  const row = tools[0]
  if (row?.toolName === 'REPL') return <ScriptStep {...props} row={row} />
  const call = row ?? props.preparing
  return call ? <CallStep {...props} row={call} /> : null
})

/** Opening a step, and keeping it open for a revealed agent or an opened detail inside it. */
function useStepOpen(segment: FocusedSegment, byDefault: boolean) {
  const [open, setOpen] = useToolCardExpanded(segment.id, byDefault)
  const retain = useCallback(() => setOpen(true), [setOpen])
  const reveal = useContext(AgentRevealContext)
  const revealed = reveal !== null && containsAgentTool(segment.rows, reveal.toolUseId)
  useEffect(() => { if (revealed) setOpen(true) }, [reveal?.sequence, revealed])
  return { open, setOpen, retain, revealed }
}

function StepClock({ live, children }: { live: boolean; children: ReactNode }) {
  const now = useLiveClock(live)
  return <FocusedClockContext.Provider value={now}>{children}</FocusedClockContext.Provider>
}

function StepHead({ open, bodyId, onToggle, gutter, blocked = false, running = false, quiet = false, children }: {
  /** Absent when there is nothing to open. */
  open?: boolean; bodyId?: string; onToggle?: () => void; gutter: ReactNode; blocked?: boolean; running?: boolean; quiet?: boolean; children: ReactNode
}) {
  const flags = { 'data-blocked': blocked ? '' : undefined, 'data-running': running ? '' : undefined, 'data-quiet': quiet ? '' : undefined }
  const content = <><span className="focused-step-gutter">{gutter}</span>{children}</>
  return onToggle ? <button type="button" className="focused-step-head" aria-expanded={open} aria-controls={bodyId} onClick={onToggle} {...flags}>
    {content}<span className="focused-end-chevron" aria-hidden><FocusedChevron /></span>
  </button> : <div className="focused-step-head" {...flags}>{content}</div>
}

const CommandMark = ({ icon }: { icon: CodeModeCommandIconIntent }) =>
  <span className="focused-icon code-mode-identity" data-script-icon={icon.key} aria-hidden><CodeModeCommandIcon icon={icon} size={17} /></span>

function StepMark({ row }: { row: NestedToolUseRow | FocusedCall }) {
  const faces = useAgentFaceRegistry()
  if (row.toolFamily === 'agent') {
    const { id, name } = deriveAgentDisplayVocabulary(agentToolSourceOf(row)).identity
    return <span className="focused-icon focused-icon-face"><AgentFace face={faces.faceFor(id, name)} /></span>
  }
  const named = focusedToolIconName(row.toolName, row.toolFamily)
  if (named) return <span className="focused-icon"><FocusedToolIcon name={named} /></span>
  const kinds = commandKindsOf([row])
  if (kinds?.length) return <CommandMark icon={commandIconForKinds(kinds)} />
  const { mark, markClass } = focusedCallMark(row)
  return <span className={'focused-icon focused-icon-glyph ' + markClass} aria-hidden>{mark}</span>
}

const plural = (count: number, word: string) => count + ' ' + word + (count === 1 ? '' : 's')

function ScriptStep({ segment, live, latest, liveState, callContext, renderRows, row }: StepProps & { row: NestedToolUseRow }) {
  const bodyId = useId()
  const lines = useMemo(() => focusedStepLines(row), [row])
  const audit = codeModeForRow(row)
  // Its launch returned while the Script goes on without the turn.
  const detached = row.status !== 'cancelled' && audit?.status === 'running' && !!audit.taskId
  const over = useContext(FocusedTurnSettledContext) && !detached
  const ending = useMemo(() => scriptEnding(row, lines) ??
    (over && row.status === 'pending' ? { label: 'Stopped', reason: null, tone: null } : null), [row, lines, over])
  const title = useMemo(() => scriptTitle(row, lines), [row, lines])
  const icon = useMemo(() => classifyCodeModeCommandIcon(codeModeLiveView(row)?.calls ?? []), [row])
  const files = useMemo(() => netChangedFiles([row]), [row])
  const totals = { additions: files.reduce((sum, file) => sum + file.additions, 0), deletions: files.reduce((sum, file) => sum + file.deletions, 0) }
  const review = codeModeScriptReview(row)
  const told = lines.some(line => line.state === 'blocked' && line.reason !== null)
  // The call that was refused gives the reason on its own line.
  const refusal = review?.outcome === 'blocked' ? { reason: visibleAutoModeReason(review) ?? null }
    : audit?.status === 'blocked' ? { reason: told ? null : audit.error ?? null } : null
  // Work shows without a click. A step that only read or searched is one line until opened.
  const worked = lines.some(line => line.kind !== 'look') || !!ending || !!refusal
  const { open, setOpen, retain, revealed } = useStepOpen(segment, worked)
  const emptyResult = !lines.length && !ending && !refusal && audit?.status === 'completed' ? codeModeEmptyResult(audit) : null
  const running = live && row.status === 'pending' && !refusal
  const awaiting = !!liveState?.awaitingApproval[row.toolUseId]
  const childAwaits = lines.some(line => liveState?.awaitingApproval[line.row.toolUseId])
  const phase = running ? focusedCallPhase({ ...row, activity: liveState?.activities[row.toolUseId] ?? row.activity, awaitingApproval: awaiting || childAwaits ? true : undefined }, callContext.signalled) : null
  const reviewing = phase === 'reviewing' ? codeModeReviewingChild(row) : undefined
  const startedAt = reviewing?.activity?.startedAt ?? reviewing?.autoModeReview?.startedAt ?? liveState?.activities[row.toolUseId]?.startedAt
  // The running line under the title has its own clock.
  const showsRunning = lines.some(line => line.state === 'running' && line.kind === 'command')
  const childRuns = lines.some(line => line.state === 'running' && liveState?.activities[line.row.toolUseId]?.phase === 'executing')
  const canOpen = lines.length > 0 || !!emptyResult || !!ending?.reason || !!refusal
  const commands = lines.filter(line => line.kind === 'command')
  const problems = stepProblems(lines)
  return <StepClock live={(running || detached) && (childRuns || startedAt !== undefined && !awaiting && !childAwaits)}>
    <div className="focused-step" data-script="">
      <StepHead open={open} bodyId={bodyId} onToggle={canOpen ? () => setOpen(!open) : undefined} blocked={!!refusal} running={phase === 'running' || phase === 'reviewing' || detached} quiet={!worked}
        gutter={!refusal ? <CommandMark icon={icon} /> : review?.outcome === 'blocked' ? <AutoModeReviewMark review={review} script />
          : <span className="focused-icon"><ReviewShield outcome="blocked" size={17} /></span>}>
        <span className="focused-step-text"><span className="focused-step-verb">{title}</span></span>
        {refusal ? null : <AutoModeReviewMark review={review} script />}
        <DiffTotals summary={totals} />
        {phase ? <ScriptPhase phase={phase} startedAt={startedAt} latest={latest} told={open && (childAwaits && !awaiting || showsRunning && latest || !!reviewing)} />
          : detached && !refusal ? <span className="focused-meta focused-line-running"><span className="focused-line-dot" aria-hidden />Running in background</span> : null}
        {!open && (worked || problems.length) ? <span className="focused-step-closed">
          {[files.length ? plural(files.length, 'file') : null, commands.length ? plural(commands.length, 'command') : null].filter(Boolean).join(', ')}
          {refusal ? <span className="focused-line-bad">Blocked</span> : ending ? <span className={ending.tone === 'bad' ? 'focused-line-bad' : undefined}>{ending.label}</span>
            : problems.length ? <span className="focused-line-bad">{problems.join(', ')}</span> : null}
        </span> : null}
      </StepHead>
      {open && canOpen ? <div id={bodyId} className="focused-step-lines">
        <FocusedTurnSettledContext.Provider value={over}>
        <RetainToolCardAncestorsContext.Provider value={retain}>
          {refusal ? refusal.reason ? <div className="focused-step-ending" data-tone="bad"><b>Blocked</b> {refusal.reason}</div> : null
            : ending ? <div className="focused-step-ending" data-tone={ending.tone ?? undefined}><b>{ending.label}</b>{ending.reason ? ' ' + ending.reason : null}</div> : null}
          {emptyResult ? <div className="focused-box"><div className="focused-box-note">{emptyResult}</div></div> : null}
          <FocusedStepLines lines={lines} liveState={running || detached ? liveState : null} callContext={callContext} renderRows={renderRows} showAll={revealed} />
        </RetainToolCardAncestorsContext.Provider>
        </FocusedTurnSettledContext.Provider>
      </div> : null}
    </div>
  </StepClock>
}

function ScriptPhase({ phase, startedAt, latest, told }: {
  phase: ReturnType<typeof focusedCallPhase>; startedAt?: number; latest: boolean
  /** The line it is about is in view and says it. */
  told: boolean
}) {
  const now = useContext(FocusedClockContext)
  if (told) return null
  const elapsed = startedAt === undefined ? null : Math.max(0, now - startedAt)
  const time = elapsed !== null && elapsed >= 2000 ? ' ' + duration(elapsed) : ''
  if (phase === 'approval') return <span className="focused-meta focused-warn-verb">Waiting for approval</span>
  if (phase === 'queued') return <span className="focused-meta">Queued</span>
  if (phase === 'reviewing') return <span className="focused-meta">Reviewing{time}</span>
  if (phase !== 'running') return null
  if (!latest) return <span className="focused-meta focused-line-running"><span className="focused-line-dot" aria-hidden />Still running{time}</span>
  return time ? <span className="focused-meta">{time.trim()}</span> : null
}

function CallStep({ segment, live, latest, preparing, liveState, callContext, renderRows, row }: StepProps & { row: NestedToolUseRow | FocusedCall }) {
  const bodyId = useId()
  const activity = liveState?.activities[row.toolUseId] ?? row.activity
  const call: FocusedCall = useMemo(() => ({ ...row, activity, awaitingApproval: liveState?.awaitingApproval[row.toolUseId] ? true : undefined }), [row, activity, liveState?.awaitingApproval])
  const pending = row.status === 'pending' && !row.result
  const lines = useMemo(() => pending || preparing ? NO_LINES : focusedStepLines(row), [pending, preparing, row])
  const only = lines.length === 1 && lines[0]!.kind !== 'row' ? lines[0]! : null
  const over = useContext(FocusedTurnSettledContext)
  const words = focusedCallLine(call, live ? callContext : { ...callContext, signalled: false })
  // The turn ended before the call did.
  const line: FocusedCallLine = over && pending && words.phase !== 'stopped' ? { ...words, phase: 'stopped', verb: 'Stopped', verbTone: null } : words
  const refused = line.phase === 'blocked'
  const { open, setOpen, retain, revealed } = useStepOpen(segment, false)
  const review = row.autoModeReview
  const leadsWithReview = refused && review?.outcome === 'blocked'
  const reason = refused ? visibleAutoModeReason(review) ?? row.result?.content : only?.state === 'declined' || only?.kind === 'file' && only.state === 'failed' ? only.reason : null
  const running = live && pending
  const screenshot = latestComputerScreenshot([row])
  const detailRows = useMemo(() => segment.rows.filter(item => !isFocusedDeliverable(item)), [segment.rows])
  const childCalls = running && !open && row.toolFamily === 'agent' ? row.children
    .filter((child): child is NestedToolUseRow => child.kind === 'tool-use' && !isPeerSpeechCall(child.toolName)).slice(-3) : []
  const several = lines.length > 1
  const key = several ? 'lines' : only ? 'done:' + only.key + ':' + only.state : line.phase + ':' + line.verb
  // Nothing more to say than the line itself.
  const canOpen = !preparing && only?.state !== 'declined' && !(row.toolFamily === 'skill' && row.status === 'success' && /^Launching skill: \S+$/.test(row.result?.content.trim() ?? ''))
  return <StepClock live={running && !call.awaitingApproval && activity !== undefined && activity.phase !== 'queued'}>
    <div className="focused-step">
      <StepHead open={open} bodyId={bodyId} onToggle={canOpen ? () => setOpen(!open) : undefined} blocked={refused} running={running && line.verbTone === 'live'}
        gutter={leadsWithReview ? <AutoModeReviewMark review={review} /> : refused ? <span className="focused-icon"><ReviewShield outcome="blocked" size={17} /></span> : <StepMark row={row} />}>
        <FocusedTicker tickKey={key} className="focused-step-text">
          {several ? <span className="focused-step-verb">{scriptTitle({ ...row, input: {} } as NestedToolUseRow, lines)}</span>
            : only ? <OnlyLineWords line={only} /> : <CallWords line={line} call={call} />}
        </FocusedTicker>
        {leadsWithReview ? null : <AutoModeReviewMark review={review} />}
        {only ? <span className="focused-line-result"><LineResult line={only} awaiting={false} callContext={callContext} /></span>
          : <CallMeta call={call} line={line} latest={latest} />}
      </StepHead>
      {reason ? <div className="focused-step-why">{toolErrorText(reason)}</div> : null}
      {running && !open && row.toolFamily === 'bash' && activity ? <div className="focused-head-out"><LiveOutput activity={activity} /></div> : null}
      {childCalls.length ? <ul className="focused-child-calls">{childCalls.map(child => <li key={child.toolUseId}><ChildCall row={child} callContext={callContext} /></li>)}</ul> : null}
      {!open && screenshot ? <button type="button" className="focused-shot" aria-label="Open this step" onClick={() => setOpen(true)}>
        <img alt="Latest screenshot" decoding="async" loading="lazy" src={'data:' + screenshot.mediaType + ';base64,' + screenshot.data} />
      </button> : null}
      <FocusedDisclosure open={open && canOpen} id={bodyId}>
        <RetainToolCardAncestorsContext.Provider value={retain}>
          {several ? <div className="focused-step-lines"><FocusedStepLines lines={lines} liveState={null} callContext={callContext} renderRows={renderRows} showAll={revealed} /></div>
            : only ? <div className="focused-step-lines"><FocusedLineBody line={only} renderRows={renderRows} /></div>
            : running && row.toolFamily === 'bash' ? <div className="focused-step-lines"><FocusedLineBody line={runningCommand(row)} activity={activity} renderRows={renderRows} /></div>
            : <FocusedNamedCallContext.Provider value={row.toolUseId}><div className="focused-step-body">{renderRows(detailRows, false)}</div></FocusedNamedCallContext.Provider>}
        </RetainToolCardAncestorsContext.Provider>
      </FocusedDisclosure>
    </div>
  </StepClock>
}

const runningCommand = (row: NestedToolUseRow): StepLine => {
  const command = typeof row.input.command === 'string' ? row.input.command : ''
  return { kind: 'command', key: row.toolUseId, row, state: 'running', reason: null, command, short: command.trim(), verdict: { tone: null, text: null }, savedOutput: undefined }
}

function OnlyLineWords({ line }: { line: StepLine }) {
  if (line.kind === 'look') return <LookText line={line} />
  if (line.kind === 'command') {
    const verb = line.state === 'background' ? 'Started ' : line.state === 'stopped' ? 'Stopped ' : REFUSED.has(line.state) || line.state === 'failed' && !bashResultHasExit(line.row.result?.content) ? '' : 'Ran '
    return <>{verb ? <span className="focused-step-verb">{verb}</span> : null}<ShellText command={line.short} full={line.command} /></>
  }
  if (line.kind !== 'file') return null
  const name = line.path.slice(line.path.lastIndexOf('/') + 1)
  const verb = line.state === 'failed' ? 'Failed to edit' : REFUSED.has(line.state) ? 'Edit' : line.deleted ? 'Deleted' : line.created ? 'Created' : 'Edited'
  return <><span className="focused-step-verb">{verb}</span> <code title={line.path}>{name || 'a file'}</code></>
}

/** One call's words from its line; the verb is dressed by tone and never split from the target. */
function CallWords({ line, call }: { line: FocusedCallLine; call: FocusedCall }) {
  const verbClass = line.verbTone === 'live' ? call.preparing ? 'focused-step-verb focused-live-verb' : 'focused-step-verb'
    : line.verbTone === 'queued' ? 'focused-queued-verb' : line.verbTone === 'warn' ? 'focused-warn-verb' : 'focused-step-verb'
  const command = call.toolFamily === 'bash' && !call.preparing && line.targetFace === 'mono' && typeof call.input.command === 'string' ? call.input.command : null
  return <>
    {line.verb === '' ? <span className="focused-step-verb">{line.target}</span>
      : <><span className={verbClass}>{line.verb}</span>{' '}{command ? <ShellText command={shortShellCommand(command)} full={command} />
        : <span className={line.targetFace === 'mono' ? 'focused-step-target' : 'focused-step-title'}>{line.target}</span>}</>}
    {line.detail ? <span className="focused-step-title"> · {line.detail}</span> : null}
    {call.additions ? <span className="focused-diff-add"> +{call.additions}</span> : null}
    {call.preparing ? <span className="focused-caret" /> : null}
  </>
}

function CallMeta({ call, line, latest }: { call: FocusedCall; line: FocusedCallLine; latest: boolean }) {
  const now = useContext(FocusedClockContext)
  if (line.verbTone === 'fail' || line.phase === 'blocked' || line.phase === 'queued') return null
  if (line.phase === 'failed') return <span className="focused-meta">Failed</span>
  if (call.status === 'pending' && call.activity && !call.preparing && !call.awaitingApproval) {
    const elapsed = now - call.activity.startedAt
    if (elapsed >= 2000) {
      const timeout = call.activity.timeoutMs ?? (typeof call.input.timeout === 'number' ? call.input.timeout : null)
      const limit = call.toolFamily === 'bash' && call.activity.phase === 'executing' && !call.input.run_in_background && timeout !== null && elapsed > timeout / 2
      return <span className="focused-meta">{latest || line.phase !== 'running' ? '' : 'Still running '}{duration(elapsed)}{limit ? <span className="focused-meta-limit"> of {duration(timeout).replace(/ 0s$/, '')}</span> : null}</span>
    }
  }
  const { background } = line
  if (background === null) return null
  return background.state === 'running' ? <span className="focused-meta focused-meta-word">in background</span>
    : background.state === 'failed' ? <span className="focused-meta focused-meta-fail">failed</span>
    : <span className="focused-meta focused-meta-warn">stopped</span>
}

function ChildCall({ row, callContext }: { row: NestedToolUseRow; callContext: FocusedCallContext }) {
  const { mark, markClass } = focusedCallMark(row)
  const line = focusedCallLine(row, { ...callContext, signalled: false })
  return <><span className={'focused-call-mark ' + markClass} aria-hidden>{mark}</span><span className="focused-child-call-text">{line.verb} {line.target}</span>
    {line.phase === 'failed' ? <span className="focused-meta">Failed</span> : null}</>
}

/** Agents started together: one line each, with who is doing what. */
function AgentsStep({ segment, live, liveState, callContext, renderRows, rows }: StepProps & { rows: readonly NestedToolUseRow[] }) {
  const bodyId = useId()
  const { open, setOpen, retain } = useStepOpen(segment, true)
  const running = live && rows.some(row => row.status === 'pending')
  const failed = rows.filter(row => deriveAgentDisplayVocabulary(agentToolSourceOf(row)).state.key === 'failed').length
  return <StepClock live={running}>
    <div className="focused-step">
      <StepHead open={open} bodyId={bodyId} onToggle={() => setOpen(!open)} running={running}
        gutter={<span className="focused-icon focused-icon-glyph text-accent" aria-hidden>◆</span>}>
        <span className="focused-step-text"><span className="focused-step-verb">{running ? 'Asking' : 'Asked'} {rows.length} agents</span></span>
        {!open && failed ? <span className="focused-step-closed"><span className="focused-line-bad">{failed} failed</span></span> : null}
      </StepHead>
      {open ? <div id={bodyId} className="focused-step-lines">
        <RetainToolCardAncestorsContext.Provider value={retain}>
          {rows.map(row => <AgentLine key={row.toolUseId} row={row} startedAt={liveState?.activities[row.toolUseId]?.startedAt} callContext={callContext} renderRows={renderRows} />)}
        </RetainToolCardAncestorsContext.Provider>
      </div> : null}
    </div>
  </StepClock>
}

function AgentLine({ row, startedAt, callContext, renderRows }: { row: NestedToolUseRow; startedAt?: number; callContext: FocusedCallContext; renderRows: RowRenderer }) {
  const faces = useAgentFaceRegistry()
  const now = useContext(FocusedClockContext)
  const openPanel = useContext(AgentPanelContext)
  const reveal = useContext(AgentRevealContext)
  const [open, setOpen] = useToolCardExpanded('agent-line:' + row.toolUseId, false)
  useEffect(() => { if (reveal?.toolUseId === row.toolUseId) setOpen(true) }, [reveal?.sequence, reveal?.toolUseId, row.toolUseId])
  const { identity, state } = deriveAgentDisplayVocabulary(agentToolSourceOf(row))
  const spent = row.agentCompletion?.usage?.durationMs ?? (row.input.run_in_background === true ? undefined : row.result?.durationMs)
  const active = state.key === 'running' || state.key === 'background'
  const { target } = focusedCallLine(row, callContext)
  return <div className="focused-line" data-kind="agent">
    <button type="button" className="focused-line-head" aria-expanded={openPanel ? undefined : open} onClick={() => openPanel ? openPanel(row) : setOpen(!open)}>
      <span className="focused-icon-face"><AgentFace face={faces.faceFor(identity.id, identity.name)} pulse={active} /></span>
      <b>{identity.name ?? 'Agent'}</b>
      <span className="focused-line-text">{target}</span>
      <span className="focused-line-result">
        {active ? <span className="focused-line-running"><span className="focused-line-dot" aria-hidden />{startedAt === undefined ? 'Running' : duration(Math.max(0, now - startedAt))}</span>
          : <><span className={state.key === 'completed' ? 'focused-line-good' : state.key === 'failed' ? 'focused-line-bad' : undefined}>{state.key === 'completed' ? 'Done' : state.label}</span>
            {spent !== undefined ? <span className="focused-line-time">{duration(spent)}</span> : null}</>}
      </span>
    </button>
    {open ? <FocusedNamedCallContext.Provider value={row.toolUseId}><div className="focused-step-body">{renderRows([row], false)}</div></FocusedNamedCallContext.Provider> : null}
  </div>
}

/** A run of browser actions as one step: where it went, the last picture, and every action once opened. */
function BrowserStep({ segment, live, liveState, renderRows, rows }: StepProps & { rows: readonly NestedToolUseRow[] }) {
  const bodyId = useId()
  const { open, setOpen, retain } = useStepOpen(segment, false)
  const views = useMemo(() => rows.flatMap(row => {
    if (!isSessionBrowserTool(row.toolName)) return []
    const phase = focusedCallPhase(row, !!row.activity)
    return [{ row, phase, view: browserToolView(row.toolName, row.input, phase, row.result, visibleAutoModeReason(row.autoModeReview)) }]
  }), [rows])
  const last = views.at(-1)
  const newest = [...views].reverse()
  const place = newest.find(({ view }) => view.location)?.view.location
  const picture = newest.find(({ view }) => view.image)?.view.image
  const problems = (['failed', 'blocked'] as const).flatMap(kind => {
    const count = views.filter(({ phase }) => phase === kind).length
    return count ? [count + ' ' + kind] : []
  })
  const problem = newest.find(({ phase }) => phase === 'failed' || phase === 'blocked')?.view.error
  const running = live && last?.phase === 'running'
  const awaiting = rows.some(row => liveState?.awaitingApproval[row.toolUseId])
  // One action already reads as one line.
  if (rows.length === 1) return <div className="focused-browser-rows">{renderRows(rows, false)}</div>
  return <div className="focused-step">
    <StepHead open={open} bodyId={bodyId} onToggle={() => setOpen(!open)} running={running} gutter={<span className="focused-icon"><FocusedToolIcon name="browser" /></span>}>
      <span className="focused-step-text"><span className="focused-step-verb">{running ? last!.view.verb : 'Used the browser'}</span>
        {place ? <>{running ? ' ' : ' at '}<code title={place.title}>{place.host || place.path.split('/').at(-1) || place.path}</code></> : null}</span>
      <span className="focused-meta">{plural(rows.length, 'action')}</span>
      {awaiting ? <span className="focused-meta focused-warn-verb">Waiting for approval</span> : null}
      {problems.length ? <span className="focused-line-bad focused-meta">{problems.join(', ')}</span> : null}
    </StepHead>
    {!open && problem ? <div className="focused-step-why">{problem}</div> : null}
    {!open && picture ? <button type="button" className="focused-shot" aria-label="Open this step" onClick={() => setOpen(true)}>
      <img alt="Latest screenshot" decoding="async" loading="lazy" src={'data:' + picture.mediaType + ';base64,' + picture.data} />
    </button> : null}
    <FocusedDisclosure open={open} id={bodyId}>
      <RetainToolCardAncestorsContext.Provider value={retain}><div className="focused-step-lines focused-browser-rows">{renderRows(rows, false)}</div></RetainToolCardAncestorsContext.Provider>
    </FocusedDisclosure>
  </div>
}
