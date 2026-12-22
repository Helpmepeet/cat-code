import { memo, useCallback, useContext, useMemo, useReducer, type ReactNode } from 'react'
import { AutoModeReviewMark, AutoModeReviewReason } from './AutoModeReviewMark.js'
import { commandAutoModeReview, summarizeAutoModeReviews, visibleAutoModeReason } from './autoModeReview.js'
import { BoundedChildList } from './BoundedChildList.js'
import { CodeModeCommandIcon } from './CodeModeCommandIconSvg.js'
import { CodeModePartialChanges } from './CodeModePartialChanges.js'
import { CodeModeDot, CodeModeNotRunMember, CodeModePath, CodeModeStepHeader } from './CodeModeStep.js'
import { codeModeCallCompleted, codeModeCallExecuted, codeModeForRow, type CodeModeCall } from './codeMode.js'
import { codeModeChildView } from './codeModeChildView.js'
import { classifyCodeModeCommandIcon } from './codeModeCommandIcon.js'
import { codeModeDisplayOutput, codeModeEmptyResult } from './codeModeDisplayOutput.js'
import { codeModeChildIsReviewing, codeModeLiveView, codeModeScriptReview } from './codeModeLiveView.js'
import { codeModeMcpName, codeModeStepDirectory, codeModeStepHasError, codeModeSteps, isDuplicateScriptDenial, type CodeModeStep } from './codeModeSteps.js'
import { FilePathMenuContext } from './filePathActions.js'
import { focusedCallPhase } from './focusedCallText.js'
import { FAMILY_STYLE } from './toolCardPalette.js'
import { createToolCardExpansionStore, RetainToolCardAncestorsContext, ToolCardExpansionContext, useToolCardExpanded, useToolCardExpansionStore } from './toolCardExpansion.js'
import { TOOL_CARD_BAND_CLASS, TOOL_CARD_BODY_CLASS, TOOL_CARD_HEADER_CLASS, TOOL_CARD_SHELL_CLASS, ToolCardStyleContext } from './toolCardStyle.js'
import { ToolsExpandedContext } from './toolsExpanded.js'
import { TranscriptFileScopeContext, scopedTranscriptFilePath } from './transcriptFileScope.js'
import { FocusedNamedCallContext } from './transcriptMode.js'
import type { FocusedLiveState, NestedToolUseRow } from './transcriptProjector.js'
import { displayFilePath, toolCardFilePath } from './transcriptToolTarget.js'
import './codeMode.css'

const NO_CALLS: readonly CodeModeCall[] = []

export type CodeModeMemberPresentation = {
  cwd: string | null
  file: string | null
  status?: string
  error?: string
  savedOutput?: CodeModeCall['savedOutput']
  grouped: boolean
  pathPrefix?: string
  openResult: boolean
}

function codeModeGroupDefaultOpen(step: CodeModeStep, echoedCall: string | undefined): boolean {
  return step.members.some(member => member.status === 'blocked' || member.status === 'unknown' ||
    member.child?.autoModeReview?.scope === 'one_action' || member.call.toolUseId === echoedCall)
}

