import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { MAX_SUGGESTION_SELECTIONS, MAX_TEXT_FIELD_CHARS } from '../../shared/limits.js'
import { AgentFace } from './AgentChrome.js'
import type { AgentFaceIdentity } from './agentFace.js'
import { CodeCopyButton } from './CodeCopyButton.js'
import { ActionCloseIcon, ActionRunIcon, Glyph } from './SessionActionIcons.js'
import { isModalOverlayOpen } from './overlayFocus.js'
import { describeCommandSuggestion, formatPermissionInput, permissionKeyIntent, selectPermissionSuggestions } from './permissionPromptModel.js'
import type { PermissionRequest } from './permissionState.js'
import { ScriptPermissionWell } from './ScriptPermissionWell.js'
import { shellPromptLines } from './shellTokens.js'

type Suggestion = NonNullable<PermissionRequest['request']['permission_suggestions']>[number]

export function CommandPermissionContent({
  request, titleId, worker, scriptCode, pendingCount = 0, submitted, keysLive,
  selectedSuggestions, onSelectionChange, onAllow, onDeny, escapeFromRefusal, onSnooze,
}: {
  request: PermissionRequest['request']
  titleId: string
  worker?: { name: string | null; role: string; face: AgentFaceIdentity }
  scriptCode?: string
  pendingCount?: number
  submitted: boolean
  keysLive: boolean
  selectedSuggestions: number[]
  onSelectionChange: (index: number, checked: boolean) => void
  onAllow: () => void
  onDeny: (message?: string) => void
  escapeFromRefusal: boolean
  onSnooze?: () => void
}) {
  const input = typeof request.input === 'object' && request.input !== null
    ? request.input as Record<string, unknown> : null
  const scriptReview = request.approval_scope === 'script_review'
  const rationale = request.decision_reason?.trim() ?? ''
  const reason = rationale === `Claude requested permissions to use ${request.tool_name}, but you haven't granted it yet.` ? '' : rationale
  const description = (!scriptReview || !reason) && typeof input?.description === 'string' ? input.description.trim() : ''
  const command = typeof input?.command === 'string' ? input.command : undefined
  const source = useMemo(() => command ?? formatPermissionInput(request.input), [command, request.input])
  const sandboxOverride = input?.dangerouslyDisableSandbox === true || input?.dangerouslyDisableSandbox === 'true'
  const background = input?.run_in_background === true || input?.run_in_background === 'true'
  const lifetime = input?.work_lifetime === 'service' ? 'Service' : background && input?.work_lifetime === 'finite' ? 'Finite task' : null
  // The engine resolves its own session default. Show an explicitly requested timeout.
  const timeout = typeof input?.timeout === 'string' && /^-?\d+(\.\d+)?$/.test(input.timeout) ? Number(input.timeout) : input?.timeout
  const timeoutLabel = !background && typeof timeout === 'number' && timeout !== 0 && Number.isFinite(timeout)
    ? `Timeout ${timeout / 1000}s` : null
  const hasChips = Boolean(sandboxOverride || request.blocked_path || timeoutLabel || background || lifetime)
  const hasHeader = Boolean(reason || description || hasChips || worker || pendingCount > 1)
  const [draft, setDraft] = useState('')
  const showRefusal = request.script_source !== undefined && !worker
  const comment = showRefusal ? draft.trim() : ''
  const atSelectionLimit = selectedSuggestions.length >= MAX_SUGGESTION_SELECTIONS
  const suggestions = selectPermissionSuggestions(request)
  const scopedRunAction = scriptReview ? 'Run script' : request.approval_scope === 'one_action' ? 'Run once' : undefined
  const runAction = scopedRunAction ?? 'Run'
  const later = onSnooze ? <button type="button" className="command-permission-button command-permission-later" aria-label="Later" data-tooltip="Later" disabled={submitted} onClick={onSnooze}>
    <Glyph><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Glyph>
  </button> : null

  return <>
    {!reason && !description ? <span id={titleId} className="sr-only">Command permission</span> : null}
    {hasHeader ? <header className="command-permission-header">
      {reason ? <span className="command-permission-shield"><Glyph size={16}>
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </Glyph></span> : null}
      {reason || description || hasChips ? <div className="command-permission-heading">
        {reason || description ? <h2 id={titleId} className="command-permission-title">{reason || description}</h2> : null}
        {reason && description ? <p className="command-permission-description">{description}</p> : null}
        {hasChips ? <div className="command-permission-chips">
          {sandboxOverride ? <span className="command-permission-chip command-permission-chip-risk">Outside sandbox</span> : null}
          {request.blocked_path ? <span className="command-permission-chip">Blocked path <code>{request.blocked_path}</code></span> : null}
          {timeoutLabel ? <span className="command-permission-chip">{timeoutLabel}</span> : null}
          {background ? <span className="command-permission-chip">Background</span> : null}
          {lifetime ? <span className="command-permission-chip">{lifetime}</span> : null}
        </div> : null}
      </div> : null}
      {worker || pendingCount > 1 || later ? <div className="command-permission-header-actions">
        {worker ? <span className="command-permission-worker" title={`Relayed from ${worker.name ?? `a ${worker.role}`}`}>
          <AgentFace axes={worker.face.axes} fill={worker.face.fill} size={13} />
          <span>{worker.name ?? worker.role}</span>
        </span> : null}
        {pendingCount > 1 ? <span className="command-permission-count" title={`${pendingCount} pending requests`} aria-label={`${pendingCount} pending requests`}>{pendingCount}</span> : null}
        {later}
      </div> : null}
    </header> : null}
    <PermissionShellBlock command={source} bash={request.tool_name === 'Bash' && command !== undefined} disabled={submitted}
      scriptCode={scriptCode} scriptLine={request.script_source?.line} />
    <div className="command-permission-footer">
      {suggestions.length > 0 || showRefusal ? <div className="command-permission-footer-fields">
        {suggestions.length > 0 ? <div className="command-permission-suggestions">
          {suggestions.map((suggestion, index) => <CommandSuggestion
            key={index}
            suggestion={suggestion}
            checked={selectedSuggestions.includes(index)}
            disabled={submitted || (atSelectionLimit && !selectedSuggestions.includes(index))}
            onChange={checked => onSelectionChange(index, checked)}
          />)}
          {atSelectionLimit && suggestions.length > MAX_SUGGESTION_SELECTIONS ? (
            <p className="command-permission-selection-limit" role="status">Up to {MAX_SUGGESTION_SELECTIONS} suggestions per approval. Deselect one to choose another.</p>
          ) : null}
        </div> : null}
        {showRefusal ? <input
          className="command-permission-refusal"
          aria-label="Deny with a reason"
          placeholder="Deny with a reason..."
          type="text"
          maxLength={MAX_TEXT_FIELD_CHARS}
          disabled={submitted}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (submitted || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || isModalOverlayOpen()) return
            const intent = permissionKeyIntent(event)?.kind
            if (intent === 'confirm' && comment) {
              event.preventDefault()
              onDeny(comment)
            } else if (event.key === 'Escape' && intent === 'deny' && escapeFromRefusal) {
              event.preventDefault()
              onDeny()
            }
          }}
        /> : null}
      </div> : null}
      <div className="command-permission-actions">
        {!hasHeader ? later : null}
        <button type="button" className="command-permission-button command-permission-deny" data-refusal={comment ? '' : undefined}
          aria-label={comment ? 'Send refusal' : 'Deny'} data-tooltip={comment ? 'Send refusal (↵)' : keysLive ? 'Deny (esc)' : 'Deny'}
          aria-keyshortcuts={keysLive && !comment ? 'Escape' : undefined}
          disabled={submitted} onClick={() => { if (comment) onDeny(comment); else onDeny() }}>
          {comment ? <Glyph><path d="M12 19V5m-6 6 6-6 6 6" /></Glyph> : <ActionCloseIcon />}
        </button>
        <button type="button" className="command-permission-button command-permission-run" data-scoped={scopedRunAction ? '' : undefined}
          aria-label={runAction} data-tooltip={keysLive ? `${runAction} (↵)` : runAction}
          aria-keyshortcuts={keysLive ? 'Enter' : undefined} disabled={submitted} onClick={onAllow}>
          <ActionRunIcon />
          {scopedRunAction ? <span>{scopedRunAction}</span> : null}
        </button>
      </div>
    </div>
  </>
}

