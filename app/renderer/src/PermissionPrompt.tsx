import {
  useEffect, useId, useMemo, useRef, useState,
  type AnimationEventHandler, type ReactNode, type RefCallback,
} from 'react'
import { MAX_SUGGESTION_SELECTIONS, MAX_TEXT_FIELD_CHARS } from '../../shared/limits.js'
import type { LiveWorkerItem } from '../../shared/protocol.js'
import { agentTypeMeta, resolveAgentIdentity } from './agentIdentity.js'
import { AgentFace } from './AgentChrome.js'
import { useAgentFaceRegistry } from './agentFace.js'
import { Glyph } from './SessionActionIcons.js'
import { CommandPermissionContent } from './CommandPermissionContent.js'
import { EditPermissionContent } from './EditPermissionContent.js'
import { ScriptPermissionWell } from './ScriptPermissionWell.js'
import './PermissionPrompt.css'
import type { PermissionRequest } from './permissionState.js'
import './codeMode.css'
import { isModalOverlayOpen, useModalOverlayOpen } from './overlayFocus.js'
import {
  buildPermissionOptions,
  formatPermissionInput,
  isEditableElement,
  isOneActionPermissionRequest,
  permissionKeyIntent,
  permissionKeysAreLive,
  permissionKickerForTool,
  permissionTitleIsInlineCommand,
  selectPermissionPreview,
  selectPermissionSuggestions,
  summariseCommandForTitle,
  type PermissionOption,
  type PermissionPreview,
  type PermissionPreviewLine,
} from './permissionPromptModel.js'

/**
 * Legacy preview colors from the prototype's `PQDiff` (`Permissions.jsx:139-143`).
 */
const PREVIEW_LINE_CLASS: Record<PermissionPreviewLine['kind'], string> = {
  add: 'bg-[#22c55e]/10 text-[light-dark(#15803d,#86efac)]',
  del: 'bg-[#ef4444]/10 text-[light-dark(#dc2626,#fca5a5)]',
  ctx: 'text-text-faint',
}

const PREVIEW_LINE_SIGN: Record<PermissionPreviewLine['kind'], string> = {
  add: '+ ',
  del: '− ',
  ctx: '  ',
}

/**
 * Compact command and edit requests use direct actions and opt-in checkboxes.
 * The legacy layout uses numbered response rows.
 *
 * The queue gives `keyboardTarget` to exactly one card. Focus ownership and the
 * sole document listener stay here for both layouts, so a decision cannot also
 * resolve a request in another pane or a dedicated question/plan flow.
 */