function CodeModeGroup({ expansionKey, step, defaultOpen, sessionId, childApprovals, onToggleFiles, renderMember }: {
  expansionKey: string
  step: CodeModeStep
  defaultOpen: boolean
  sessionId: NestedToolUseRow['sessionId']
  childApprovals: FocusedLiveState['awaitingApproval'] | null
  onToggleFiles: () => void
  renderMember: (member: CodeModeStep['members'][number], grouped: boolean, prefix?: string) => ReactNode
}) {
  const first = step.members[0]!
  const running = step.members.filter(member => member.status === 'running')
  const status = step.members.find(member => member.status === 'blocked')?.status
    ?? step.members.find(member => member.status === 'unknown')?.status
    ?? running[0]?.status ?? step.members.find(member => member.status === 'failed' || member.status === 'cancelled')?.status
  const [open, setOpen] = useToolCardExpanded(expansionKey, defaultOpen)
  const retainGroup = useCallback(() => setOpen(true), [setOpen])
  const keys = useMemo(() => step.members.map(member => member.call.toolUseId), [step])
  const prefix = first.family === 'read' ? codeModeStepDirectory(step) : undefined
  const count = step.members.length
  const completed = step.members.filter(member => member.status === undefined && codeModeCallCompleted(member.call))
  const failures = step.members.filter(member => member.status === 'failed').length
  const outcomeLabel = failures ? first.family === 'edit' ? `${failures} failed attempt${failures === 1 ? '' : 's'}`
    : `${failures} ${failures === 1 ? 'call' : 'calls'} failed` : undefined
  const fileCount = first.family === 'read' ? new Set(completed.flatMap(member => member.file
    ? [scopedTranscriptFilePath(member.file, member.cwd ?? undefined)] : [])).size : 0
  const commandCount = first.family === 'bash' ? step.members.filter(({ call, child, status }) =>
    status !== 'running' && status !== 'not-run' && status !== 'unknown' &&
    codeModeCallExecuted(call, child?.result?.isError ? child.result.content : undefined)).length : 0
  const label = first.family === 'edit' && first.file ? <>
    <CodeModePath path={first.file} cwd={first.cwd} sessionId={sessionId} />
    <span className="code-mode-member-aside">{completed.length} {completed.length === 1 ? 'edit' : 'edits'}</span>
  </> : first.family === 'read' ? <>
    <span className="code-mode-member-main">{fileCount ? `${fileCount} ${fileCount === 1 ? 'file' : 'files'} read` : 'No files read'}</span>
    {prefix ? <span className="code-mode-member-aside">{prefix}</span> : null}
  </> : <>
    <span className="code-mode-member-main">{first.family === 'mcp' ? codeModeMcpName(first.call.name) : first.call.name}</span>
    <span className="code-mode-member-aside code-mode-member-count">{first.family === 'bash' ? `${commandCount} ${commandCount === 1 ? 'command' : 'commands'} ran` : `${count} calls`}</span>
  </>
  const phase = running.some(({ call }) => childApprovals?.[call.toolUseId]) ? 'Waiting for approval'
    : running.some(({ child }) => child && codeModeChildIsReviewing(child)) ? 'Reviewing' : undefined
  const reviews = useMemo(() => summarizeAutoModeReviews(step.members.map(({ child }) =>
    child?.autoModeReview?.scope === 'one_action' ? undefined : commandAutoModeReview(child?.autoModeReview))), [step])
  const digest = step.adds || step.dels ? <CodeModeCounts adds={step.adds} dels={step.dels} />
    : running.length > 0 ? `${count - running.length} of ${count}` : undefined
  return <div className="code-mode-step">
    <CodeModeStepHeader className="code-mode-group-header" expanded={open} onToggle={() => {
      setOpen(!open)
      if (first.family !== 'edit' && step.changedPaths.size) onToggleFiles()
    }}
      family={first.family} label={label} digest={digest} status={status} outcomeLabel={outcomeLabel} phase={phase}
      pulse={running.length > 0} review={<AutoModeReviewMark summary={reviews} />} />
    {open ? <RetainToolCardAncestorsContext.Provider value={retainGroup}>
      <BoundedChildList className="code-mode-group-body" keys={keys} estimatedChildHeight={22}
        renderChild={index => renderMember(step.members[index]!, true, prefix)} />
    </RetainToolCardAncestorsContext.Provider> : null}
  </div>
}

export function CodeModeCounts({ adds, dels }: { adds: number; dels: number }) {
  return <>
    {adds > 0 ? <span className="code-mode-add">+{adds}</span> : null}
    {dels > 0 ? <span className="code-mode-del">−{dels}</span> : null}
  </>
}