const PermissionShellBlock = memo(function PermissionShellBlock({ command, bash, disabled, scriptCode, scriptLine }: {
  command: string; bash: boolean; disabled: boolean; scriptCode?: string; scriptLine?: number
}) {
  const lines = useMemo(() => bash ? shellPromptLines(command) : null, [command, bash])
  const [expanded, setExpanded] = useState(false)
  const [moreLines, setMoreLines] = useState(0)
  const sourceRef = useRef<HTMLElement>(null)
  const preRef = useRef<HTMLPreElement>(null)
  const sourceId = useId()
  const hasScript = scriptCode !== undefined
  useEffect(() => {
    if (hasScript) return
    const source = sourceRef.current
    const pre = preRef.current
    if (!source || !pre) return
    let active = true
    const measure = () => {
      if (!active) return
      const lineHeight = parseFloat(getComputedStyle(pre).lineHeight)
      if (!(lineHeight > 0)) return
      // The source is never clamped. Its height includes wrapped lines even
      // while the pre is folded or capped at the expanded scrolling height.
      const renderedLines = Math.ceil(source.getBoundingClientRect().height / lineHeight - 0.01)
      setMoreLines(previous => {
        const next = Math.max(0, renderedLines - 12)
        return previous === next ? previous : next
      })
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(source)
    void document.fonts?.ready.then(measure)
    return () => { active = false; observer?.disconnect() }
  }, [command, bash, hasScript])
  const commandCode = <code ref={sourceRef} id={sourceId} className="hljs command-permission-source">{lines ? lines.map((line, index) => <span key={index} className="inline-command-line">{line.prompt ? <span className="inline-command-prompt" aria-hidden>$</span> : null}{line.tokens.map((token, index) => <span key={index} className={`shell-token-${token.kind}`}>{token.text}</span>)}</span>) : command.split(/(\s+)/).map((text, index) => <span key={index} className={text.startsWith('-') ? 'command-permission-flag' : undefined}>{text}</span>)}</code>
  const commandClass = 'inline-command-code whitespace-pre-wrap break-words font-mono text-[12.5px] leading-[1.65]'
  if (scriptCode !== undefined) return <ScriptPermissionWell source={scriptCode} line={scriptLine} disabled={disabled} heldCommand={command}>
    <pre className={`${commandClass} command-permission-held`}>{commandCode}</pre>
  </ScriptPermissionWell>
  return <fieldset className="command-permission-shell" disabled={disabled} data-window-recess>
    <pre ref={preRef} className={`${commandClass} ${expanded ? 'command-permission-expanded' : 'command-permission-folded'}`}>{commandCode}</pre>
    <CodeCopyButton code={command} />
    {moreLines > 0 ? <button type="button" className="command-permission-fold" aria-controls={sourceId} aria-expanded={expanded} onClick={() => {
      if (expanded && preRef.current) preRef.current.scrollTop = 0
      setExpanded(current => !current)
    }}>
      {expanded ? 'Show less' : `Show ${moreLines} more ${moreLines === 1 ? 'line' : 'lines'}`}
    </button> : null}
  </fieldset>
})

function CommandSuggestion({ suggestion, checked, disabled, onChange }: {
  suggestion: Suggestion
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) {
  const { pre, code, destination } = useMemo(() => describeCommandSuggestion(suggestion), [suggestion])
  const sentence = [pre, code, destination].filter(Boolean).join(' ')
  return <label className="command-permission-suggestion">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} aria-label={sentence} />
    <span className="command-permission-suggestion-body">
      {pre}{' '}
      {code ? <><code>{code}</code>{' '}</> : null}
      <span className="command-permission-destination">{destination}</span>
    </span>
  </label>
}