export function PermissionPrompt({
  request,
  scriptCode,
  workers = [],
  submitted,
  animateArrival = false,
  arrivalRef,
  onArrivalAnimationEnd,
  denyOnly,
  keyboardTarget,
  pendingCount,
  onAllow,
  onDeny,
  onSnooze,
}: {
  request: PermissionRequest
  scriptCode?: string
  /** Engine-sourced worker snapshot used only to label a relayed request. */
  workers?: readonly LiveWorkerItem[]
  /** True while an answer for this card is in flight. */
  submitted?: boolean
  /** Request arrived after this pane's first committed render. */
  animateArrival?: boolean
  arrivalRef?: RefCallback<HTMLElement>
  onArrivalAnimationEnd?: AnimationEventHandler<HTMLElement>
  /** Hide every allow path: this request can only be answered by denying it. */
  denyOnly?: boolean
  /**
   * This is the card `selectVisiblePermission` picked AND no dedicated flow owns
   * the keyboard, so the shortcuts act on THIS request. Only such a card takes
   * focus, hosts the keys, advertises them, shows a cursor, and registers the
   * listener below.
   */
  keyboardTarget?: boolean
  /** Requests still awaiting an answer in this queue, for the header count.
   * Absent on every card but the head one, which is the only one that carries
   * it (`Permissions.jsx:452-456`). */
  pendingCount?: number
  onAllow: (applySuggestions: number[]) => void
  onDeny: (message?: string) => void
  /** Hide this card but keep the request live engine-side (footer, and Esc's
   * old job). Absent on a card whose queue does not offer it. */
  onSnooze?: () => void
}) {
  const toolName = request.request.tool_name
  const scriptSource = request.request.script_source
  const scriptReview = request.request.approval_scope === 'script_review'
  const oneAction = isOneActionPermissionRequest(request.request)
  const scopedScriptCode = scriptSource && (scriptReview || oneAction) ? scriptCode : undefined
  const commandCard = !denyOnly && (toolName === 'Bash' || toolName === 'PowerShell')
  const editCard = !oneAction && toolName === 'Edit'
  const compactCard = commandCard || editCard
  const [checkedSuggestions, setSelectedSuggestions] = useState<number[]>([])
  const selectedSuggestions = selectPermissionSuggestions(request.request).length ? checkedSuggestions : []

  function changeSuggestion(index: number, checked: boolean) {
    setSelectedSuggestions(previous => {
      if (!checked) return previous.filter(selected => selected !== index)
      if (previous.length >= MAX_SUGGESTION_SELECTIONS || previous.includes(index)) return previous
      return [...previous, index].sort((a, b) => a - b)
    })
  }
  // Both fields are optional on the wire AND may arrive empty
  // (`sdk-types.snapshot.d.ts` `title?: string`, `agent_id?: string`). An
  // outbound engine frame has no inbound allowlist, so display degrades:
  // `''` means absent. Untreated, `title: ''` beat the derived headline with
  // `??` (nullish, not falsy) and rendered a blank <h2>, and `agent_id: ''`
  // made the kicker say relayed while the badge, the verb and the relay line
  // all said otherwise.
  const engineTitle = request.request.title || undefined
  const workerId = request.request.agent_id || undefined
  const relayed = workerId !== undefined
  const relayingWorker = relayed
    ? workers.find(worker => worker.agentId === workerId)
    : undefined
  // The bare name, never `@name`: the at-sign is engine mention syntax and does
  // not reach the screen (operator ruling, 2026-08-21). `resolveAgentIdentity`
  // is what strips whatever prefix the wire carried.
  const workerName = relayingWorker
    ? resolveAgentIdentity({ handle: relayingWorker.handle ?? undefined }).name
    : null
  // The relaying worker's own stamp, from the session registry the shell mounts,
  // so the card, the roster and that worker's transcript agree on one face.
  // Keyed on the engine's `agent_id` even when the worker snapshot has not
  // reached this pane: the id is what the transcript keys on too.
  const workerFace = useAgentFaceRegistry().faceFor(workerId ?? null, workerName)
  const workerRole =
    agentTypeMeta(relayingWorker?.role)?.label.toLowerCase() ??
    'coding worker'
  const preview = useMemo(
    () => compactCard || oneAction ? null : selectPermissionPreview(toolName, request.request.input),
    [compactCard, oneAction, toolName, request.request.input],
  )
  const options = useMemo(
    () => compactCard ? [] : buildPermissionOptions(request.request, denyOnly === true),
    [compactCard, request.request, denyOnly],
  )

  // Deny-only command requests retain the legacy headline and preview, like
  // every other deny-only card. Ordinary commands use the dedicated layout.
  const summary =
    engineTitle === undefined &&
    permissionTitleIsInlineCommand(toolName) &&
    preview?.kind === 'field'
      ? summariseCommandForTitle(preview.value)
      : null
  // A summariser that found no non-blank line has no headline to offer, so the
  // card falls back to naming the tool rather than printing an empty chip.
  const inlineCommand = summary && summary.text.length > 0 ? summary : null

  // Opened by default exactly when nothing could be promoted, so a card never
  // hides the only description of what it is about to allow.
  const [inputShown, setInputShown] = useState(preview === null)
  const titleId = `permission-title-${request.requestId}`

  // The highlighted row. Card-local, and it can be: the keys that move it are
  // this card's own listener below, so there is exactly one copy and a hover
  // cannot disagree with an Enter. It lived in App while the listener did, which
  // made every hover re-render the entire shell (tabs, sidebar, transcript,
  // composer) to move a border one row.
  const [cursor, setCursor] = useState(0)

  const sectionRef = useRef<HTMLElement>(null)
  const restoreTargetRef = useRef<HTMLElement | null>(null)
  const focusOwnedRef = useRef(false)
  const modalOpen = useModalOverlayOpen()
  // Optimistic: the effect below is about to focus this card. It corrects itself
  // from the real `activeElement`, and every later focus move re-derives it.
  const [keysLive, setKeysLive] = useState(keyboardTarget === true)

  // Nothing moved focus when a card appeared, so the composer field kept it
  // and every advertised key was swallowed by the focused-control guard. Take
  // the keyboard the way the app's other keyboard-owning card already does
  // (`PlanPanel.tsx:99-110`): focus after the commit that produced the card, and
  // hand focus back on the way out.
  useEffect(() => {
    if (!keyboardTarget || modalOpen) {
      setKeysLive(false)
      return
    }
    const node = sectionRef.current
    if (!node) return
    const previous = document.activeElement
    if (
      isModalOverlayOpen() ||
      (previous instanceof Element && previous.closest('[aria-modal="true"]'))
    ) {
      setKeysLive(false)
      return
    }
    if (previous instanceof HTMLElement && previous !== node && !node.contains(previous)) {
      restoreTargetRef.current = previous
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    if (isEditableElement(previous)) {
      // The user is typing somewhere else (e.g. the mid-turn composer,
      // editable since 4394086). Leave focus alone and report the keys dead
      // through the same predicate the document listener uses, so the hint
      // never advertises keys that will not fire.
      setKeysLive(permissionKeysAreLive(previous))
    } else {
      timer = setTimeout(() => {
        // A modal can open between this effect and its delayed focus callback.
        if (isModalOverlayOpen()) return
        node.focus()
        setKeysLive(document.activeElement === node)
      }, 0)
    }
    return () => {
      clearTimeout(timer)
      const restoreTarget = restoreTargetRef.current
      if (!focusOwnedRef.current || !restoreTarget?.isConnected || isModalOverlayOpen()) return
      const active = document.activeElement
      // React detaches the focused node before passive cleanup, leaving body.
      // Child controls belong to this card too; another destination keeps focus.
      if (active === node || node.contains(active) || active === document.body) {
        restoreTarget.focus()
      }
    }
  }, [keyboardTarget, modalOpen])

  // A deny-only request is skipped by the shortcuts upstream
  // (`selectVisiblePermission`), so such a card never advertises them even if it
  // were somehow handed the keyboard.
  function pickAt(index: number) {
    const option = options[index]
    if (!option || submitted) return
    if (option.effect === 'deny') {
      onDeny()
      return
    }
    onAllow(option.suggestionIndex === undefined ? [] : [option.suggestionIndex])
  }

  /**
   * The select list's keyboard, owned by the ONE card the shortcuts act on.
   *
   * It lives here rather than in App for the same reason the cursor does: the
   * two must not be able to disagree. Every guard App applied survives the move,
   * and two of them get stronger by becoming structural:
   *  - a dedicated flow (AskQuestionFlow / PlanPanel) holding the keyboard makes
   *    `keyboardTargetRequestId` null, so this listener is never registered
   *    alongside theirs and one Enter cannot resolve two requests;
   *  - a background pane's card is never the target either, so a split
   *    workspace still answers only the active session;
   *  - the card is mounted only under the chat view, so navigating away now
   *    UNMOUNTS the listener instead of leaving it attached over an invisible
   *    request, which App had to exclude with an explicit `activeView` test.
   *
   * Still `document`, not `window`, keeping the propagation order the siblings'
   * listeners were reasoned against (target → document → window).
   */
  useEffect(() => {
    if (!keyboardTarget || modalOpen) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || isModalOverlayOpen()) return
      // Never hijack a key the focused element already acts on: every button on
      // this card, and the composer. The one exemption is the card itself, which
      // HOSTS the keys rather than owning them (`permissionKeysAreLive`).
      if (!permissionKeysAreLive(event.target)) return
      // The cursor and shortcut hint are both painted from this state. A click on
      // non-focusable page chrome can leave document focus permissive while the
      // card still shows neither; never let that hidden cursor confirm a row.
      if (!keysLive) return
      // In flight: the answer is already sent and the rows are disabled, so the
      // keyboard must not fire a second one before the resolve lands.
      if (submitted) return
      const intent = permissionKeyIntent(event)
      if (!intent) return
      if (compactCard) {
        // Compact cards have no row cursor. Leave navigation and digits to
        // other listeners; only the advertised decision keys belong here.
        if (intent.kind !== 'confirm' && intent.kind !== 'deny') return
        if (event.repeat || (denyOnly && intent.kind === 'confirm')) return
        event.preventDefault()
        if (intent.kind === 'deny') onDeny()
        else onAllow(selectedSuggestions)
        return
      }
      const count = options.length
      if (count === 0) return
      // Auto-repeat may walk the list, but must never answer: holding Enter or
      // Escape would fire a decision per repeat tick.
      if (event.repeat && intent.kind !== 'move') return
      // A digit past the end of the list is not this card's key, so it must not
      // be swallowed from whatever else might want it.
      if (intent.kind === 'pick' && intent.index >= count) return

      event.preventDefault()
      switch (intent.kind) {
        case 'move':
          setCursor(c => (c + intent.delta + count) % count)
          return
        case 'pick':
          setCursor(intent.index)
          pickAt(intent.index)
          return
        case 'confirm':
          // Clamped: a list that shrank under a held cursor must still resolve a
          // row that exists.
          pickAt(Math.min(cursor, count - 1))
          return
        case 'deny':
          // Escape and n/⌫ refuse without touching the cursor: the deny row is
          // the one row two keys reach directly.
          onDeny()
          return
        default: {
          const exhaustive: never = intent
          void exhaustive
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  const hintVisible = keyboardTarget === true && keysLive && !modalOpen && !denyOnly
  // Gated on `keysLive` for the SAME reason the hint is: while focus sits in the
  // composer the shortcuts do not fire, and a highlighted row wearing an `↵`
  // chip states that Enter confirms it. That is the dead affordance P4-43
  // removed from the hint strip, one element over.
  const activeIndex =
    keyboardTarget === true && keysLive && !modalOpen
      ? Math.min(cursor, options.length - 1)
      : undefined

  return (
    <section
      aria-labelledby={titleId}
      data-window-card={commandCard ? '' : undefined}
      className={`${editCard ? 'edit-permission-card' : commandCard ? 'command-permission-card' : 'border-l-2 border-accent px-4 py-3 bg-text-primary/[0.04]'} transition-opacity duration-[var(--motion-fast)] focus:outline-none ${submitted ? 'opacity-55' : ''} ${animateArrival ? 'animate-toast-in' : ''}`}
      onAnimationEnd={onArrivalAnimationEnd}
      // Literal because JSX needs a literal attribute name; the reader is
      // `PERMISSION_KEY_HOST_ATTR` in `permissionPromptModel.ts`.
      data-permission-key-host={keyboardTarget ? '' : undefined}
      onBlur={event => {
        focusOwnedRef.current = sectionRef.current?.contains(event.relatedTarget as Node | null) === true
        setKeysLive(permissionKeysAreLive(event.relatedTarget))
      }}
      onFocus={event => {
        focusOwnedRef.current = true
        setKeysLive(permissionKeysAreLive(event.target))
      }}
      ref={element => {
        sectionRef.current = element
        arrivalRef?.(element)
      }}
      role="alertdialog"
      tabIndex={keyboardTarget ? -1 : undefined}
    >
      {editCard ? (
        <EditPermissionContent
          request={request.request}
          titleId={titleId}
          worker={relayed ? { name: workerName, role: workerRole, face: workerFace } : undefined}
          scriptCode={scopedScriptCode}
          pendingCount={pendingCount}
          submitted={submitted === true}
          denyOnly={denyOnly === true}
          selectedSuggestions={selectedSuggestions}
          onSelectionChange={changeSuggestion}
          onAllow={() => { if (!submitted && !denyOnly) onAllow(selectedSuggestions) }}
          onDeny={() => { if (!submitted) onDeny() }}
          onSnooze={onSnooze}
        />
      ) : commandCard ? (
        <CommandPermissionContent
          request={request.request}
          titleId={titleId}
          worker={relayed ? { name: workerName, role: workerRole, face: workerFace } : undefined}
          scriptCode={scopedScriptCode}
          pendingCount={pendingCount}
          submitted={submitted === true}
          keysLive={hintVisible && !submitted}
          escapeFromRefusal={keyboardTarget === true && !modalOpen}
          selectedSuggestions={selectedSuggestions}
          onSelectionChange={changeSuggestion}
          onAllow={() => { if (!submitted) onAllow(selectedSuggestions) }}
          onDeny={message => { if (!submitted) onDeny(message) }}
          onSnooze={onSnooze}
        />
      ) : <>
      {/* Kicker row — glyph + uppercase family word, worker badge, pending count */}
      <div className="flex items-center gap-2">
        <span className="flex text-accent">
          <KickerIcon relayed={relayed} toolName={toolName} />
        </span>
        <span className="text-[9.5px] font-bold uppercase tracking-[0.1em] text-accent">
          {permissionKickerForTool(toolName, relayed)}
        </span>
        {relayed ? (
          <span className="rounded bg-violet-400/10 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-[0.05em] text-violet-300">
            worker
          </span>
        ) : null}
        {scriptSource && !scopedScriptCode ? <span className="code-mode-permission-badge">from script{!scriptReview && !oneAction && scriptSource.line ? ` · line ${scriptSource.line}` : ''}</span> : null}
        {pendingCount !== undefined && pendingCount > 1 ? (
          <span className="ml-auto font-mono text-[10px] tabular-nums text-text-faint">
            <b className="text-text-muted">{pendingCount}</b> pending
          </span>
        ) : null}
      </div>

      {/* Headline — the command itself where the family allows it */}
      {inlineCommand ? (
        <h2
          className="mt-2 flex flex-wrap items-baseline gap-1.5 text-sm font-semibold text-text-primary"
          id={titleId}
        >
          {/* The prototype's own verb for a relayed request
           * (`Permissions.jsx:467`): what is being approved is another agent's
           * command, and this card is where you decide it. */}
          <span className="shrink-0">{relayed ? 'Run' : 'Allow'}</span>
          <span className="min-w-0">
            <code className="break-all rounded bg-accent/10 px-1.5 py-0.5 font-mono text-xs text-accent">
              {inlineCommand.text}
            </code>
            ?
          </span>
        </h2>
      ) : (
        <h2
          className="mt-2 text-sm font-semibold leading-snug text-text-primary"
          id={titleId}
        >
          {engineTitle ??
            `${relayed ? 'Run' : 'Allow'} ${request.request.display_name ?? toolName}?`}
        </h2>
      )}

      {relayed ? (
        <p className="mt-1 text-[11px] text-text-subtle">
          Relayed from{' '}
          {workerName ? (
            <>
              {/* A span, because the stamp rides inside a sentence: an svg is
                  inline and would sit on the baseline a couple of pixels low
                  against 11px text. */}
              <span className="inline-block align-text-bottom">
                <AgentFace
                  axes={workerFace.axes}
                  fill={workerFace.fill}
                  size={13}
                />
              </span>{' '}
              <span className="font-mono text-violet-300">{workerName}</span>,{' '}
            </>
          ) : null}
          a {workerRole}. You decide.
        </p>
      ) : null}
      {request.request.decision_reason ? (
        <p className="mt-1 text-xs text-text-subtle">
          {oneAction ? '' : 'Why: '}{request.request.decision_reason}
        </p>
      ) : null}
      {request.request.blocked_path ? (
        <p className="mt-1 font-mono text-xs text-text-subtle">
          Path: {request.request.blocked_path}
        </p>
      ) : null}
      {denyOnly ? (
        <p className="mt-1 text-xs text-text-subtle">
          This question could not be read, so it can only be denied. Say what you
          wanted in the composer.
        </p>
      ) : null}

      {/* The thing being approved. Skipped when the headline already IS the
       * command, and kept when the headline had to shorten it. */}
      {scopedScriptCode ? <div className="command-permission-generic-well">
        <ScriptPermissionWell source={scopedScriptCode} line={scriptSource?.line} disabled={submitted === true}>
          <pre className="command-permission-held whitespace-pre-wrap break-words font-mono text-xs text-text-muted">{formatPermissionInput(request.request.input)}</pre>
        </ScriptPermissionWell>
      </div> : preview && (!inlineCommand || inlineCommand.truncated) ? (
        <PermissionPreviewBlock preview={preview} />
      ) : null}

      {!scopedScriptCode && inputShown ? (
        <pre className="mt-3 max-h-36 overflow-auto whitespace-pre-wrap rounded-[9px] border border-white/[0.07] bg-black/30 p-3 font-mono text-xs text-text-muted">
          {formatPermissionInput(request.request.input)}
        </pre>
      ) : null}

      {/* The select list — "don't ask again" is a row here, not a side button */}
      {/* `role` is load-bearing, not decoration: an `aria-label` on a bare div
       * is not exposed at all, so the group had no accessible name. */}
      <div
        aria-label="Response options"
        className="mt-3 flex flex-col gap-0.5"
        role="group"
      >
        {options.map((option, index) => (
          <OptionRow
            active={index === activeIndex}
            disabled={submitted === true}
            key={option.id}
            number={index + 1}
            // Gated on the same condition as the highlight. Ungated, a pointer
            // crossing the rows on its way to the footer moved a cursor NOTHING
            // was painting, and the row it landed on became the one Enter
            // confirmed the moment the keys woke up — an always-allow the user
            // never saw selected. The invariant: the highlighted row is always
            // the last row the user was shown as highlighted.
            onHover={() => {
              if (keyboardTarget === true && keysLive) setCursor(index)
            }}
            onPick={() => pickAt(index)}
            option={option}
          />
        ))}
      </div>

      {/* Footer rail — key hints, and the lanes that are not answers.
       * The hint renders only while the keys actually work: the shortcuts act on
       * one card at a time and stand down whenever focus sits in a control that
       * owns them itself (an option row, the footer's own buttons, the
       * composer). Advertising them in those states is the dead affordance this
       * strip used to be. */}
      <div className="mt-2.5 flex items-center gap-3 border-t border-shell-seam pt-2 font-mono text-[10px] text-text-faint">
        <span>{hintVisible ? '↑↓ · 1–9 · ↵ · esc' : null}</span>
        {!scopedScriptCode ? <button
          aria-expanded={inputShown}
          className="ml-auto bg-transparent font-mono text-[10px] text-text-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          onClick={() => setInputShown(shown => !shown)}
          type="button"
        >
          {inputShown ? 'Hide input' : 'Show input'}
        </button> : null}
        {onSnooze ? (
          <button
            className="bg-transparent font-mono text-[10px] text-text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            onClick={onSnooze}
            type="button"
          >
            Keep pending →
          </button>
        ) : null}
      </div>
      </>}
      {!commandCard && scriptSource && !relayed ? (
        <ScriptRefusalComment
          disabled={submitted === true}
          onDeny={onDeny}
          onEscape={keyboardTarget && !modalOpen ? onDeny : undefined}
        />
      ) : null}
    </section>
  )
}

function ScriptRefusalComment({
  disabled,
  onDeny,
  onEscape,
}: {
  disabled: boolean
  onDeny: (comment: string) => void
  onEscape?: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const open = draft !== null
  const id = useId()
  const comment = draft?.trim()

  return (
    <div
      className="mt-2.5 border-t border-shell-seam pt-2"
      onKeyDown={event => {
        // The input owns editing keys, but Escape still refuses without feedback.
        if (!onEscape || disabled || event.defaultPrevented || event.repeat ||
            event.nativeEvent.isComposing || isModalOverlayOpen() ||
            event.key !== 'Escape' || permissionKeyIntent(event)?.kind !== 'deny') return
        event.preventDefault()
        onEscape()
      }}
    >
      <button
        aria-controls={id}
        aria-expanded={open}
        className="text-xs text-text-muted hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
        disabled={disabled}
        onClick={() => setDraft(open ? null : '')}
        type="button"
      >
        {open ? 'Cancel comment' : 'Deny with comment'}
      </button>
      <div hidden={!open} id={id}>
        {open ? (
          <>
            <label className="mt-2 block text-xs text-text-muted" htmlFor={`${id}-text`}>Comment for the agent</label>
            <textarea
              autoFocus
              className="mt-1 block w-full resize-y rounded-md border border-shell-seam bg-app-bg px-2.5 py-2 text-xs text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
              disabled={disabled}
              id={`${id}-text`}
              maxLength={MAX_TEXT_FIELD_CHARS}
              onChange={event => setDraft(event.target.value)}
              rows={2}
              value={draft}
            />
            <button
              className="mt-2 rounded-md border border-shell-seam px-3 py-1.5 text-xs text-text-primary hover:bg-shell-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
              disabled={disabled || !comment}
              onClick={() => { if (!disabled && comment) onDeny(comment) }}
              type="button"
            >
              Send refusal
            </button>
          </>
        ) : null}
      </div>
    </div>
  )
}

/**
 * One selectable row (`Permissions.jsx:150-167`): a numbered marker that IS the
 * shortcut, the option text with its engine-authored scope chip, and the key
 * chip on the right — `esc` on the refuse row, `↵` on whichever row the cursor
 * is holding.
 */
function OptionRow({
  active,
  disabled,
  number,
  onHover,
  onPick,
  option,
}: {
  active: boolean
  disabled: boolean
  number: number
  onHover: () => void
  onPick: () => void
  option: PermissionOption
}) {
  const refuse = option.effect === 'deny'
  return (
    <button
      // The cursor is otherwise conveyed only by colour, so a screen reader got
      // no signal about which row Enter would confirm.
      aria-current={active ? true : undefined}
      className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
        active
          ? 'border border-accent/45 bg-accent/10'
          : 'border border-transparent'
      }`}
      disabled={disabled}
      onClick={onPick}
      onMouseEnter={onHover}
      type="button"
    >
      <span
        className={`flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded font-mono text-[9px] font-semibold ${
          active
            ? 'bg-accent text-on-fill'
            : 'bg-text-primary/[0.06] text-text-subtle'
        }`}
      >
        {number}
      </span>
      <span
        className={`min-w-0 flex-1 text-xs leading-snug ${
          refuse ? 'text-text-muted' : 'text-text-primary'
        }`}
      >
        {option.pre}
        {option.code ? (
          <code className="rounded bg-accent/10 px-1.5 py-0.5 font-mono text-[11px] text-accent">
            {option.code}
          </code>
        ) : null}
        {option.post}
      </span>
      {option.esc ? (
        <span className="shrink-0 rounded border border-text-ghost px-1 font-mono text-[9.5px] leading-[14px] text-text-faint">
          esc
        </span>
      ) : active ? (
        <span className="shrink-0 rounded border border-accent/50 bg-accent/[0.08] px-1 font-mono text-[9.5px] leading-[14px] text-accent">
          ↵
        </span>
      ) : null}
    </button>
  )
}

/**
 * The kicker glyph for a tool family, on the house icon idiom
 * (`SessionActionIcons.tsx`): a stroke glyph inheriting `currentColor`, so
 * the accent on the kicker row carries it. The prototype's per-variant icon set
 * (`Permissions.jsx:32-46`) reduced to the families the preview switch knows;
 * everything else takes the shield its fallback uses.
 */
function KickerIcon({
  relayed,
  toolName,
}: {
  relayed: boolean
  toolName: string
}): ReactNode {
  // Fed the SAME predicate as the kicker word. Told only the tool name, it kept
  // drawing the family glyph under a "Worker request" caption, so a relayed
  // WebFetch read as a globe labelled WORKER REQUEST.
  switch (permissionKickerForTool(toolName, relayed)) {
    case 'Worker request':
      // The prototype's worker glyph (`Permissions.jsx:41`): a branch, the same
      // vocabulary the worker surfaces use for a delegated agent.
      return (
        <KickerGlyph>
          <line x1="6" y1="3" x2="6" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </KickerGlyph>
      )
    case 'Filesystem':
      return (
        <KickerGlyph>
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </KickerGlyph>
      )
    case 'Web access':
      return (
        <KickerGlyph>
          <circle cx="12" cy="12" r="10" />
          <line x1="2" y1="12" x2="22" y2="12" />
          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </KickerGlyph>
      )
    case 'Skill':
      return (
        <KickerGlyph>
          <path d="M12 3l1.9 6.1L20 11l-6.1 1.9L12 19l-1.9-6.1L4 11l6.1-1.9z" />
        </KickerGlyph>
      )
    default:
      return (
        <KickerGlyph>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </KickerGlyph>
      )
  }
}

/** The shared stroke grammar, at the 13px this kicker row draws it. */
function KickerGlyph({ children }: { children: ReactNode }): ReactNode {
  return <Glyph size={13}>{children}</Glyph>
}

/**
 * The thing being approved, in the prototype's two preview forms: the labelled
 * payload block (`Permissions.jsx:550-559`) for a promoted field, and the
 * file-header-over-body block (`:544-548`) for a write or an edit.
 *
 * Everything here is a text node. This is model-authored tool input arriving
 * from the wire, so a URL is never a link, a path is never a control, and no
 * branch ever sets inner HTML.
 */
function PermissionPreviewBlock({ preview }: { preview: PermissionPreview }) {
  if (preview.kind === 'field') {
    return (
      <div className="mt-3 rounded-[9px] border border-white/[0.07] bg-black/30 px-[11px] py-[9px]">
        <div className="mb-1 text-[9.5px] font-bold uppercase tracking-[0.08em] text-text-faint">
          {preview.label}
        </div>
        <code className="block max-h-36 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-accent">
          {preview.value}
        </code>
      </div>
    )
  }

  return (
    <div className="mt-3 overflow-hidden rounded-[9px] border border-white/[0.07]">
      <div className="truncate border-b border-white/[0.05] bg-black/30 px-[11px] py-[5px] font-mono text-[11px] text-text-muted">
        {preview.path}
      </div>
      {preview.kind === 'content' ? (
        <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words bg-black/30 px-[11px] py-[9px] font-mono text-[11.5px] leading-[1.55] text-text-muted">
          {preview.body}
        </pre>
      ) : (
        <div className="max-h-28 overflow-auto bg-black/30 font-mono text-[11.5px] leading-[1.55]">
          {preview.lines.map((line, index) => (
            <div
              className={`whitespace-pre px-[11px] ${PREVIEW_LINE_CLASS[line.kind]}`}
              key={index}
            >
              {PREVIEW_LINE_SIGN[line.kind]}
              {line.text}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