export const CodeModeCard = memo(function CodeModeCard({ row, renderChild, renderCall, waitingForApproval = false, childApprovals = null }: {
  row: NestedToolUseRow
  renderChild: (row: NestedToolUseRow['children'][number]) => ReactNode
  renderCall?: (row: NestedToolUseRow, presentation: CodeModeMemberPresentation) => ReactNode
  waitingForApproval?: boolean
  childApprovals?: FocusedLiveState['awaitingApproval'] | null
}) {
  const cell = codeModeLiveView(row)
  const audit = codeModeForRow(row)
  const scriptReview = codeModeScriptReview(row)
  const calls = cell?.calls ?? NO_CALLS
  const icon = useMemo(() => classifyCodeModeCommandIcon(calls), [calls])
  const { style } = useContext(ToolCardStyleContext)
  const { expanded: defaults } = useContext(ToolsExpandedContext)
  const headerless = useContext(FocusedNamedCallContext) === row.toolUseId
  const fileCwd = useContext(FilePathMenuContext)?.cwd ?? null
  const scopes = useContext(TranscriptFileScopeContext)
  const cwd = scopes?.get(row.id) ?? fileCwd
  const id = `${row.sessionId}:${row.toolUseId}`
  const code = cell?.code ?? (typeof row.input.code === 'string' ? row.input.code : '')
  const lineCount = useMemo(() => code ? code.split('\n').length : 0, [code])
  const { steps, reasons, families } = useMemo(() => codeModeSteps({
    parent: row, calls, lineCount, cwd, scopes: scopes ?? undefined, generation: cell?.generation,
  }), [row, calls, lineCount, cwd, scopes, cell?.generation])
  const attention = useMemo(() => steps.some(step => step.members.some(member =>
    member.status === 'blocked' || member.status === 'unknown')), [steps])
  const failedCalls = useMemo(() => steps.reduce((total, step) => total + step.members.filter(member => member.status === 'failed').length, 0), [steps])
  const sharedExpansionStore = useToolCardExpansionStore()
  const expansionStore = useMemo(() => sharedExpansionStore ?? createToolCardExpansionStore(), [sharedExpansionStore])
  const [groupRevision, onToggleFiles] = useReducer((revision: number) => revision + 1, 0)
  const keys = useMemo(() => steps.map(step => step.key), [steps])
  const extraChildren = useMemo(() => {
    const audited = new Set(calls.map(call => call.toolUseId))
    return row.children.filter(child => child.kind !== 'tool-use' || (
      !audited.has(child.toolUseId) && !(cell && child.codeMode?.cellId === row.toolUseId)
    ))
  }, [row.children, row.toolUseId, calls, !!cell])
  const childKeys = useMemo(() => extraChildren.map(child => child.id), [extraChildren])
  const description = cell?.description ?? (typeof row.input.description === 'string' ? row.input.description : 'Script')
  const phase = focusedCallPhase({ ...row, awaitingApproval: waitingForApproval ? true : undefined }, true)
  const status = phase === 'preparing' ? 'writing' : phase === 'reviewing' ? 'reviewing' : phase === 'approval' ? 'approval' : phase === 'queued' ? 'waiting' :
    scriptReview?.outcome === 'blocked' ? 'blocked' :
    cell?.status ?? (row.status === 'cancelled' ? 'cancelled' : row.status === 'error' ? 'failed' : row.status === 'success' ? 'completed' : 'running')
  const [expandedChoice, setPicked] = useToolCardExpanded(row.toolUseId,
    row.status === 'pending' || status === 'blocked' || status === 'unknown' || attention || !!visibleAutoModeReason(scriptReview) || defaults)
  const expanded = headerless || expandedChoice
  const retainScript = useCallback(() => setPicked(true), [setPicked])
  const statusLabel = status === 'writing' ? 'Writing' : status === 'reviewing' ? 'Reviewing' : status === 'approval' ? 'Waiting for approval' : status === 'waiting' ? (row.activity?.phase === 'queued' ? 'Waiting for another script' : 'Waiting') : status === 'yielded' ? 'Paused' : status === 'unknown' ? 'Outcome unknown'
    : status === 'blocked' ? 'Blocked' : status === 'cancelled' ? 'Stopped' : status === 'failed' ? 'Script failed'
    : status === 'completed' && failedCalls ? `${failedCalls} ${failedCalls === 1 ? 'call' : 'calls'} failed` : null
  const partial = !!cell?.changedFiles.length && (codeModeStepHasError(status) || status === 'yielded')
  const changedFiles = cell?.changedFiles
  const echoedCall = useMemo(() => {
    if (!expanded || (!steps.length && !extraChildren.length)) return undefined
    const explained = new Set(reasons)
    if (audit?.error) explained.add(audit.error)
    const output = audit ? codeModeDisplayOutput(audit, explained) : row.result?.content
    const text = output?.trim()
    if (!text) return undefined
    for (const step of steps) for (const member of step.members) {
      if (member.status === 'failed' || !(member.child?.result || member.call.result)) continue
      const content = codeModeChildView(row, member.call, member.child).result?.content
      if (member.status === 'blocked' ? content === output : content?.trimStart().startsWith(text)) return member.call.toolUseId
    }
    return extraChildren.find((child): child is NestedToolUseRow => child.kind === 'tool-use' &&
      !!child.result?.content.trimStart().startsWith(text))?.toolUseId
  }, [row, audit, reasons, steps, extraChildren, expanded])
  const unlistedChanges = useMemo(() => {
    if (!expanded || !changedFiles?.length) return []
    const visiblePaths = new Set<string>()
    for (const step of steps) {
      if (!step.changedPaths.size) continue
      const first = step.members[0]!
      const key = `code-mode-group:${id}:${step.key}`
      if (step.members.length === 1 || (expansionStore.get(key) ?? codeModeGroupDefaultOpen(step, echoedCall))) {
        for (const path of step.changedPaths) visiblePaths.add(path)
      } else if (first.family === 'edit' && first.file) {
        const path = scopedTranscriptFilePath(first.file, first.cwd ?? undefined)
        if (step.changedPaths.has(path)) visiblePaths.add(path)
      }
    }
    return changedFiles.filter(file => !visiblePaths.has(scopedTranscriptFilePath(file.path, cwd ?? undefined)))
  }, [expanded, changedFiles, steps, id, expansionStore, groupRevision, cwd, echoedCall])
  const changedKeys = useMemo(() => unlistedChanges.map(file => file.path), [unlistedChanges])
  const showError = cell?.error && !reasons.has(cell.error) && visibleAutoModeReason(scriptReview) !== cell.error && !isDuplicateScriptDenial(scriptReview, cell.error)
  const needsEmptyResult = expanded && !steps.length && !extraChildren.length && !unlistedChanges.length && !showError
  const emptyResult = useMemo(() => needsEmptyResult && audit?.status === 'completed'
    ? codeModeEmptyResult(audit) : undefined, [needsEmptyResult, audit])
  const loneBash = steps.length === 1 && steps[0]?.members.length === 1 && steps[0].members[0]?.call.name === 'Bash'
    ? steps[0].members[0] : undefined
  const bashResult = useMemo(() => loneBash ? codeModeChildView(row, loneBash.call, loneBash.child).result : undefined, [row, loneBash])
  const renderMember = (member: CodeModeStep['members'][number], grouped: boolean, prefix?: string) => {
    const child = codeModeChildView(row, member.call, member.child)
    const status = child.autoModeReview?.scope === 'script' && child.autoModeReview.outcome === 'blocked' ? 'held' : member.status
    return <div className="code-mode-linked-call">
      {status === 'held' || status === 'not-run' || status === 'skipped' ?
        <CodeModeNotRunMember row={child} file={member.file} cwd={member.cwd} status={status} />
      : renderCall ? renderCall(child, {
        cwd: member.cwd, file: member.file, status: member.status, error: member.error,
        savedOutput: member.call.savedOutput,
        grouped, pathPrefix: prefix,
        openResult: member.status === 'unknown' || member.call.toolUseId === echoedCall || (!!loneBash && !!bashResult && !bashResult.isError && member.status !== 'failed'),
      }) : renderChild(child)}
    </div>
  }

  return <section className={`code-mode ${headerless ? 'code-mode-headerless' : TOOL_CARD_SHELL_CLASS[style]}`}
    data-card-style={style} data-script-icon={icon.key} aria-label={`Script: ${description}`}>
    {headerless ? status === 'approval' ? <div className="code-mode-source-action">
      <span className="code-mode-status">Waiting for approval</span>
    </div> : null : <header className="code-mode-header">
      <button type="button" className={`code-mode-disclosure ${TOOL_CARD_HEADER_CLASS[style]}`}
        aria-expanded={expanded} onClick={() => setPicked(!expanded)}>
        <span className="code-mode-mark" aria-hidden><CodeModeCommandIcon icon={icon} size={14} /></span>
        <span className="code-mode-word">SCRIPT</span>
        <span className="code-mode-description" title={description}>{description}</span>
        <span className="code-mode-card-meta">
          {status === 'approval' || !families.size ? null : <span className="code-mode-tally">{[...families].map(([family, count]) => {
            const { mark, word, color } = FAMILY_STYLE[family]
            return <span key={family} title={`${word}: ${count} ${count === 1 ? 'call' : 'calls'}`}>
              <i className={color} aria-hidden>{mark}</i><span aria-label={`${word} ${count}`}>{count}</span>
            </span>
          })}</span>}
          <AutoModeReviewMark review={scriptReview} script />
          {statusLabel ? <span className={`code-mode-status code-mode-status-${status}`}>{statusLabel}</span> : null}
          {status === 'running' ? <CodeModeDot status={status} /> : null}
        </span>
      </button>
    </header>}
    {partial && cell && !expanded ? <div className={TOOL_CARD_BAND_CLASS[style]}>
      <CodeModePartialChanges files={cell.changedFiles} cwd={cwd} id={id} />
    </div> : null}
    {expanded ? <RetainToolCardAncestorsContext.Provider value={retainScript}><div className={`code-mode-body ${headerless ? '' : TOOL_CARD_BODY_CLASS[style]}`}>
      <AutoModeReviewReason review={scriptReview} script />
      {showError ? <pre className="code-mode-error">{cell.line ? `Line ${cell.line}: ` : ''}{cell.error}</pre> : null}
      {emptyResult ? <div className="code-mode-file">{emptyResult}</div> : null}
      <ToolCardExpansionContext.Provider value={expansionStore}>
        <BoundedChildList keys={keys} estimatedChildHeight={22} renderChild={index => {
          const step = steps[index]!
          if (step.members.length === 1) return <div className="code-mode-step">
            {renderMember(step.members[0]!, false)}
          </div>
          return <CodeModeGroup expansionKey={`code-mode-group:${id}:${step.key}`} step={step}
            defaultOpen={codeModeGroupDefaultOpen(step, echoedCall)}
            sessionId={row.sessionId} childApprovals={childApprovals}
            onToggleFiles={onToggleFiles} renderMember={renderMember} />
        }} />
      </ToolCardExpansionContext.Provider>
      <BoundedChildList keys={childKeys} estimatedChildHeight={52} renderChild={index => {
        const child = extraChildren[index]!
        return child.kind === 'tool-use' && scriptReview?.scope === 'script' && scriptReview.outcome === 'blocked' && child.autoModeReview === scriptReview
          ? <CodeModeNotRunMember row={child} cwd={scopes?.get(child.id) ?? cwd} file={toolCardFilePath(child)} status="held" />
          : renderChild(child)
      }} />
      {partial && cell && unlistedChanges.length > 0 ? <CodeModePartialChanges files={cell.changedFiles} cwd={cwd} id={id} /> : null}
      {!partial && unlistedChanges.length > 0 ? <details className="code-mode-changes"><summary>{unlistedChanges.length === 1 ? '1 file changed' : `${unlistedChanges.length} files changed`}</summary>
        <BoundedChildList keys={changedKeys} estimatedChildHeight={22} renderChild={index => {
          const file = unlistedChanges[index]!
          return <div className="code-mode-file">{displayFilePath(file.path, cwd)}{file.additions !== undefined ? ` +${file.additions}` : ''}{file.deletions !== undefined ? ` −${file.deletions}` : ''}</div>
        }} />
      </details> : null}
    </div></RetainToolCardAncestorsContext.Provider> : null}
  </section>
})
