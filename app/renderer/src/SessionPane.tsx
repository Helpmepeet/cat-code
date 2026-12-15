import { closeFilePane, getFilePaneSession } from './filePaneState.js'
import type { TurnRetryResult } from '../../shared/notificationNavigation.js'
import type { DesktopProject } from '../../shared/projects.js'
/**
 * SessionPane — one session's pane: transcript, composer, and the per-session
 * chrome around them.
 *
 * Split out of `App.tsx` (2026-09-06). `App` owns the shell: the host roster,
 * focus transitions, and the inbound frame fan-out. This file owns what one
 * pane renders once a session is selected. The boundary is deliberate — pane
 * work lands here so the shell does not keep absorbing it.
 *
 * Focus and roster ownership did NOT move. `App` still owns focus transitions
 * so a background frame or host event cannot steal the active pane, and
 * `shellState.ts` still owns roster ordering.
 */

import {
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { RecoveredInputReview } from './RecoveredInputReview.js'
import { OlderDraftNotice } from './OlderDraftNotice.js'
import { createPortal } from 'react-dom'
import { getBridge } from './bridge.js'
import { InlineCommandProvider } from './InlineCommandProvider.js'
import { getInlineCommandAvailability } from './inlineCommandState.js'
import { PermissionQueue } from './PermissionQueue.js'
import { useEntranceOnChange } from './entranceLatch.js'
import { selectContextUsage } from './contextUsage.js'
import {
  afterNextScrollCorrection,
  captureComposerGhost,
  computeFlightTransform,
  COMPOSER_LIFT_HOLD_MS,
  playFlight,
  playTranscriptColumnSlide,
  prefersReducedMotion,
  WELCOME_EXIT_FALLBACK_MS,
  WELCOME_FLIGHT_ECHO_TIMEOUT_MS,
  type ComposerGhostSnapshot,
} from './composerSendMotion.js'
import {
  ComposerActionsBar,
  type ComposerRailCommands,
} from './ComposerActionsBar.js'
import { useWorkspaceBranch } from './useWorkspaceBranch.js'
import { ProjectRoutingBar } from './ProjectRoutingBar.js'
import type { ProjectRouteChoice, ProjectRouteSnapshot } from '../../shared/projectRouting.js'
import { focusFirstComposerFace } from './composerActionsBarModel.js'
import { ComposerInput } from './ComposerInput.js'
import { composerCaretOnEdgeRow, estimateComposerCharsPerRow } from './composerDom.js'
import { TodoStepReadout } from './TodoPlanPanel.js'
import { selectTodoPlan, selectTodoReadout } from './todoPlan.js'
import type { TodoPlan } from './todoPlan.js'
import type { ComposerInputHandle } from './ComposerInput.js'
import {
  selectPermissionContext,
  selectPermissionQueue,
} from './permissionState.js'
import {
  type PlanApprovalMode,
  type PlanReview,
} from './planState.js'
import {
  type AskQuestionReview,
} from './askQuestionState.js'
import { AskQuestionFlow } from './AskQuestionFlow.js'
import { PendingQuestionDock } from './PendingQuestionDock.js'
import { projectQuestionLifecycles } from './pendingQuestionsState.js'
import type { QuestionSnapshot, QuestionReplyBatch, QuestionDismiss } from '../../shared/nonblockingQuestions.js'
import type { AskQuestionDraft } from './askQuestionFlowModel.js'
import { PlanBar, PlanPanel } from './PlanPanel.js'
import { useToast } from './toastContext.js'
import { PaneElapsedReadout } from './PaneElapsedReadout.js'
import { requestDiagnosticsSave } from './diagnosticsSaveAction.js'
import {
  type RawMessageSessionLog,
} from './rawMessageLog.js'
import {
  selectIsCompacting,
  selectNestedTranscriptRows,
  selectScriptSource,
  selectSlashCommands,
  type TranscriptState,
} from './transcriptProjector.js'
import {
  type PreviewRunFacts,
} from './previewTranscriptState.js'
import {
  ImagePreview,
  TranscriptView,
  type AgentBackgroundControl,
  type CreatedPeerNavigation,
  type MessageActionHandler,
  type RestorePhase,
} from './TranscriptView.js'
import type { ToolCardExpansionStore } from './toolCardExpansion.js'
import { observePaneBottomLock, observePaneScroll } from './markdownScrollCoordinator.js'
import { TranscriptModeContext } from './transcriptMode.js'
import { RestingStatus } from './FocusedTranscript.js'
import { createFocusedTranscriptScroll } from './focusedTranscriptScroll.js'
import { TranscriptOutline } from './TranscriptOutline.js'
import { selectPaneFollowIntent } from './paneAnchorModel.js'
import {
  captureTranscriptScrollAnchor,
  createTranscriptScrollCapturePump,
  restoreTranscriptScroll,
  type TranscriptScrollAnchor,
  type TranscriptScrollCapturePump,
} from './transcriptScrollMemory.js'
import { SlashCommandPicker } from './SlashCommandPicker.js'
import {
  canExecuteDesktopNewChat,
  isDesktopNewChatCommand,
  mergeDesktopSlashCatalog,
  parseDesktopRailCommand,
  selectDesktopRailCommands,
  type DesktopRailCommand,
} from './desktopChatCommands.js'
import {
  MENTION_LISTBOX_ID,
  SLASH_COMMAND_LISTBOX_ID,
  mentionOptionId,
  slashCommandOptionId,
} from './composerTypeaheadA11y.js'
import {
  applyInlineSlashCommand,
  completeSlashDraft,
  filterSlashCommands,
  findInlineSlashToken,
  nextSlashIndex,
  parseSlashDraft,
} from './slashCommandPickerModel.js'
import { MentionPicker, type MentionItem } from './MentionPicker.js'
import { filterMentionItems } from './mentionPickerModel.js'
import {
  applyMention,
  caretAtHistoryEdge,
  canSendUntypedSubmit,
  composerPlaceholderParts,
  composerPromptPlaceholder,
  EMPTY_HISTORY_NAV,
  navigateHistory,
  parseMentionQuery,
  pasteTokenBeforeCaret,
  selectComposerGate,
  shouldCollapsePaste,
  shouldRecallWaitingMessages,
  shouldReleasePendingSubmitOnStop,
  type DraftWriteReason,
  type FileAttachment,
  type HistoryNav,
  type ImageAttachment,
  type PasteEntry,
  type PendingSubmit,
} from './composerState.js'
import {
  ACCEPTED_IMAGE_TYPES,
  prepareImageAttachment,
} from './imageAttachment.js'
import {
  connectionRecoveryMessage,
  connectionTone,
  type ConnectionSnapshot,
} from './connectionState.js'
import {
  AgentFaceRegistryContext,
  AgentFaceRegistryStoreContext,
} from './agentFace.js'
import { SubagentWorkspace } from './SubagentWorkspace.js'
import { LatestPaneFileCardContext, latestPaneFileCards, sameFileCards } from './transcriptPaneFiles.js'
import { TranscriptFileScopeContext, createTranscriptFileScopesSelector } from './transcriptFileScope.js'
import { useSubagentDock } from './subagentDockController.js'
import { useSubagentDockCollapsedPreference } from './subagentDockPersistence.js'
import type { SubagentDockRow } from './subagentDockState.js'
import { selectParentSubagentBranches } from './subagentTranscriptBranches.js'
import type { AgentRevealRequest } from './transcriptAgentReveal.js'
import {
  resultToastTone,
  switchVerb,
} from './accountsPageModel.js'
import type {
  AccountResultFrame,
  AccountStatus,
  AccountsSnapshot,
  AnthropicAccountStatus,
  AccountSwitchMessage,
  LiveWorkerItem,
  AskUserQuestionAnswer,
  LeaseSnapshot,
  PermissionSetModeMode,
  QueuedPromptItem,
  RunControlsSnapshot,
  ContextBreakdownSnapshot,
  SessionId,
  SlashCatalogEntry,
  TasksSnapshot,
} from '../../shared/protocol.js'
import type {
  SessionDescriptor,
} from '../../shared/hostApi.js'
import {
  deriveActivity,
  isTurnRunning,
  restartConnection,
} from './appModel.js'
import { UNAVAILABLE_OUTPUT_TOKENS, type OutputTokenReading } from './outputTokenState.js'
import { errorMessage } from './appModel.js'
import { retryComposerBlocked, type NotificationRetryBlocker } from './turnFailure.js'

/** Stable empty list so a session with nothing waiting keeps one identity. */
const EMPTY_QUEUED_PROMPTS: readonly QueuedPromptItem[] = []
/** Stable empty catalog so an omitted `slashCatalog` prop keeps one identity. */
const EMPTY_SLASH_CATALOG: readonly SlashCatalogEntry[] = []
/** Stable identity so a session with no worker snapshot never re-renders. */
const EMPTY_WORKERS: readonly LiveWorkerItem[] = []
const LATEST_PILL_MIN_GAP = 80
/** A drop with no native file behind it: a synthetic File, or a macOS file
 * promise (Photos, Mail) that Chromium announces as Files but never delivers. */
const DROPPED_FILE_UNAVAILABLE = 'Could not attach this file. Drag it from Finder or use the + button.'

/** Renderer-minted correlation id for a run-control verb (T5a-analog; echoed on
 * `run-control.result`). A UX field, not a security one — the sidecar bounds it.
 * Declared locally, as `accountsPageModel.ts` and `RemoteSettingsPage.tsx` do. */
const newRequestId = (): string => crypto.randomUUID()

/**
 * One session pane — the P2 transcript spine + prompt + permission surfaces.
 * App supplies one instance per visible workspace panel, scoped to that panel's
 * session id; switching focus never tears down a background session's state.
 */
export function SessionPane({
  projects,
  leases = null,
  accountsSnapshot,
  accountsUsagePending,
  activeAccount,
  activeAnthropicAccount,
  onSwitchAccount,
  onSignInAndReconnect,
  onManageAccounts,
  onOpenAccountSwitcher,
  accountsLastResult,
  activeConnection,
  turnStartedAt = null,
  activeDescriptor,
  branch,
  branchSwitchPending: checkoutSwitchPending = false,
  branchSwitchTarget = null,
  onSwitchBranch,
  onFocusBranchChat,
  sandboxed,
  activeLog,
  onDismissLogNotice,
  outputTokens = UNAVAILABLE_OUTPUT_TOKENS,
  activeSessionId,
  createdPeerNavigation,
  toolCardExpansionStore,
  isActivePane,
  composerFocusRequest,
  preview = false,
  onPreviewEngage,
  onMessageAction,
  previewRunFacts = null,
  allowPermission,
  model,
  modelLabel = null,
  reasoningEffort,
  readOnlyRunControls,
  fastMode,
  contextWindow = null,
  lastPermissionMode = null,
  runControls,
  contextBreakdown = null,
  onRequestContextBreakdown,
  onCompact,
  slashCatalog = EMPTY_SLASH_CATALOG,
  onSetModel,
  onSetEffort,
  onSetPersistent,
  onSetFast,
  copyForLlm,
  denyPermission,
  history,
  historyNav,
  onHistoryNavChange: setHistoryNav,
  images = [],
  mentionItems,
  onApprovePlan,
  onAttachImage,
  onPaste,
  onAttachFile,
  fileAttachment = null,
  onRemoveFile,
  onRemoveImage,
  onRemovePaste,
  onRevisePlan,
  askQuestion,
  pendingQuestions,
  pendingQuestionsSuspended,
  onReplyPendingQuestions,
  onDismissPendingQuestion,
  askDraft,
  onAskDraftChange,
  askPendingCount,
  onAnswerQuestions,
  onCancelQuestions,
  onChatQuestions,
  workers = EMPTY_WORKERS,
  onOpenTasks,
  onBackgroundSubagent,
  tasksSnapshot = null,
  pastes,
  pendingSubmit = null,
  projectRoute = null,
  onProjectRouteChoice,
  onRecallQueuedPrompts = null,
  queuedPrompts = EMPTY_QUEUED_PROMPTS,
  recoveredPrompts = EMPTY_QUEUED_PROMPTS,
  recoveredPromptCount = 0,
  onReviewRecoveredPrompt = null,
  onRemoveRecoveredPrompt = null,
  desktopCommandPending = false,
  permissionContext,
  permissionKeyTargetRequestId = null,
  permissionQueue,
  snoozePermission,
  planReview,
  prompt,
  olderDraftRestored = false,
  releasePendingSubmit,
  restorePermission,
  revealHidden = false,
  scrollAnchor = null,
  onScrollAnchorChange,
  historyLoadEarlierPending = false,
  historyLoadEarlierAttempted = false,
  historyLoadEarlierFailure = null,
  historyLoadEarlierUnavailable = null,
  onLoadEarlierHistory,
  setPermissionMode,
  setPrompt,
  submit,
  retryTurn,
  onRetryBlockChange,
  transcript,
  transportError,
}: SessionPaneProps) {
  const listBranches = useCallback(
    () => getBridge().listWorkspaceBranches(activeSessionId ?? ''),
    [activeSessionId],
  )
  const readBranch = useCallback(
    () => getBridge().listWorkspaceBranches(activeSessionId ?? '', 'readout'),
    [activeSessionId],
  )
  const toast = useToast()
  const saveDiagnostics = useCallback(() => { void requestDiagnosticsSave(toast) }, [toast])
  const moveBack = useCallback(() => {
    if (!activeSessionId) return
    void getBridge().moveSession(activeSessionId, null).then(result => {
      if (!result.ok) toast(result.error.message, { tone: 'warn' })
    }).catch(() => toast('Could not move this Chat.', { tone: 'warn' }))
  }, [activeSessionId, toast])
  const [managedFolderState, setManagedFolderState] = useState<
    | 'checking'
    | 'available'
    | 'missing'
    | { error: string; retryCreate?: boolean }
  >(activeDescriptor?.binding?.kind === 'managed' ? 'checking' : 'available')
  const [recreatingManagedFolder, setRecreatingManagedFolder] = useState(false)
  const isManagedChat = activeDescriptor?.binding?.kind === 'managed'
  useEffect(() => {
    if (!activeSessionId || !isManagedChat) {
      setManagedFolderState('available')
      return
    }
    let current = true
    setManagedFolderState('checking')
    void getBridge()
      .getSessionFolderState(activeSessionId)
      .then(result => {
        if (!current) return
        setManagedFolderState(
          result.ok ? result.value : { error: result.error.message },
        )
      })
      .catch(() => {
        if (current) {
          setManagedFolderState({ error: 'Could not check this chat folder.' })
        }
      })
    return () => {
      current = false
    }
  }, [activeSessionId, isManagedChat])

  const recreateManagedFolder = () => {
    if (!activeSessionId || recreatingManagedFolder) return
    setRecreatingManagedFolder(true)
    void getBridge()
      .recreateManagedChatFolder(activeSessionId)
      .then(result => {
        if (result.ok) setManagedFolderState('available')
        else {
          setManagedFolderState({
            error: result.error.message,
            retryCreate: true,
          })
        }
      })
      .catch(() => {
        setManagedFolderState({
          error: 'Could not recreate this chat folder.',
          retryCreate: true,
        })
      })
      .finally(() => setRecreatingManagedFolder(false))
  }
  const [previewImageId, setPreviewImageId] = useState<number | null>(null)
  const previewImage =
    previewImageId === null
      ? null
      : images.find(image => image.id === previewImageId) ?? null
  // THIS pane's face registry, keyed on the pane's own session and never the
  // globally-active one. A single shell registry made every session spend one
  // pool of ten identity colours, so a worker's face depended on what an
  // unrelated session had drawn first, and re-minting it on each switch
  // re-rolled faces on rows the reader had already settled on.
  //
  // No store above means this pane is standing alone (a test, or any future
  // mount outside the shell). Then it inherits whatever registry it was given,
  // which is what it did before, and null keeps the undeduped fallback.
  const faceStore = useContext(AgentFaceRegistryStoreContext)
  const inheritedFaces = useContext(AgentFaceRegistryContext)
  const paneFaces =
    faceStore === null ? inheritedFaces : faceStore.registryFor(activeSessionId)
  // ACCT-5 — correlate the composer profile popover's account switch by the
  // requestId SessionPane itself mints (switchVerb), matching AccountsPage's
  // pendingRef/lastResult pattern: NO optimistic UI, toast only on the real
  // `account.result` for this session.
  const pendingAccountSwitchRef = useRef<string | null>(null)
  useEffect(() => {
    const pendingRequestId = pendingAccountSwitchRef.current
    if (
      pendingRequestId &&
      accountsLastResult &&
      accountsLastResult.requestId === pendingRequestId &&
      accountsLastResult.sessionId === activeSessionId
    ) {
      pendingAccountSwitchRef.current = null
      toast(accountsLastResult.message, {
        tone: resultToastTone(accountsLastResult.ok),
      })
    }
  }, [accountsLastResult, activeSessionId, toast])
  const handleSwitchAccount = onSwitchAccount
    ? (accountId: string, provider: 'openai' | 'anthropic') => {
        const verb = switchVerb(accountId, provider)
        pendingAccountSwitchRef.current = verb.requestId
        onSwitchAccount(verb)
      }
    : undefined
  // SlashCommandPicker (P3-7): typeahead over THIS session's real slash catalog
  // (the `slash_commands` the sidecar's `getCommands(cwd)` produced, captured
  // from the init frame), overlaid with desktop chat commands. Picking inserts
  // `/name ` into the draft; submission resolves the desktop command first.
  const [slashActiveIndex, setSlashActiveIndex] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  // The caret, kept only while it sits in a mid-message `/token`, so moving it
  // through ordinary text does not re-render the pane.
  const [inlineSlashCaret, setInlineSlashCaret] = useState<number | null>(null)
  // P1-2 raw-frame debug view (F2, 2026-07-08): collapsed by default and its
  // body rendered ONLY when opened. Stringifying + wrapping the whole retained
  // log (up to 8 MiB) was the dominant DOM reflow on every switch/frame/keystroke;
  // gated + capped to the last 20 messages, it costs nothing until asked for.
  const [rawDebugOpen, setRawDebugOpen] = useState(false)
  // Standalone panes can hide notices locally. In the app, acknowledgement
  // belongs to the session store because switching tabs unmounts this pane.
  const [dismissedLogError, setDismissedLogError] = useState<string | null>(
    null,
  )
  useEffect(() => {
    setDismissedLogError(null)
  }, [activeSessionId])
  const imagePreviewNotice = activeSessionId
    ? transcript.sessions[activeSessionId]?.imagePreviewNotice ?? null
    : null
  const logNotice = activeLog.error ?? imagePreviewNotice
  const dismissedNotice = onDismissLogNotice
    ? activeLog.dismissedNotice
    : dismissedLogError
  const showLogError = logNotice !== null && logNotice !== dismissedNotice
  // Same inputs the action bar's faces use to decide whether they are controls.
  // A live pane always has context usage; a preview's donut has no command.
  const railCommands = selectDesktopRailCommands({
    runControls,
    canSetModel: onSetModel != null,
    canSetEffort: onSetEffort != null,
    canSetFast: onSetFast != null,
    hasPermissionContext: permissionContext != null,
    canSwitchAccount: (activeAccount != null || activeAnthropicAccount != null) && onSwitchAccount != null,
    hasContextUsage: !preview,
  })
  // The picker renders rich rows (name + arg-hint + description, prototype
  // parity) from the `slash-catalog.snapshot` read seam (the `slashCatalog`
  // prop). It falls back to the names-only `slash_commands` catalog (from the
  // init frame) when the rich snapshot is absent — a session that predates it, or
  // a degraded catalog load — so the picker never regresses below name-only.
  const slashCommandNamesFromInit = selectSlashCommands(transcript, activeSessionId)
  const slashEntries: readonly SlashCatalogEntry[] =
    mergeDesktopSlashCatalog(
      slashCatalog,
      slashCommandNamesFromInit,
      railCommands,
    )
  // Later in a message, `/name` is text the model reads as a skill reference, so
  // only engine commands are offered there; desktop commands act only alone.
  const inlineSlashEntries = slashEntries.filter(entry =>
    !isDesktopNewChatCommand(`/${entry.name}`) &&
    parseDesktopRailCommand(`/${entry.name}`) === null)
  const leadingSlashQuery = parseSlashDraft(prompt)
  const inlineSlash = leadingSlashQuery === null && inlineSlashCaret !== null
    ? findInlineSlashToken(prompt, inlineSlashCaret)
    : null
  const slashQuery = leadingSlashQuery ?? inlineSlash?.query ?? null
  const slashMatches =
    slashQuery === null
      ? []
      : filterSlashCommands(
          inlineSlash && inlineSlash.start > 0 ? inlineSlashEntries : slashEntries,
          slashQuery,
        )
  // Coloring follows what the engine runs, including commands the menu hides.
  const inlineSlashCommandNames = slashCatalog.length > 0
    ? slashCatalog.map(entry => entry.name)
    : slashCommandNamesFromInit
  const slashCommandNames = [
    ...inlineSlashCommandNames,
    ...slashEntries.map(entry => entry.name),
  ]
  const slashOpen =
    !slashDismissed && slashQuery !== null && slashMatches.length > 0
  const slashIndex =
    slashMatches.length === 0
      ? 0
      : Math.min(slashActiveIndex, slashMatches.length - 1)
  const desktopCommand = isDesktopNewChatCommand(prompt)
  // Rail commands never reach the engine: an unavailable one is held like a
  // `/clear` that cannot run yet, rather than sent as a prompt.
  const railCommand = parseDesktopRailCommand(prompt)

  // Reset selection (and re-open after an Escape) whenever the query text
  // changes — i.e. the user typed. Keyed on the query so an Escape (which does
  // not change the draft) leaves the picker dismissed until they type again.
  useEffect(() => {
    setSlashActiveIndex(0)
    setSlashDismissed(false)
  }, [slashQuery, inlineSlash?.start])

  const pickSlashCommand = (name: string): void => {
    if (inlineSlash) {
      // Only the token is replaced; the caret lands after the command's space.
      const completed = applyInlineSlashCommand(prompt, inlineSlash, name)
      pendingCaretRef.current = {
        base: completed.caret,
        prevLength: completed.text.length,
      }
      composerRef.current?.prepareEdit()
      setPrompt(completed.text)
      setInlineSlashCaret(null)
    } else {
      // Slash completion replaces the in-progress query with a longer command.
      // Preserve the old end as the base so the shared rewrite effect places the
      // caret at the end of the completed draft.
      pendingCaretRef.current = {
        base: prompt.length,
        prevLength: prompt.length,
      }
      composerRef.current?.prepareEdit()
      setPrompt(completeSlashDraft(name))
    }
    setHistoryNav(EMPTY_HISTORY_NAV)
    setSlashDismissed(false)
    setSlashActiveIndex(0)
    composerRef.current?.focus()
  }

  // @-mention typeahead (P4-0): same trigger discipline as the slash picker but
  // fired by a trailing `@token`. `parseSlashDraft` only matches a whole-draft
  // `/token`, so slash and mention are mutually exclusive by construction; the
  // `slashQuery === null` guard makes that explicit. Items are this session's
  // real AVAILABLE agents (`selectAgentMentionItems`, App→SessionPane prop);
  // a pick inserts PLAIN `@label ` text — no wire vocabulary.
  const [mentionActiveIndex, setMentionActiveIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState(false)
  const mentionQuery = slashQuery === null ? parseMentionQuery(prompt) : null
  const mentionMatches =
    mentionQuery === null ? [] : filterMentionItems(mentionItems, mentionQuery)
  const mentionOpen =
    !mentionDismissed && mentionQuery !== null && mentionMatches.length > 0
  const mentionIndex =
    mentionMatches.length === 0
      ? 0
      : Math.min(mentionActiveIndex, mentionMatches.length - 1)
  const composerTypeahead = slashOpen
    ? {
        listboxId: SLASH_COMMAND_LISTBOX_ID,
        activeOptionId: slashCommandOptionId(slashIndex),
      }
    : mentionOpen
      ? {
          listboxId: MENTION_LISTBOX_ID,
          activeOptionId: mentionOptionId(mentionIndex),
        }
      : null

  useEffect(() => {
    setMentionActiveIndex(0)
    setMentionDismissed(false)
  }, [mentionQuery])

  const pickMention = (item: MentionItem): void => {
    pendingCaretRef.current = {
      base: prompt.length,
      prevLength: prompt.length,
    }
    composerRef.current?.prepareEdit()
    setPrompt(applyMention(prompt, item.label))
    setHistoryNav(EMPTY_HISTORY_NAV)
    setMentionDismissed(false)
    setMentionActiveIndex(0)
    composerRef.current?.focus()
  }

  // P4-24 multi-line composer. `composerRef` gives the keydown/paste handlers the
  // live caret (for at-caret paste, whole-token Backspace, and edge-gated ↑/↓
  // history); `isComposingRef` guards Enter/arrows during IME composition
  // (parity `Chat.jsx:716`, `src/hooks/useTextInput.ts`). The field is a
  // contentEditable (`ComposerInput`) so a collapsed paste renders as an inline
  // pill; the handle keeps the textarea-shaped selection API these handlers use.
  const composerRef = useRef<ComposerInputHandle>(null)
  const handledComposerFocusRequestRef = useRef<number | undefined>(undefined)
  const imagePreparationInFlightRef = useRef(false)
  const [preparingImage, setPreparingImage] = useState(false)
  const [pickingFile, setPickingFile] = useState(false)
  const attachImage = async (file: File): Promise<void> => {
    if (!onAttachImage || imagePreparationInFlightRef.current) {
      if (imagePreparationInFlightRef.current) {
        toast('Wait for the image to finish attaching.', { tone: 'info' })
      }
      return
    }
    imagePreparationInFlightRef.current = true
    setPreparingImage(true)
    if (activeSessionId) onRetryBlockChange?.(activeSessionId, 'attachment', true)
    try {
      onAttachImage(await prepareImageAttachment(file))
      setTransportErrorFromImage(null)
    } catch (error) {
      setTransportErrorFromImage(errorMessage(error))
    } finally {
      imagePreparationInFlightRef.current = false
      setPreparingImage(false)
      if (activeSessionId) onRetryBlockChange?.(activeSessionId, 'attachment', false)
    }
  }
  const [transportErrorFromImage, setTransportErrorFromImage] = useState<
    string | null
  >(null)
  // A ref, not `pickingFile`: a drop's attach chain keeps the callback from the
  // render it started in, so state captured there can be stale by the time the
  // file's turn comes after the drop's images.
  const pickingFileRef = useRef(false)
  const attachFile = async (droppedFile?: File): Promise<void> => {
    if (!activeSessionId) return
    if (pickingFileRef.current) {
      if (droppedFile) toast('Wait for the file to finish attaching.', { tone: 'info' })
      return
    }
    pickingFileRef.current = true
    setPickingFile(true)
    onRetryBlockChange?.(activeSessionId, 'attachment', true)
    try {
      const selection = droppedFile
        ? await getBridge().dropAttachmentFile(activeSessionId, droppedFile)
        : await getBridge().pickAttachmentFile(activeSessionId)
      if (!selection) {
        if (droppedFile) setTransportErrorFromImage(DROPPED_FILE_UNAVAILABLE)
        return
      }
      if (selection.kind === 'error') {
        setTransportErrorFromImage(selection.message)
        return
      }
      if (selection.kind === 'image') {
        const bytes = new ArrayBuffer(selection.bytes.byteLength)
        new Uint8Array(bytes).set(selection.bytes)
        await attachImage(
          new File([bytes], selection.name, {
            type: selection.mediaType,
          }),
        )
        return
      }
      onAttachFile?.({ name: selection.name, token: selection.token })
      setTransportErrorFromImage(null)
    } catch (error) {
      setTransportErrorFromImage(errorMessage(error))
    } finally {
      pickingFileRef.current = false
      setPickingFile(false)
      onRetryBlockChange?.(activeSessionId, 'attachment', false)
    }
  }
  // P4-24 — where the caret belongs after a PROGRAMMATIC draft rewrite (slash
  // completion, at-caret paste, whole-token Backspace). A rewritten draft rebuilds
  // the field's nodes, so without this the next keystroke lands at the end of the
  // draft instead of where the edit happened — and a second Backspace eats the
  // last character rather than continuing.
  // `base` is the offset the edit ends at in the OLD draft; the new caret is that
  // offset shifted by however much the rewrite changed the length.
  const pendingCaretRef = useRef<{ base: number; prevLength: number } | null>(
    null,
  )
  // Feature #4 — the composer action bar's toolbar node, so Tab / ArrowDown-when-
  // empty can move focus from the textarea into the first chip face.
  const actionBarRef = useRef<HTMLDivElement>(null)
  const railCommandsRef = useRef<ComposerRailCommands>(null)
  // A card records whatever holds focus as it opens and returns focus there, so
  // the field takes it first: the Send button may be what ran the command.
  const runRailCommand = (command: DesktopRailCommand): void => {
    setPrompt('')
    setHistoryNav(EMPTY_HISTORY_NAV)
    composerRef.current?.focus()
    railCommandsRef.current?.run(command)
  }
  const isComposingRef = useRef(false)
  const [previewEngaged, setPreviewEngaged] = useState(false)
  const previewEngageRef = useRef(onPreviewEngage)
  previewEngageRef.current = onPreviewEngage
  useEffect(() => {
    // Reset engagement when the previewed session changes. The 300 ms dwell
    // auto-spawn was removed (cut-list §I.1, ruling #3): a read-only browse no
    // longer spawns an engine process. Engagement is now driven only by composer
    // focus/pointer-down (engagePreviewPane) and the cache-miss immediate spawn.
    setPreviewEngaged(false)
  }, [activeSessionId, preview])
  const engagePreviewPane = (): void => {
    if (!preview) return
    setPreviewEngaged(true)
    previewEngageRef.current?.()
  }
  // No auto-resize effect: a contentEditable already grows with its content, so
  // the field needs only the static `max-h-[38vh]` cap and its own scroll
  // (`ComposerInput`). The measured-height dance a textarea required is gone
  // with the textarea (prototype `Chat.jsx:1402` is a contentEditable for the
  // same reason).

  // Put the caret back where the programmatic rewrite left off (see
  // `pendingCaretRef`). Same passive-effect DOM write as the auto-resize above.
  useEffect(() => {
    const pending = pendingCaretRef.current
    if (!pending) return
    pendingCaretRef.current = null
    const el = composerRef.current
    if (!el) return
    const caret = Math.max(
      0,
      Math.min(prompt.length, pending.base + (prompt.length - pending.prevLength)),
    )
    el.setSelectionRange(caret, caret)
  }, [prompt])

  // PlanPanel open/close (P4-11): renderer-local, resets when the pane
  // rebinds to a different session and when the review resolves (approve or
  // deny removes the ExitPlanMode request — there is nothing left to show).
  const [planPanelOpen, setPlanPanelOpen] = useState(false)
  useEffect(() => {
    setPlanPanelOpen(false)
  }, [activeSessionId])
  useEffect(() => {
    if (!planReview) setPlanPanelOpen(false)
  }, [planReview])

  // P4-18c transcript scroll + live activity. `generating` is the honest
  // turn-active signal: a ready session whose input is disabled is mid-turn
  // (the same gate the composer uses). `paused` = a generic permission request;
  // AskQuestionFlow is already the complete visible waiting state for questions.
  const transcriptScrollRef = useRef<HTMLDivElement>(null)
  const { mode: transcriptMode } = useContext(TranscriptModeContext)
  const focusedMode = transcriptMode === 'focused'
  const focusedScrollRef = useRef<ReturnType<typeof createFocusedTranscriptScroll> | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const [showLatest, setShowLatest] = useState(false)
  // Mirrored into a ref because the pane coordinator asks for this answer from
  // an animation frame, where React state is a render old. The scroll handler
  // writes the ref during the event itself, so a reader who has just scrolled up
  // is never pulled back by a correction landing in the frame that follows.
  const atBottomRef = useRef(true)
  const previousScrollTopRef = useRef(0)
  const applyAtBottom = (next: boolean): void => {
    atBottomRef.current = next
    setAtBottom(next)
    const el = transcriptScrollRef.current
    // Follow stops on any upward scroll; the pill only warrants attention once
    // enough content is below the viewport.
    setShowLatest(!next && el !== null &&
      el.scrollHeight - el.scrollTop - el.clientHeight > LATEST_PILL_MIN_GAP)
  }
  // One pump for the pane's lifetime, built on first use so a render that never
  // scrolls (every server render among them) builds nothing.
  const scrollCapturePumpRef = useRef<TranscriptScrollCapturePump | null>(null)
  const scrollCapturePump = (): TranscriptScrollCapturePump =>
    (scrollCapturePumpRef.current ??= createTranscriptScrollCapturePump())
  const [stopError, setStopError] = useState<string | null>(null)
  const generating = !!activeSessionId && isTurnRunning(activeConnection)
  const jumpMove = activeDescriptor?.workspaceMove?.agentJump === true
    ? activeDescriptor.workspaceMove : null
  const [recoveryPending, setRecoveryPending] = useState(false)
  const recoveryPendingRef = useRef(false)
  const completionBlocked = jumpMove?.completion === 'blocked' || jumpMove?.completion === 'checking'
  const recoverHandoff = async (): Promise<void> => {
    if (!activeSessionId || !jumpMove?.recoveryGeneration || recoveryPendingRef.current) return
    recoveryPendingRef.current = true
    setRecoveryPending(true)
    try {
      const result = await getBridge().recoverHandoff(activeSessionId, jumpMove.id, jumpMove.recoveryGeneration)
      if (!result.ok) toast(result.error.message, { tone: 'warn' })
    } catch { toast('Could not recover this Chat. Your draft is kept.', { tone: 'warn' }) }
    finally { recoveryPendingRef.current = false; setRecoveryPending(false) }
  }
  const jumpHeld = jumpMove?.completion !== 'blocked' && turnStartedAt !== null && jumpMove !== null &&
    jumpMove.continuation !== undefined && jumpMove.continuation !== 'finished' &&
    (jumpMove.phase === 'moving' || jumpMove.phase === 'arrived')
  const activityRunning = generating || jumpHeld
  const latestEntrance = useEntranceOnChange(
    activityRunning, !activityRunning && showLatest, 'animate-settle',
  )
  const questionEntrance = useEntranceOnChange(
    askQuestion?.request.requestId ?? null, askQuestion !== null, 'animate-toast-in',
  )
  // CC-16 — the composer's three gates, kept apart: `engineInputEnabled` sends
  // now, `connectPending` is "no engine attached yet, and your own
  // focus/keystroke is what attaches one", `turnPending` is "attached, a turn is
  // running". Typing and attaching are allowed in all three; only the SUBMIT
  // waits (parked by `submitSession`, drained in App's CC-16 effect) — the same
  // mid-turn queueing the terminal REPL has always had.
  const composerGate = selectComposerGate({
    hasSession: !!activeSessionId,
    preview,
    connectionStatus: activeConnection.status,
    connectionInputEnabled: activeConnection.inputEnabled,
    logInputEnabled: activeLog.inputEnabled,
  })
  const managedFolderUnavailable = isManagedChat && managedFolderState !== 'available'
  useEffect(() => {
    if (activeSessionId) onRetryBlockChange?.(activeSessionId, 'folder', managedFolderUnavailable)
  }, [activeSessionId, managedFolderUnavailable, onRetryBlockChange])
  // One decision drives both the textarea attribute and its copy. Ready,
  // previewed, connecting and mid-turn panes are all editable with the ordinary
  // prompt; only terminal/no-session states keep the separate connection copy.
  const routeCancellable = projectRoute !== null &&
    projectRoute.phase !== 'recovery'
  const workspaceSwitchPending = checkoutSwitchPending || activeDescriptor?.moving === true
  const workspaceMoving = activeDescriptor?.moving === true || activeDescriptor?.workspaceMove?.phase === 'moving'
  const agentJumpMoving = jumpMove !== null && workspaceMoving
  const composerSubmitBlocked = workspaceSwitchPending || agentJumpMoving || completionBlocked || recoveryPending
  const railCommandReady = !composerSubmitBlocked && railCommand !== null && railCommands.includes(railCommand)
  // An agent can move the engine while the user is typing. Lock submission,
  // not the editor: making its form inert drops the current focus and caret.
  const composerInert = checkoutSwitchPending || (workspaceSwitchPending && !agentJumpMoving)
  const canExecuteDesktopCommand = canExecuteDesktopNewChat({
    hasOrigin: activeSessionId !== null && activeDescriptor?.appSessionId === activeSessionId,
    hasQueuedPrompt: pendingSubmit !== null || queuedPrompts.length > 0,
    hasProjectRoute: projectRoute !== null,
    workspaceBusy: checkoutSwitchPending || workspaceMoving,
    preparingAttachment: preparingImage || pickingFile,
    managedFolderUnavailable,
    creationPending: desktopCommandPending,
  })
  const composerReadOnly =
    composerInert || managedFolderUnavailable || (!composerGate.editable && !agentJumpMoving && !completionBlocked)
  useEffect(() => {
    if (
      !isActivePane ||
      !activeSessionId ||
      composerReadOnly ||
      composerFocusRequest === undefined ||
      handledComposerFocusRequestRef.current === composerFocusRequest ||
      !composerRef.current
    ) {
      return
    }
    // Focusing a read-only contentEditable does not establish a text caret when
    // editing becomes available. Keep the request pending until it can.
    composerRef.current.focus()
    handledComposerFocusRequestRef.current = composerFocusRequest
  }, [activeSessionId, composerFocusRequest, composerReadOnly, isActivePane])
  // A named session is addressed by its own name (PEER-SESSIONS §6): the user
  // is talking to Bear, not to "Cat Code" in general, and the name is what its
  // peers use for it too. A row with no name (one that predates the field and
  // has not been spawned since) keeps the original prompt verbatim. The
  // connection copy is untouched either way.
  const composerPlaceholder = workspaceMoving ? composerPromptPlaceholder(activeDescriptor?.name ?? null) : managedFolderUnavailable
    ? 'Recreate the chat folder to continue'
    : composerGate.editable
      ? composerPromptPlaceholder(activeDescriptor?.name ?? null)
      : 'Connecting…'
  // The name carries the peer colour; the connection copy has no name in it.
  const composerPlaceholderName = (composerGate.editable || workspaceMoving) && !managedFolderUnavailable
    ? composerPlaceholderParts(activeDescriptor?.name ?? null)
    : null
  const paused = permissionQueue.length > 0
  // Slice-cached: stable ref while the session's rows are unchanged, so both
  // `deriveActivity` and the token estimate share one projection.
  const questionSourceRows = selectNestedTranscriptRows(transcript, activeSessionId)
  const nestedRows = useMemo(() => projectQuestionLifecycles(questionSourceRows, pendingQuestions), [questionSourceRows, pendingQuestions])
  const paneFileRows = selectNestedTranscriptRows(transcript, activeSessionId, true)
  const paneFileSession = activeSessionId ? transcript.sessions[activeSessionId] : undefined
  // Projection can hide rows or join tool results, while the stored list keeps
  // the same relative arrival order for all edit and write cards.
  const paneFileOrder = useMemo(() => paneFileSession?.rows.map(row => row.id), [paneFileSession?.rows])
  const selectFileScopes = useMemo(createTranscriptFileScopesSelector, [])
  const fileScopes = useMemo(
    () => selectFileScopes(paneFileRows, activeDescriptor?.contextTransitions),
    [selectFileScopes, paneFileRows, activeDescriptor?.contextTransitions],
  )
  const nextFileCards = useMemo(() => latestPaneFileCards(paneFileRows, activeDescriptor?.cwd ?? null, paneFileOrder, fileScopes), [paneFileRows, activeDescriptor?.cwd, paneFileOrder, fileScopes])
  // Every tool card reads this through context, past its memo. A streamed delta must not change its identity.
  const latestFileCardsRef = useRef(nextFileCards)
  if (!sameFileCards(latestFileCardsRef.current, nextFileCards)) latestFileCardsRef.current = nextFileCards
  const latestFileCards = latestFileCardsRef.current
  const workspaceBranch = useWorkspaceBranch(
    activeSessionId !== null && activeDescriptor !== undefined && !isManagedChat && nestedRows.length > 0 && !activeDescriptor.moving,
    readBranch,
    branch,
  )
  const [dockCollapsed, setDockCollapsed] = useSubagentDockCollapsedPreference()
  const { dock, clearFinished, setDetailsVisible } = useSubagentDock(activeSessionId, activeDescriptor?.engineSessionId ?? null, {
    workers, tasks: tasksSnapshot, transcriptRows: nestedRows, flatTranscriptRows: paneFileSession?.rows, leases, parentModel: model,
  })
  const [revealAgent, setRevealAgent] = useState<AgentRevealRequest | null>(null)
  const [revealOutlineRow, setRevealOutlineRow] = useState<{ key: string; sequence: number } | null>(null)
  const openDockWorker = (row: SubagentDockRow) => {
    if (row.toolUseId) {
      setRevealOutlineRow(null)
      focusedScrollRef.current?.release()
      applyAtBottom(false)
      setRevealAgent(previous => ({ toolUseId: row.toolUseId!, sequence: (previous?.sequence ?? 0) + 1 }))
      if (selectParentSubagentBranches(nestedRows).get(row.toolUseId)?.kind !== 'tool-use' &&
          !historyLoadEarlierUnavailable && activeSessionId && transcript.sessions[activeSessionId]?.historyTruncated) onLoadEarlierHistory?.()
    } else onOpenTasks?.(row.agentId, true)
  }
  const historyIncomplete = activeSessionId !== null &&
    transcript.sessions[activeSessionId]?.historyTruncated === true
  const autoRecoverHistory = !preview && activeConnection.status === 'ready' &&
    activeDescriptor?.moving !== true &&
    onLoadEarlierHistory !== undefined
  const hideHistoryBoundary = autoRecoverHistory && !historyLoadEarlierUnavailable && !historyLoadEarlierFailure &&
    (!historyLoadEarlierAttempted || historyLoadEarlierPending)
  // App retains the attempt across pane unmounts. Claim locally as well because
  // StrictMode can run this effect twice before App commits the pending state.
  const autoHistoryClaimRef = useRef<SessionId | null>(null)
  useEffect(() => {
    if (historyLoadEarlierAttempted || historyLoadEarlierPending || !historyIncomplete) {
      autoHistoryClaimRef.current = null
      return
    }
    if (!autoRecoverHistory || historyLoadEarlierUnavailable || historyLoadEarlierFailure ||
        autoHistoryClaimRef.current === activeSessionId) return
    autoHistoryClaimRef.current = activeSessionId
    onLoadEarlierHistory?.()
  }, [autoRecoverHistory, historyIncomplete, historyLoadEarlierAttempted,
    historyLoadEarlierPending, historyLoadEarlierFailure, historyLoadEarlierUnavailable, activeSessionId, onLoadEarlierHistory])
  // Compaction is the one activity the rows cannot report: it runs between
  // turns of the loop and mints nothing until its boundary lands at the end.
  const compacting = selectIsCompacting(transcript, activeSessionId)
  const activity = jumpHeld && jumpMove?.phase === 'moving'
    ? { verb: 'Moving', target: null }
    : jumpHeld && !generating
      ? { verb: 'Working', target: null }
      : deriveActivity(nestedRows, compacting)
  const focusedScrollState = useMemo(() => {
    if (!focusedMode) return { generating: false, userRowId: null, answerRowId: null }
    let userRowId: string | null = null
    let userFrameId: string | null = null
    let answerRowId: string | null = null
    let lastText: string | null = null
    let phaseAnswer: string | null = null
    for (const row of nestedRows) {
      if ((row.kind === 'user-text' || row.kind === 'user-image' || row.kind === 'question-reply') && !row.isHidden) {
        if (row.frameId === userFrameId) continue
        userFrameId = row.frameId
        userRowId = row.id
        answerRowId = null
        lastText = null
        phaseAnswer = null
      } else if (row.kind === 'assistant-text') {
        if (row.phase === 'final_answer') phaseAnswer ??= row.id
        lastText = row.phase === 'commentary' ? null : row.id
      } else if (row.kind === 'tool-use') lastText = null
      else if (row.kind === 'result') {
        answerRowId = row.subtype === 'success' && !row.isError && row.errors.length === 0 ? phaseAnswer ?? lastText : null
      }
    }
    return { generating, userRowId, answerRowId }
  }, [focusedMode, nestedRows, generating])
  // Same slice-cached projection `deriveActivity` reads, so the plan cannot
  // disagree with the verb beside it (`todoPlan.ts`).
  const todoPlan = selectTodoPlan(nestedRows)
  // Which worker cards may offer Background: the live snapshot's subagents that
  // are NOT already backgrounded. `subagents` is the only list carrying a
  // foreground worker at all — `items` filters it out — which is why the verb is
  // keyed by `toolUseId` (`TaskBackgroundOneMessage`). Null when there is nothing
  // to offer, so a settled transcript re-renders no control and every card keeps
  // the geometry it has today.
  const subagents = tasksSnapshot?.subagents
  const agentBackground = useMemo<AgentBackgroundControl | null>(() => {
    if (!onBackgroundSubagent || !subagents) return null
    const backgroundable = new Set(
      subagents.filter(item => !item.isBackgrounded).map(item => item.toolUseId),
    )
    return backgroundable.size === 0
      ? null
      : { backgroundable, onBackground: onBackgroundSubagent }
  }, [onBackgroundSubagent, subagents])
  // The scroll memory anchors on row IDENTITY, so nothing here names the head
  // of the list any more: rows recovered above the reader renumber every row
  // below them, and an index-based anchor would have been discarded at exactly
  // the moment the reader asked to read further back
  // (`docs/migration/decisions/HISTORY-LOAD-EARLIER.md` B5). The identity is
  // published on each row wrapper by `TranscriptView` and read back off the DOM,
  // which is also what lets it survive the grouping passes the pane applies
  // (delegate groups, reasoning runs, tool runs) without this file knowing them.

  // IS-C (M5) — the restore affordance phase for TranscriptView. A preview pane
  // reads as "restored" (pulsing "resuming" once engaged); a no-cache restore
  // that is spawning with nothing to show yet gets the skeleton instead of an
  // empty WelcomeScreen (report F4). `engineSessionId != null` on a connecting
  // pane means a real transcript is being resumed (host.ts:342,642) — a fresh
  // `New session` has a null engineSessionId until ready, so it still Welcomes.
  const restoreConnecting =
    activeConnection.status === 'connecting' ||
    activeConnection.status === 'starting'
  const restorePhase: RestorePhase | null = preview
    ? previewEngaged
      ? 'resuming'
      : 'preview'
    : restoreConnecting && activeDescriptor?.moving !== true &&
        activeDescriptor?.engineSessionId != null &&
        nestedRows.length === 0
      ? 'connecting'
      : null

  // ── Send-message motion (docs/design-html/2026-09-28-send-message-motion.html) ──
  //
  // Behavior 1 (composer lift, every immediate send): `composerGhost` is the
  // pre-clear draft, held over the field (`fieldWrapRef`) until it fades — or,
  // on an empty chat's first send, stays static until the flight or the
  // fallback timeout takes it. `placeholderHeld` covers both cases the same
  // way; `arrowFading`/`stopArriving` are the send-glyph half, tied to the
  // turn actually going live rather than the optimistic clear (CC-16: the
  // engine may take a moment to echo — see `WELCOME_FLIGHT_ECHO_TIMEOUT_MS`).
  const fieldWrapRef = useRef<HTMLDivElement>(null)
  const composerGhostRef = useRef<HTMLDivElement>(null)
  const [composerGhost, setComposerGhost] = useState<ComposerGhostSnapshot | null>(null)
  const [composerGhostLifting, setComposerGhostLifting] = useState(false)
  const [placeholderHeld, setPlaceholderHeld] = useState(false)
  const [arrowFading, setArrowFading] = useState(false)
  const [stopArriving, setStopArriving] = useState(false)
  const liftAwaitingTurnRef = useRef(false)
  const wasGeneratingForLiftRef = useRef(generating)
  const placeholderRevealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Behavior 3 (Welcome flight, first send in an empty chat): `welcomeSendRef`
  // holds the ghost for the pending send between submit and either the echo or
  // the fallback bound; `welcomePhase` drives `TranscriptView`'s
  // `welcomeExiting` (Welcome stays mounted, exiting, for one more render once
  // the row lands) and gates the ghost's static-vs-lifting look above.
  const transcriptColumnRef = useRef<HTMLDivElement>(null)
  const welcomeSendRef = useRef<{ ghost: ComposerGhostSnapshot; fellBack: boolean } | null>(null)
  const welcomeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const welcomeExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [welcomePhase, setWelcomePhase] = useState<'idle' | 'pending' | 'exiting'>('idle')
  const [flight, setFlight] = useState<{
    html: string
    toTopPx: number
    toLeftPx: number
    toWidthPx: number
    transform: ReturnType<typeof computeFlightTransform>
    background: string
    borderColor: string
  } | null>(null)
  const flightElRef = useRef<HTMLDivElement>(null)
  const flightLandingBubbleRef = useRef<HTMLElement | null>(null)
  // Behavior 2 (in-chat slide): tracks the previous last row's identity, purely
  // to detect a FRESH one landing; the slide itself measures the scroller, not
  // this row (see `playTranscriptColumnSlide`'s header).
  const lastRowTrackRef = useRef<{ id: string; kind: string } | undefined>(undefined)
  const rowCountTrackRef = useRef<number | undefined>(undefined)
  const pendingTurnSlideRef = useRef<{
    scrollTopBefore: number
    cancel?: () => void
  } | null>(null)
  // The activity row mounts when the turn goes live, before the engine echoes
  // the user row. Its entrance must start on that mount, not on the echo.
  const activityEntrance = useEntranceOnChange(
    activityRunning,
    activityRunning && liftAwaitingTurnRef.current && nestedRows.length > 0 &&
      atBottomRef.current && restorePhase === null && !historyLoadEarlierPending &&
      !prefersReducedMotion(),
    'animate-arrive',
  )

  const clearWelcomeTimeout = (): void => {
    if (welcomeTimeoutRef.current !== null) {
      clearTimeout(welcomeTimeoutRef.current)
      welcomeTimeoutRef.current = null
    }
  }
  const clearPlaceholderRevealTimer = (): void => {
    if (placeholderRevealTimerRef.current !== null) {
      clearTimeout(placeholderRevealTimerRef.current)
      placeholderRevealTimerRef.current = null
    }
  }
  const revealPlaceholderAfterHold = (): void => {
    clearPlaceholderRevealTimer()
    placeholderRevealTimerRef.current = setTimeout(() => {
      placeholderRevealTimerRef.current = null
      setPlaceholderHeld(false)
    }, COMPOSER_LIFT_HOLD_MS)
  }
  // The ordinary composer lift (behavior 1), and the empty-chat fallback
  // (behavior 3's own spec: a held/cold-spawn send, or an echo that never
  // showed up within the bound, "use the plain lift from (1) instead").
  const beginComposerLift = (ghost: ComposerGhostSnapshot): void => {
    setComposerGhost(ghost)
    setComposerGhostLifting(true)
    setPlaceholderHeld(true)
    revealPlaceholderAfterHold()
  }
  const beginWelcomeFlight = (ghost: ComposerGhostSnapshot): void => {
    const scroller = transcriptScrollRef.current
    const bubble = scroller?.querySelector<HTMLElement>('[data-user-bubble]') ?? null
    if (!bubble) {
      // Never draw a bubble the engine has not echoed: fall back rather than
      // guess at a destination.
      beginComposerLift(ghost)
      return
    }
    const fromRect = composerGhostRef.current?.getBoundingClientRect() ?? null
    if (!fromRect) {
      beginComposerLift(ghost)
      return
    }
    const toRect = bubble.getBoundingClientRect()
    const settled = getComputedStyle(bubble)
    setComposerGhost(null)
    setFlight({
      // The flight clones the LANDED bubble, not the draft ghost: it is
      // positioned at the bubble's own resting rect the whole time (matching
      // `--send-flight-*` below), and the WAAPI transform below is what makes
      // it APPEAR to originate from the draft's position and font size.
      // Cloning the ghost's markup instead would show 15px field text where
      // the transcript's own 14px bubble markdown belongs.
      html: bubble.innerHTML,
      toTopPx: toRect.top,
      toLeftPx: toRect.left,
      toWidthPx: toRect.width,
      transform: computeFlightTransform(fromRect, toRect),
      background: settled.backgroundColor,
      borderColor: settled.borderTopColor,
    })
    bubble.classList.add('invisible')
    flightLandingBubbleRef.current = bubble
    setWelcomePhase('exiting')
  }

  // Behavior 1 + the Welcome-empty-chat carve-out (behavior 3's own fallback):
  // captured on submit, before anything clears, because React's own state
  // update for the clear has not painted yet either way — order here is just
  // for readability, not correctness.
  const beginSendMotion = (): void => {
    if (prefersReducedMotion()) return
    if (!focusedMode && nestedRows.length > 0 && atBottomRef.current && restorePhase === null &&
      !historyLoadEarlierPending && transcriptScrollRef.current) {
      pendingTurnSlideRef.current = {
        scrollTopBefore: transcriptScrollRef.current.scrollTop,
      }
    }
    const ghost = captureComposerGhost(composerRef.current?.element ?? null, fieldWrapRef.current)
    const emptyChat = nestedRows.length === 0
    liftAwaitingTurnRef.current = true
    setArrowFading(true)
    if (!ghost) return
    if (!emptyChat || focusedMode) {
      beginComposerLift(ghost)
      return
    }
    // Behavior 3: hold the draft in place and wait for the echo (or the
    // fallback bound) instead of the ordinary 120ms lift.
    welcomeSendRef.current = { ghost, fellBack: false }
    setComposerGhost(ghost)
    setComposerGhostLifting(false)
    setPlaceholderHeld(true)
    setWelcomePhase('pending')
    clearWelcomeTimeout()
    welcomeTimeoutRef.current = setTimeout(() => {
      welcomeTimeoutRef.current = null
      const pending = welcomeSendRef.current
      if (!pending || pending.fellBack) return
      pending.fellBack = true
      beginComposerLift(pending.ghost)
    }, WELCOME_FLIGHT_ECHO_TIMEOUT_MS)
  }
  /** The same carve-out for a HELD (cold-spawn "Queued") send: `planSessionSubmit`
   * never clears the draft through the immediate path, but the Welcome screen
   * still needs to exit once the parked prompt drains and its row eventually
   * lands, so this still opens the 'pending' wait — just pre-fallen-back, since
   * there is no engine yet to echo anything. */
  const beginHeldSendMotion = (): void => {
    if (prefersReducedMotion() || nestedRows.length > 0) return
    const ghost = captureComposerGhost(composerRef.current?.element ?? null, fieldWrapRef.current)
    if (!ghost) return
    welcomeSendRef.current = { ghost, fellBack: true }
    setWelcomePhase('pending')
    beginComposerLift(ghost)
  }

  // Sync the ghost's captured geometry onto the DOM through a ref (no inline
  // style): `--composer-ghost-top`/`--composer-ghost-width` in `theme.css`.
  useLayoutEffect(() => {
    const el = composerGhostRef.current
    if (!el || !composerGhost) return
    el.style.setProperty('--composer-ghost-top', `${composerGhost.topPx}px`)
    el.style.setProperty('--composer-ghost-width', `${composerGhost.widthPx}px`)
  }, [composerGhost])

  // The Stop glyph's `animate-arrive` (behavior 1) fires once, on the turn
  // actually going live after an eligible send — never merely because
  // `generating` is true, or every mid-turn re-render would replay it. Reset
  // on the matching turn END so a later, unrelated send starts clean.
  useLayoutEffect(() => {
    if (!wasGeneratingForLiftRef.current && generating && liftAwaitingTurnRef.current) {
      liftAwaitingTurnRef.current = false
      setStopArriving(true)
    }
    if (!wasGeneratingForLiftRef.current && generating && pendingTurnSlideRef.current) {
      const pending = pendingTurnSlideRef.current
      const scroller = transcriptScrollRef.current
      const column = transcriptColumnRef.current
      if (scroller && column) {
        pending.cancel = afterNextScrollCorrection(scroller, () => {
          if (pendingTurnSlideRef.current !== pending) return
          pendingTurnSlideRef.current = null
          const delta = scroller.scrollTop - pending.scrollTopBefore
          if (delta > 0) playTranscriptColumnSlide(column, delta)
        })
      }
    }
    if (wasGeneratingForLiftRef.current && !generating) {
      setArrowFading(false)
      setStopArriving(false)
      pendingTurnSlideRef.current?.cancel?.()
      pendingTurnSlideRef.current = null
    }
    wasGeneratingForLiftRef.current = generating
  }, [generating])

  // Safety net for the rare synchronous submit failure (`getBridge().submit`
  // throwing before the draft retires): this predicts the send outcome from
  // `composerGate` BEFORE calling `submit`, so a refusal that leaves the draft
  // in place must not leave the send glyph faded forever. Any non-empty draft
  // means no lift is in flight.
  useLayoutEffect(() => {
    if (prompt.length === 0) return
    liftAwaitingTurnRef.current = false
    setArrowFading(false)
    pendingTurnSlideRef.current?.cancel?.()
    pendingTurnSlideRef.current = null
  }, [prompt])

  // The row-landing detector for behaviors 2 and 3: fires at most once per
  // fresh LAST row, so a re-render that changes nothing about the rows (a
  // keystroke, another session's frame) never re-evaluates this.
  useLayoutEffect(() => {
    const previousCount = rowCountTrackRef.current
    const previousLast = lastRowTrackRef.current
    const currentLast = nestedRows.length > 0 ? nestedRows[nestedRows.length - 1] : undefined
    rowCountTrackRef.current = nestedRows.length
    lastRowTrackRef.current = currentLast ? { id: currentLast.id, kind: currentLast.kind } : undefined
    // Never on first mount / a tab-pane remount: there is no PREVIOUS commit to
    // compare against yet.
    if (previousCount === undefined) return

    if (previousCount === 0 && nestedRows.length > 0) {
      const pending = welcomeSendRef.current
      if (pending && currentLast?.kind === 'user-text') {
        clearWelcomeTimeout()
        welcomeSendRef.current = null
        if (pending.fellBack) {
          // No flight to outlast it: unmount `WelcomeScreen` once its own
          // `animate-welcome-exit` (`--motion-panel`) has had time to finish.
          setWelcomePhase('exiting')
          welcomeExitTimerRef.current = setTimeout(() => {
            welcomeExitTimerRef.current = null
            setWelcomePhase('idle')
          }, WELCOME_EXIT_FALLBACK_MS)
        } else {
          beginWelcomeFlight(pending.ghost)
        }
      }
      return
    }

    if (
      previousLast && currentLast && currentLast.id !== previousLast.id &&
      currentLast.kind === 'user-text' && !focusedMode &&
      generating && atBottomRef.current &&
      restorePhase === null && !historyLoadEarlierPending &&
      !prefersReducedMotion()
    ) {
      const scroller = transcriptScrollRef.current
      const column = transcriptColumnRef.current
      if (!scroller || !column) return
      const pending = pendingTurnSlideRef.current
      pending?.cancel?.()
      pendingTurnSlideRef.current = null
      const scrollTopBefore = pending?.scrollTopBefore ?? scroller.scrollTop
      afterNextScrollCorrection(scroller, () => {
        const delta = scroller.scrollTop - scrollTopBefore
        if (delta > 0) playTranscriptColumnSlide(column, delta)
      })
    }
  }, [nestedRows, generating, restorePhase, historyLoadEarlierPending])

  // Plays the Welcome→bubble flight once its destination rect is committed to
  // state (`beginWelcomeFlight`); the Web Animations API bypasses CSS, so
  // reduced motion is re-checked here (already excluded above, but this path
  // can also be entered — bounded — from the send moment, before that gate).
  useLayoutEffect(() => {
    if (!flight) return
    const el = flightElRef.current
    if (!el) return
    el.style.setProperty('--send-flight-top', `${flight.toTopPx}px`)
    el.style.setProperty('--send-flight-left', `${flight.toLeftPx}px`)
    el.style.setProperty('--send-flight-width', `${flight.toWidthPx}px`)
    const landOnBubble = (): void => {
      flightLandingBubbleRef.current?.classList.remove('invisible')
      flightLandingBubbleRef.current = null
      setFlight(null)
      setWelcomePhase('idle')
    }
    if (prefersReducedMotion()) {
      landOnBubble()
      return
    }
    let cancelled = false
    const animation = playFlight(el, flight.transform, flight.background, flight.borderColor)
    animation.finished.catch(() => {}).finally(() => {
      if (!cancelled) landOnBubble()
    })
    return () => {
      cancelled = true
    }
    // `flight` is an object literal rebuilt per send; comparing its identity is
    // exactly the "a new flight started" signal this effect wants.
  }, [flight])

  // Tear down any pending timer/flight if the pane unbinds mid-motion (a tab
  // switch away, or the session itself closing).
  useEffect(() => {
    return () => {
      clearWelcomeTimeout()
      clearPlaceholderRevealTimer()
      pendingTurnSlideRef.current?.cancel?.()
      pendingTurnSlideRef.current = null
      if (welcomeExitTimerRef.current !== null) clearTimeout(welcomeExitTimerRef.current)
    }
  }, [])

  // Stop → the real `app.abort` boundary. The requestId is a message envelope
  // (the sidecar aborts the current turn regardless — `sidecarServer.ts:642`),
  // so a fresh id is correct; no engine-minted turn id is needed.
  //
  // Bug fix — Stop must cancel a queued prompt along with the turn it
  // interrupts, not leave it for the CC-16 drain (`App.tsx`) to fire as a
  // fresh turn: the abort's `turn.status(activeTurn:false)` re-enables input
  // on a connection snapshot indistinguishable from a natural turn end. This
  // session is `generating` for Stop to even be reachable, so a prompt parked
  // here was queued because of THIS turn; releasing it synchronously, before
  // the abort round-trip can produce that frame, is enough (see
  // `shouldReleasePendingSubmitOnStop` in `composerState.ts`).
  const stopTurn = (): void => {
    if (!activeSessionId) return
    if (routeCancellable) {
      onProjectRouteChoice?.('cancel')
      if (!generating) return
    }
    if (!generating) return
    if (shouldReleasePendingSubmitOnStop(pendingSubmit)) {
      releasePendingSubmit()
    }
    try {
      getBridge().abort(activeSessionId, `abort-${Date.now()}`, 'user-stop')
      setStopError(null)
    } catch (error) {
      setStopError(errorMessage(error))
    }
  }
  const forceQueuedPrompt = (): void => {
    const promptId = queuedPrompts[0]?.id
    if (!activeSessionId || !promptId) return
    try {
      getBridge().forcePrompt(activeSessionId, {
        type: 'prompt.force',
        requestId: newRequestId(),
        promptId,
      })
      setStopError(null)
    } catch (error) {
      setStopError(errorMessage(error))
    }
  }

  // Instant placement when the pane binds to a session (prototype: no slow crawl
  // on open). A session this window has already shown opens where its reader
  // left off; one that was left following the end opens at the end, including
  // whatever streamed in meanwhile, and live-turn content then follows the
  // bottom while stuck. `transcriptScrollMemory` explains why the place is a row
  // and not a pixel offset.
  useEffect(() => {
    const el = transcriptScrollRef.current
    if (!el) return
    const restored = restoreTranscriptScroll(el, { anchor: scrollAnchor })
    previousScrollTopRef.current = el.scrollTop
    applyAtBottom(restored.kind === 'bottom')
    // Read at bind only: the pane is remounted per session (`App` keys the
    // shown pane by session id), so a later anchor is this pane reporting
    // its own position, not a new place to jump to.
  }, [activeSessionId])

  useEffect(() => {
    const el = transcriptScrollRef.current
    if (!el || !focusedMode) return
    const controller = createFocusedTranscriptScroll(el, {
      initialFollowing: atBottomRef.current,
      onFollowingChange: applyAtBottom,
    })
    focusedScrollRef.current = controller
    controller.update(focusedScrollState)
    return () => {
      controller.dispose()
      focusedScrollRef.current = null
    }
  }, [focusedMode, activeSessionId])
  useLayoutEffect(() => {
    focusedScrollRef.current?.update(focusedScrollState)
  }, [focusedScrollState])

  // The pane's stick-to-bottom owner. A restored transcript binds with every
  // off-window body still an estimate, and a streaming one commits with an
  // estimate for the body being written, so the height worth following changes
  // AFTER the commit that rendered it. The row count below cannot see that
  // change; the bodies that cause it report it to the pane, and the pane re-pins
  // from the same signal. Both paths are needed: rows that carry no measured
  // body still only move the height at commit time.
  useEffect(() => {
    const el = transcriptScrollRef.current
    if (!el || focusedMode) return
    const releaseBottomLock = observePaneBottomLock(el, () => atBottomRef.current, scrollTop => {
      previousScrollTopRef.current = scrollTop
    })
    let contentHeight = el.scrollHeight
    let viewportHeight = el.clientHeight
    const releaseGeometry = observePaneScroll(el, () => {
      const nextContentHeight = el.scrollHeight
      const nextViewportHeight = el.clientHeight
      if (nextViewportHeight === 0) return
      if (nextContentHeight === contentHeight && nextViewportHeight === viewportHeight) return
      contentHeight = nextContentHeight
      viewportHeight = nextViewportHeight
      // A shrink can reach the end without a scroll event. Only geometry changes
      // may reacquire here, so a one-pixel upward scroll still releases follow.
      const reachedBottom = contentHeight - el.scrollTop - viewportHeight <= 1
      if (!atBottomRef.current && reachedBottom) {
        previousScrollTopRef.current = el.scrollTop
      }
      applyAtBottom(atBottomRef.current || reachedBottom)
    })
    return () => {
      releaseGeometry()
      releaseBottomLock()
    }
  }, [focusedMode])

  // Unbinding is the one moment the anchor is READ, so a capture still waiting
  // on a frame has to happen first, or the last stretch of a drag is the part
  // that gets forgotten. A LAYOUT effect for the reason the scroll handler
  // measures at all: React removes a deleted subtree's nodes after running this
  // cleanup, so the rows are still there to measure here, and gone by the time
  // a passive cleanup or the frame itself would have run.
  useLayoutEffect(() => {
    const pump = scrollCapturePump()
    return () => {
      pump.flush()
    }
  }, [activeSessionId])
  // P4-24: context-window fullness for the composer donut. The prototype's
  // ContextChip is always on (`Surfaces.jsx:471-473`), so `selectContextUsage`
  // always returns — real result-frame usage once a turn provides it, a 0% gauge
  // before then (never hidden).
  //
  // The DENOMINATOR before that first turn is the run-controls snapshot's
  // engine-resolved window for the current model, so a fresh session already
  // reads this model's real window instead of a flat 200k. Depending on the
  // number rather than the snapshot object keeps the memo from re-running on
  // every unrelated re-broadcast.
  // The live snapshot leads and the retained one is the FALLBACK, rather than
  // the other way round: a caller that passes `runControls` without the retained
  // prop must still get its denominator, or the donut silently drops to the flat
  // 200k default. (It did — a pre-existing test caught exactly that.) The
  // retained value then covers the case the live one cannot: a session whose
  // engine went away keeps its real window instead of having the percentage move
  // under a transcript that has not changed.
  const runControlsContextWindow =
    runControls?.model.contextWindow ?? contextWindow ?? null
  const liveContextUsage = useMemo(
    () => selectContextUsage(activeLog.messages, model, runControlsContextWindow),
    [activeLog.messages, model, runControlsContextWindow],
  )
  /*
   * The rail answers from whatever source still knows, in this order.
   *
   * A PREVIEWED session never had a sidecar in this window, so its facts come
   * from its own cached traffic (`previewRunFacts`). A session that HAD one and
   * lost it — disconnected, parked, crashed — keeps reporting from the last
   * snapshot its engine sent (the `model`/`reasoningEffort`/`lastPermissionMode`
   * props, sourced from the display selectors). Only where no source says
   * anything does a face render nothing, which is the same rule the live rail
   * follows before its first snapshot lands.
   *
   * What none of them do is turn a face into a CONTROL. That is `runControls` /
   * `permissionContext`, which do not outlive the process, so each face falls
   * back to its read-only form rather than offering a picker with no engine
   * behind it.
   */
  const railModel = preview ? (previewRunFacts?.model ?? null) : model
  // The cache stores only the id, so a PREVIEW has no label to show and falls
  // back to the id exactly as before. A detached live session does have one.
  const railModelLabel = preview ? null : modelLabel
  const railEffort = preview ? (previewRunFacts?.effort ?? null) : reasoningEffort
  const railPermissionMode = preview
    ? (previewRunFacts?.permissionMode ?? null)
    : lastPermissionMode
  const contextUsage = preview
    ? (previewRunFacts?.contextUsage ?? null)
    : liveContextUsage
  // Dev-only raw-frame inspector (not a shipped surface, not in the Chat.jsx
  // design): hidden even in dev UNLESS a developer opts in via
  // `localStorage['catcode:devPanels'] = '1'`, so a normal dev run shows the
  // clean composer surface.
  const showRawEvents =
    import.meta.env.DEV &&
    (() => {
      try {
        return globalThis.localStorage?.getItem('catcode:devPanels') === '1'
      } catch {
        return false
      }
    })()
  // `atBottom` stays in the deps so a reader who reaches the end gets one
  // immediate write in addition to the observer's next geometry frame.
  useEffect(() => {
    const el = transcriptScrollRef.current
    if (!el || focusedMode || !atBottomRef.current) return
    el.scrollTop = el.scrollHeight
    previousScrollTopRef.current = el.scrollTop
  }, [atBottom, focusedMode])

  const onTranscriptScroll = (): void => {
    const el = transcriptScrollRef.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    const nextAtBottom = focusedMode ? focusedScrollRef.current?.isFollowing() ?? atBottomRef.current : selectPaneFollowIntent({
      following: atBottomRef.current,
      previousScrollTop: previousScrollTopRef.current,
      scrollTop: el.scrollTop,
      gap,
    })
    previousScrollTopRef.current = el.scrollTop
    applyAtBottom(nextAtBottom)
    // Measured from a scroll event rather than at unmount, because a pane's DOM
    // is already gone by the time its ordinary cleanup runs — but COALESCED to
    // one measurement per frame (`createTranscriptScrollCapturePump` states the
    // cost it is dropping). Nothing reads the anchor between frames, so of the
    // several events a single dragged frame delivers only the last one is real.
    if (!activeSessionId || !onScrollAnchorChange) return
    const report = onScrollAnchorChange
    scrollCapturePump().request(() => {
      // A frame that survived past the rows measures a detached box, which is
      // zeros: the previously reported position, at most a frame old, is the
      // truer answer.
      if (!el.isConnected) return
      report(
        captureTranscriptScrollAnchor(el, { atBottom: nextAtBottom }),
      )
    })
  }
  const jumpToBottom = (): void => {
    const el = transcriptScrollRef.current
    if (!el) return
    if (focusedMode && focusedScrollRef.current) {
      focusedScrollRef.current.resume()
      return
    }
    el.scrollTo({ top: el.scrollHeight, behavior: 'instant' })
    previousScrollTopRef.current = el.scrollTop
    applyAtBottom(true)
  }

  // A large paste collapses to a pill (App holds the full text aside and inserts
  // the `[Pasted text #N]` token); a small one is inserted as literal text. Both
  // land at the caret, replacing whatever the paste selected.
  //
  // The default is ALWAYS prevented, unlike the textarea version that let small
  // pastes through: the browser's own paste into a contentEditable carries the
  // clipboard's rich HTML (and images) into the field, and the draft is a plain
  // string. An empty text/plain payload therefore inserts nothing rather than
  // dropping foreign markup in.
  const handlePaste = (event: ReactClipboardEvent<HTMLFormElement>): void => {
    const composer = composerRef.current
    const target = event.target
    if (
      !composer?.element ||
      !(target instanceof Node) ||
      !composer.element.contains(target)
    ) {
      return
    }
    event.preventDefault()
    const files = Array.from(event.clipboardData.files)
    const image = files.find(file =>
      ACCEPTED_IMAGE_TYPES.some(type => type === file.type),
    )
    if (image) {
      void attachImage(image)
      return
    }
    const unsupportedImage = files.find(file => file.type.startsWith('image/'))
    if (unsupportedImage) {
      void attachImage(unsupportedImage)
      return
    }
    const text = event.clipboardData.getData('text')
    if (!text) return
    const start = composer.selectionStart
    const end = composer.selectionEnd
    pendingCaretRef.current = { base: end, prevLength: prompt.length }
    setHistoryNav(EMPTY_HISTORY_NAV)
    composer.prepareEdit()
    if (shouldCollapsePaste(text, estimateComposerCharsPerRow(composer.element))) {
      onPaste(text, start, end)
      return
    }
    setPrompt(prompt.slice(0, start) + text + prompt.slice(end))
  }

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    // IME guard: a composition-commit Enter/arrow must never submit, recall, or
    // drive a picker — it belongs to the input method (parity `Chat.jsx:716`).
    if (isComposingRef.current || event.nativeEvent.isComposing) return
    // Feature #4 — keydowns bubbling from the composer action bar (a focused chip
    // face) are owned by that toolbar's own handler; never treat them as textarea
    // input here (Enter on a face must not submit, Backspace must not edit the
    // draft, ↑/↓ must not recall). This form handler is composer-field-only.
    if (event.target !== composerRef.current?.element) return
    if (
      event.key === 'Enter' &&
      desktopCommand &&
      !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
    ) {
      event.preventDefault()
      event.currentTarget.requestSubmit()
      return
    }
    if (
      event.key === 'Enter' &&
      desktopCommand &&
      (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey)
    ) {
      const el = composerRef.current
      if (!el) return
      event.preventDefault()
      const start = el.selectionStart
      const end = el.selectionEnd
      pendingCaretRef.current = { base: end, prevLength: prompt.length }
      el.prepareEdit()
      setPrompt(`${prompt.slice(0, start)}\n${prompt.slice(end)}`)
      return
    }
    if (slashOpen) {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault()
          setSlashActiveIndex(index =>
            nextSlashIndex(index, slashMatches.length, 1),
          )
          return
        case 'ArrowUp':
          event.preventDefault()
          setSlashActiveIndex(index =>
            nextSlashIndex(index, slashMatches.length, -1),
          )
          return
        case 'Enter':
        case 'Tab':
          // Enter completes the command instead of submitting the form; Tab is
          // the usual typeahead-accept key. Both keep the draft in the composer
          // so the user can add arguments before submitting.
          event.preventDefault()
          {
            const picked = slashMatches[slashIndex]
            // Enter runs available rail commands; fallback catalog entries
            // that cannot act still complete the draft, as Tab does.
            const rail = picked && event.key === 'Enter' && !inlineSlash
              ? parseDesktopRailCommand(`/${picked.name}`)
              : null
            if (rail && !composerSubmitBlocked && railCommands.includes(rail)) runRailCommand(rail)
            else if (picked) pickSlashCommand(picked.name)
          }
          return
        case 'Escape':
          event.preventDefault()
          setSlashDismissed(true)
          return
        default:
          return
      }
    }
    if (mentionOpen) {
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault()
          setMentionActiveIndex(index =>
            nextSlashIndex(index, mentionMatches.length, 1),
          )
          return
        case 'ArrowUp':
          event.preventDefault()
          setMentionActiveIndex(index =>
            nextSlashIndex(index, mentionMatches.length, -1),
          )
          return
        case 'Enter':
        case 'Tab':
          event.preventDefault()
          pickMention(mentionMatches[mentionIndex])
          return
        case 'Escape':
          event.preventDefault()
          setMentionDismissed(true)
          return
        default:
          return
      }
    }
    // No typeahead open — Escape interrupts an in-flight turn. It is the
    // keyboard path only: it is bound on this form, so it is unreachable once
    // focus leaves the composer, and a focused permission card consumes Escape
    // as its own dismiss. The always-visible mount is the send-slot Stop below.
    // Mirrors the TUI Ctrl+C/Esc cancel.
    if (event.key === 'Escape' && activeSessionId && getFilePaneSession(activeSessionId).open && getFilePaneSession(activeSessionId).visible === 'file') {
      event.preventDefault()
      closeFilePane(activeSessionId)
      return
    }
    if (event.key === 'Escape' && !workspaceSwitchPending && (generating || routeCancellable)) {
      event.preventDefault()
      stopTurn()
      return
    }
    // Feature #4, keyboard ENTRY POINT #1 — Tab hands focus from the textarea to
    // the composer action bar's first chip face (the bar is the next focusable
    // region). Shift+Tab keeps native behavior (returns to the previous focusable).
    if (event.key === 'Tab' && !event.shiftKey) {
      if (focusFirstComposerFace(actionBarRef.current)) event.preventDefault()
      return
    }
    // Enter submits; Shift/Alt/Meta+Enter insert a newline (the field does not
    // submit a form on Enter the way the old `<input>` did, so submit is driven
    // explicitly via the form's own `requestSubmit`). Parity: Shift+Enter and
    // Alt/Meta+Enter → newline (`src/hooks/useTextInput.ts:257-264`).
    //
    // The newline is written into the DRAFT rather than left to the browser.
    // Letting the default run was right for a textarea, but a contentEditable
    // answers a modified Enter by authoring block containers (`<div>`/`<p>`),
    // and the serializer emits a newline only for `<br>` — so the line break
    // would render once and then vanish from the draft. Shift+Enter usually
    // does produce a `<br>`; Alt/Meta+Enter is where it silently did not.
    if (event.key === 'Enter') {
      const el = composerRef.current
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
        if (!el) return
        event.preventDefault()
        const start = el.selectionStart
        const end = el.selectionEnd
        pendingCaretRef.current = { base: end, prevLength: prompt.length }
        el.prepareEdit()
        setPrompt(`${prompt.slice(0, start)}\n${prompt.slice(end)}`)
        return
      }
      event.preventDefault()
      if (projectRoute !== null) return
      event.currentTarget.requestSubmit()
      return
    }
    // Backspace immediately after a `[Pasted text #N]` token deletes the WHOLE
    // token in one keystroke. `contenteditable="false"` makes browsers mostly do
    // this already; keeping it explicit makes the DRAFT the single source of the
    // edit. A genuine 'edit' write, so the paste entry is pruned with it.
    if (event.key === 'Backspace') {
      const el = composerRef.current
      if (el && el.selectionStart === el.selectionEnd) {
        const range = pasteTokenBeforeCaret(prompt, el.selectionStart)
        if (range) {
          event.preventDefault()
          pendingCaretRef.current = {
            base: range.end,
            prevLength: prompt.length,
          }
          el.prepareEdit()
          setPrompt(prompt.slice(0, range.start) + prompt.slice(range.end))
          return
        }
      }
    }
    // ↑/↓ walk the submitted-prompt history for this session — but only at the
    // vertical edge of the draft; elsewhere the arrow moves the caret between
    // rows. `caretAtHistoryEdge` sees newlines and `composerCaretOnEdgeRow` sees
    // soft wrapping, so a draft on one row recalls exactly as it always has.
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const direction = event.key === 'ArrowUp' ? 'up' : 'down'
      const caret = composerRef.current?.selectionStart ?? prompt.length
      if (!caretAtHistoryEdge(prompt, caret, direction)) return
      const field = composerRef.current?.element
      if (field && !composerCaretOnEdgeRow(field, direction)) return
      // D1b, terminal parity — waiting messages come back before history does,
      // the way `↑` behaves in the terminal. The reasoning, and what CC-67's
      // rejection of this binding got right, is on `shouldRecallWaitingMessages`.
      // Same handler the button fires, so the two paths cannot drift.
      if (
        !workspaceSwitchPending &&
        shouldRecallWaitingMessages(
          direction,
          queuedPrompts.length,
          onRecallQueuedPrompts !== null,
        )
      ) {
        event.preventDefault()
        onRecallQueuedPrompts?.()
        return
      }
      const result = navigateHistory(history, historyNav, direction, prompt)
      if (result) {
        event.preventDefault()
        setHistoryNav(result.nav)
        // A recalled entry puts the caret at its END, ready to keep typing
        // (prototype `Chat.jsx:762` `setInputAtCaret(next, next.length)`). Base
        // = the old length, so the shift by the length delta lands on the new
        // one; the field rebuilds around a recalled draft and would otherwise
        // restore the caret to wherever it happened to sit.
        pendingCaretRef.current = {
          base: prompt.length,
          prevLength: prompt.length,
        }
        // history-nav: this draft swap must not prune the live paste held aside.
        composerRef.current?.prepareEdit()
        setPrompt(result.value, 'history-nav')
        return
      }
      // Feature #4, keyboard ENTRY POINT #2 — ArrowDown on an EMPTY draft with
      // nothing newer to recall (navigateHistory returned null) hands focus to the
      // action bar, honoring the operator's "down arrow" request. A non-empty draft
      // keeps its caret/recall behavior (handled above), untouched.
      if (direction === 'down' && prompt.length === 0) {
        if (focusFirstComposerFace(actionBarRef.current)) event.preventDefault()
      }
    }
  }

  return (
    /* Wrapped without re-indenting the pane below, the same way the composer
     * dock's own column wrapper is. */
    <InlineCommandProvider
      sessionId={activeSessionId}
      engineSessionId={activeSessionId ? transcript.sessions[activeSessionId]?.engineSessionId ?? null : null}
      snapshot={activeSessionId ? transcript.sessions[activeSessionId]?.inlineCommands : undefined}
      results={activeSessionId ? transcript.sessions[activeSessionId]?.inlineCommandResults : undefined}
      {...getInlineCommandAvailability({
        connected: !!activeSessionId && (composerGate.engineInputEnabled || composerGate.turnPending),
        workspaceBusy: composerReadOnly || composerSubmitBlocked || projectRoute !== null,
      })}
    >
    <AgentFaceRegistryContext.Provider value={paneFaces}>
    <LatestPaneFileCardContext.Provider value={latestFileCards}>
    <TranscriptFileScopeContext.Provider value={fileScopes}>
    <SubagentWorkspace key={activeSessionId} appSessionId={activeSessionId ?? undefined} onFocusComposer={() => composerRef.current?.element?.focus({ preventScroll: true })} dock={dock} findRunHistory={dock.findRunHistory} collapsed={dockCollapsed} onCollapsedChange={setDockCollapsed}
      onClearFinished={clearFinished} onDetailsVisibleChange={setDetailsVisible} onFallback={openDockWorker}
      onLoadMissingHistory={autoRecoverHistory && historyIncomplete && !historyLoadEarlierPending && !historyLoadEarlierUnavailable ? onLoadEarlierHistory : undefined}
      onOpenWorkers={() => onOpenTasks?.(undefined, true)} rows={nestedRows} cwd={activeDescriptor?.cwd ?? null}
      running={generating} stopped={activeConnection.userStopped} onStop={stopTurn} runKey={turnStartedAt === null ? null : String(turnStartedAt)}
      outputRows={revealHidden ? selectNestedTranscriptRows(transcript, activeSessionId, true) : nestedRows}>
    <main data-pending-question-owner={activeSessionId ?? undefined} className="session-pane relative flex min-h-0 flex-1 flex-col gap-4 overflow-hidden pb-8">
      {/* No chat header row: the prototype's ChatView has none (the session
       * title lives in the TabBar; the title + actions overflow menu is the
       * P4-6b `SessionActionsMenu`, a separate surface). The cwd/status debug
       * line and the "Copy for LLM" dev button are dropped — Copy-for-LLM stays
       * reachable via its keyboard shortcut. */}
      <ConnectionRecovery
        connection={activeConnection}
        sessionId={activeSessionId}
      />
      {/* Send-message motion (behavior 3): the Welcome→bubble flight, portaled
       * to `document.body` so the transcript scroller's own overflow never
       * clips it on its way up from the composer. `flight.html` is the SAME
       * captured draft the ghost showed; the landed bubble's own classes are
       * duplicated here (`.send-flight`, `UserBubble`'s bubble div) so the
       * flight's resting look matches exactly what it hands off to. */}
      {flight
        ? createPortal(
            <div
              ref={flightElRef}
              className="send-flight conversation-prose max-w-[82%] break-words rounded-2xl rounded-br border border-accent/20 bg-accent/10 px-4 py-2.5"
              dangerouslySetInnerHTML={{ __html: flight.html }}
            />,
            document.body,
          )
        : null}
      {isManagedChat && managedFolderState === 'missing' ? (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-tone-warn/30 bg-tone-warn/[0.06] px-3 py-2 text-[12px] text-text-muted">
          <span className="min-w-0 flex-1">
            This chat’s files are missing. Recreating an empty folder will not
            restore earlier files.
          </span>
          <button
            type="button"
            disabled={recreatingManagedFolder}
            onClick={recreateManagedFolder}
            className="shrink-0 rounded border border-shell-seam px-2.5 py-1 font-medium text-text-primary hover:bg-shell-hover disabled:opacity-50"
          >
            {recreatingManagedFolder ? 'Recreating…' : 'Recreate empty folder'}
          </button>
        </div>
      ) : null}
      {isManagedChat && typeof managedFolderState === 'object' ? (
        <div role="status" className="flex items-center gap-3 text-[12px] text-tone-danger">
          <span>{managedFolderState.error}</span>
          <button
            type="button"
            disabled={!activeSessionId || recreatingManagedFolder}
            onClick={() => {
              if (managedFolderState.retryCreate) {
                recreateManagedFolder()
                return
              }
              if (!activeSessionId) return
              setManagedFolderState('checking')
              void getBridge()
                .getSessionFolderState(activeSessionId)
                .then(result => {
                  setManagedFolderState(
                    result.ok ? result.value : { error: result.error.message },
                  )
                })
                .catch(() =>
                  setManagedFolderState({
                    error: 'Could not check this chat folder.',
                  }),
                )
            }}
            className="shrink-0 underline underline-offset-2 disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      ) : null}

      {/* P4-24 reflow: the transcript is the primary surface — it fills the
       * viewport as the sole `flex-1` scroller directly under the header, with
       * the composer and its satellites (activity, pastes, permissions) DOCKED
       * below it (Chat.jsx grammar: read above, type below). `<main>` stays
       * `overflow-hidden`, so this region's inner `overflow-auto` engages under
       * the flex-height chain; the scroll div tracks stick-to-bottom + drives
       * the jump-to-bottom control. */}
      <section className="session-transcript-region relative flex min-h-0 flex-1 flex-col">
        <div
          ref={transcriptScrollRef}
          onScroll={onTranscriptScroll}
          tabIndex={focusedMode ? 0 : undefined}
          className="session-transcript-scroll relative min-h-0 flex-1 overflow-auto outline-none"
        >
          <TranscriptView
            projects={projects}
            turnLive={generating}
            restingUntil={activeConnection.restingUntil}
            focusedTasks={tasksSnapshot}
            columnRef={transcriptColumnRef}
            welcomeExiting={welcomePhase === 'exiting'}
            accounts={accountsSnapshot}
            accountsUsagePending={accountsUsagePending}
            activeSessionId={activeSessionId}
            cwd={activeDescriptor?.cwd ?? null}
            managedChat={activeDescriptor?.binding?.kind === 'managed'}
            branch={branchSwitchTarget ?? branch}
            branchPending={checkoutSwitchPending || branchSwitchTarget !== null}
            onFocusBranchChat={onFocusBranchChat}
            onListBranches={onSwitchBranch && !activeDescriptor?.moving ? listBranches : undefined}
            onSwitchBranch={onSwitchBranch && !activeDescriptor?.moving ? branchName => {
              if (preparingImage || pickingFile) return Promise.resolve('Wait for the attachment to finish before switching branches.')
              return onSwitchBranch(branchName)
            } : undefined}
            sandboxed={sandboxed}
            restorePhase={restorePhase}
            revealHidden={revealHidden}
            state={transcript}
            compacting={compacting}
            leases={leases}
            agentBackground={activeDescriptor?.moving ? null : agentBackground}
            loadEarlierPending={historyLoadEarlierPending}
            hideHistoryBoundary={hideHistoryBoundary}
            loadEarlierFailure={historyLoadEarlierFailure}
            loadEarlierUnavailable={historyLoadEarlierUnavailable}
            onLoadEarlier={activeDescriptor?.moving ? undefined : onLoadEarlierHistory}
            onOpenAccounts={onManageAccounts}
            onSaveDiagnostics={saveDiagnostics}
            onRetryTurn={!generating && !retryComposerBlocked({
              draft: prompt, imageCount: images.length, hasFile: !!fileAttachment,
              attachmentPending: preparingImage || pickingFile,
              workspaceBusy: workspaceSwitchPending,
              folderUnavailable: managedFolderUnavailable, hasProjectRoute: projectRoute !== null,
            }) &&
              (composerGate.engineInputEnabled || (composerGate.connectPending && pendingSubmit === null)) &&
              retryTurn ? retryTurn : undefined}
            onMessageAction={activeDescriptor?.moving ? undefined : onMessageAction}
            createdPeerNavigation={createdPeerNavigation}
            toolCardExpansionStore={toolCardExpansionStore}
            revealAgent={revealAgent}
            revealRow={revealOutlineRow}
            initialScrollRowKey={scrollAnchor?.kind === 'row' ? scrollAnchor.rowKey : null}
            contextTransitions={activeDescriptor?.contextTransitions}
            workspaceMove={activeDescriptor?.workspaceMove}
            onMoveBack={activeDescriptor?.canMoveBack && activeDescriptor.binding?.kind === 'project'
              ? moveBack
              : undefined}
            moveBackDisabled={generating || activeDescriptor?.status !== 'ready' || activeDescriptor?.moving === true}
          />


          {/* D1a — a message sent during a response waits here until the engine
            * takes it, exactly as the terminal shows it above its own composer.
            * It is deliberately not transcript STATE: the model has not received
            * it, so it is not in `transcriptProjector` and it never becomes a
            * row. What it is is the last thing in the scrolling document, so it
            * sits under the conversation while the reader is at the end and
            * scrolls away with everything else when they read back.
            *
            * The dock is where this used to live, and the dock is the one place
            * it cannot go. The dock is a flex sibling of the transcript and the
            * transcript is the only child that gives, so a docked block spends
            * the transcript's height: caption, row and control are ~110px of
            * fixed cost whether the waiting message is a paragraph or one
            * letter, and that height is full-width dead space above the
            * composer for as long as anything is waiting. Rejected on sight
            * (2026-08-26). Nothing here may reintroduce a docked band.
            *
            * AFTER `TranscriptView`, never before it: `readTranscriptRowGeometry`
            * reads the scroller's FIRST element child as the row list, so this
            * block ahead of the rows would make the scroll memory anchor on it.
            * Its own column repeats `TranscriptView`'s measure so the waiting
            * bubble's right edge lands on the delivered ones.
            *
            * One caption over the stack, inside the live region so the
            * announcement still names what these rows are. It is not repeated
            * per row: three waiting messages used to print the word `Queued`
            * three times and truncate the text that actually distinguishes
            * them.
            *
            * D1b — and the way back out. Compact icon controls sit BELOW the
            * rows: force-send advances the oldest waiting message, while recall
            * takes back everything the way the terminal's `↑` does. They remain
            * real buttons with accessible labels, so both are keyboard reachable.
            *
            * ONE live region around the ROWS, not one per row: three waiting
            * messages are one change to announce, and a region each made a
            * screen reader read three. The button sits OUTSIDE it, because a
            * live region re-announces everything inside it on every change, so
            * the controls remain outside it and are not re-announced as news.
            */}
          {queuedPrompts.length > 0 ? (
            <div className="mx-auto flex w-full max-w-[var(--transcript-width)] flex-col items-end gap-1.5 px-8 session-transcript-column pt-2.5">
              <div className="flex w-full flex-col items-end gap-1.5" role="status">
                <span className="pr-1 text-[11px] text-text-ghost">Queued</span>
                {queuedPrompts.map(queued => (
                  <QueuedRow key={queued.id} text={queued.text} />
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  aria-label="Send next queued message now"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-text-subtle transition-colors hover:bg-white/[0.05] hover:text-text-primary"
                  onClick={forceQueuedPrompt}
                  title="Stop the current response and send the next queued message"
                  type="button"
                >
                  <svg
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.8"
                    viewBox="0 0 24 24"
                  >
                    <path d="m7 11 5-5 5 5" />
                    <path d="m7 17 5-5 5 5" />
                  </svg>
                </button>
                {onRecallQueuedPrompts ? (
                  <button
                    aria-label={
                      queuedPrompts.length === 1
                        ? 'Take back queued message'
                        : 'Take back all queued messages'
                    }
                    className="flex h-7 w-7 items-center justify-center rounded-md text-text-subtle transition-colors hover:bg-white/[0.05] hover:text-text-primary"
                    onClick={onRecallQueuedPrompts}
                    title={
                      queuedPrompts.length === 1
                        ? 'Take back queued message'
                        : 'Take back all queued messages'
                    }
                    type="button"
                  >
                    <svg
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="1.8"
                      viewBox="0 0 24 24"
                    >
                      <path d="M12 5v14" />
                      <path d="m6 13 6 6 6-6" />
                    </svg>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <RecoveredInputReview inputs={recoveredPrompts} total={recoveredPromptCount} onReview={onReviewRecoveredPrompt} onRemove={onRemoveRecoveredPrompt} />
          {projectRoute ? (
            <div className="mx-auto flex w-full max-w-[var(--transcript-width)] flex-col gap-2.5 px-8 session-transcript-column pb-3 pt-2.5">
              <div className="flex flex-col items-end" aria-label="Pending message">
                <QueuedRow text={projectRoute.text} />
              </div>
              <ProjectRoutingBar route={projectRoute} onChoice={onProjectRouteChoice} />
            </div>
          ) : null}
        </div>
        <TranscriptOutline key={activeSessionId ?? 'empty'} rows={nestedRows} scrollerRef={transcriptScrollRef} onJump={entry => {
          focusedScrollRef.current?.release()
          applyAtBottom(false)
          setRevealAgent(null)
          setRevealOutlineRow(previous => ({ key: entry.rowKey, sequence: (previous?.sequence ?? 0) + 1 }))
        }} />
        {showLatest ? (
          <button
            type="button"
            onClick={jumpToBottom}
            className={`absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] shadow-lg backdrop-blur transition-colors duration-[var(--motion-arrive)] ${
              activityRunning
                ? paused
                  ? 'border-tone-warn/50 bg-shell-chrome/90 text-tone-warn'
                  : 'border-accent/50 bg-shell-chrome/90 text-accent'
                : 'border-shell-seam bg-shell-chrome/90 text-text-muted'
            }`}
          >
            {activityRunning ? (
              <>
                <span
                  className={`h-1.5 w-1.5 animate-pulse rounded-full ${
                    paused ? 'bg-tone-warn' : 'bg-accent'
                  }`}
                  aria-hidden
                />
                <span className="font-semibold">
                  {activeConnection.restingUntil ? 'Resting' : paused ? 'Waiting for approval' : activity.verb}
                </span>
                {activeConnection.restingUntil === undefined ? <PaneElapsedReadout turnStartedAt={turnStartedAt} /> : null}
                <span aria-hidden>↓</span>
              </>
            ) : (
              <span
                className={`inline-block ${latestEntrance.active ? 'animate-settle' : ''}`}
                ref={latestEntrance.ref}
                onAnimationEnd={latestEntrance.onAnimationEnd}
              >
                ↓ Latest
              </span>
            )}
          </button>
        ) : null}
      </section>

      {planPanelOpen ? null : (
        <PlanBar onOpen={() => setPlanPanelOpen(true)} review={planReview} />
      )}
      <PlanPanel
        onApprove={onApprovePlan}
        onClose={() => setPlanPanelOpen(false)}
        onRevise={onRevisePlan}
        open={planPanelOpen}
        review={planReview}
      />

      {/* P4-24 fidelity: the composer dock is centered in the SAME max-740px
       * column as the transcript (Chat.jsx:1320 `maxWidth: MSG_MAX, margin: '0
       * auto'`) so the input aligns under the message column; a top seam
       * separates it from the scrolling transcript above. Inner blocks keep
       * their existing indent (wrapped without re-indentation).
       *
       * The dock GIVES rather than overflows. It used to be `shrink-0`, which
       * made it the one thing in an `overflow-hidden` column that could not
       * yield: the transcript is the only `flex-1` child, so it collapses to
       * zero first, and everything the dock needed past that was clipped with
       * no scrollbar to reach it. The composer is the last child, so the
       * composer was what vanished. Measured at the 495px window floor
       * (`main.ts` `minHeight`) with a question card and two permission cards
       * docked: 839px of dock in 455px of pane, composer 400px below the
       * viewport, nothing scrollable anywhere.
       *
       * `min-h-0` is load-bearing, not decoration: without it the dock's
       * automatic minimum size is its min-content height, which a scrolling
       * child does NOT reduce, so the dock freezes at 448px and clips again.
       * With it, the panel region below is the only child that can give (the
       * composer is `shrink-0`, the activity rows stop at their own
       * min-content), so squeeze lands there and turns into scroll. */}
      <div className="mx-auto flex min-h-0 w-full max-w-[var(--transcript-width)] flex-col">
      {/* Everything docked that can grow without limit — the question card, the
       * permission stack, notices, and the waiting-prompt rows — scrolls here
       * instead of pushing the composer off screen. Empty when nothing is
       * docked, so the resting layout is byte-identical to before this wrapper
       * existed. No ceiling of its own: the height it gets is whatever the dock
       * has left after the composer, which is the bound that matters, and a
       * fixed ceiling on top of that would make this region scroll in tall
       * windows where the stack already fits. */}
      {pendingQuestions && activeSessionId && onReplyPendingQuestions && onDismissPendingQuestion ? <div className="nq-slot">
        <PendingQuestionDock key={`${activeSessionId}:${activeDescriptor?.engineSessionId ?? ''}`} sessionId={activeSessionId}
          draftScopeId={activeDescriptor?.engineSessionId ?? undefined} questions={pendingQuestions.pending} onClosed={() => composerRef.current?.focus()}
          isActivePane={isActivePane} suspended={pendingQuestionsSuspended || permissionQueue.length > 0 || planReview !== null || askQuestion !== null}
          onReply={onReplyPendingQuestions} onDismiss={onDismissPendingQuestion} />
      </div> : null}
      <div className="min-h-0 overflow-y-auto">

      {/* Docked above the composer, in Chat.jsx order — live permission-request
       * cards and any error/notice sit directly above the input, then the
       * in-turn activity row hugs the composer. */}
      {askQuestion ? (
        <div
          className={`${questionEntrance.active ? 'animate-toast-in' : ''} ${askQuestion.submitted ? 'opacity-55' : ''} transition-opacity duration-[var(--motion-fast)]`}
          ref={questionEntrance.ref}
          onAnimationEnd={questionEntrance.onAnimationEnd}
        >
          <AskQuestionFlow
            key={askQuestion.request.requestId}
            draft={askDraft}
            onDraftChange={onAskDraftChange}
            isActivePane={isActivePane}
            onAnswer={onAnswerQuestions}
            onCancel={onCancelQuestions}
            onChat={message => {
              onChatQuestions?.(message)
              composerRef.current?.focus()
            }}
            pendingCount={askPendingCount}
            questions={askQuestion.questions}
            requestId={askQuestion.request.requestId}
            submitted={askQuestion.submitted}
          />
        </div>
      ) : null}

      <PermissionQueue
        items={permissionQueue}
        resolveScriptSource={source => selectScriptSource(transcript, activeSessionId, source)}
        keyboardTargetRequestId={permissionKeyTargetRequestId}
        onAllow={allowPermission}
        onDeny={denyPermission}
        onRestore={restorePermission}
        onSnooze={snoozePermission}
        workers={workers}
      />

      {showLogError ? (
        <div className="flex items-center gap-3 text-sm text-tone-danger">
          <span className="min-w-0 flex-1">{logNotice}</span>
          <button
            type="button"
            onClick={() => {
              if (logNotice === null) return
              if (onDismissLogNotice) onDismissLogNotice(logNotice)
              else setDismissedLogError(logNotice)
            }}
            title="Dismiss"
            aria-label="Dismiss message log notice"
            className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-sm leading-none text-text-subtle transition-colors hover:text-text-primary"
          >
            ×
          </button>
        </div>
      ) : null}

      {transportError ? (
        <div className="text-sm text-tone-danger">{transportError}</div>
      ) : null}
      {activeDescriptor?.accountSelectionUnsaved ? (
        <div className="text-sm text-tone-warn" role="alert">
          Your account selection was not saved. Keep this chat open and choose the account again in Accounts.
        </div>
      ) : null}
      {transportErrorFromImage ? (
        <div className="text-sm text-tone-danger">{transportErrorFromImage}</div>
      ) : null}

      {/* CC-16 — a genuine cold-spawn prompt needs this row because the composer
       * cleared before any engine was ready to receive it. IDLE-PARK restore is
       * deliberately silent: it keeps the same held prompt and failure recovery,
       * but must not narrate the reclaimed engine while it reconnects. */}
      {pendingSubmit?.showQueuedRow ? (
        <div className="flex flex-col items-end gap-1.5" role="status">
          <span className="pr-1 text-[11px] text-text-ghost">Queued</span>
          <QueuedRow text={pendingSubmit.text} />
          <span className="pr-1 text-[11.5px] text-text-ghost">
            Sends when the session is ready.
          </span>
        </div>
      ) : null}

      </div>

      {/* Outside the scroller: one row, fixed height, and it is the row that
       * hugs the composer. Scrolling it away from the input it belongs to would
       * be the opposite of what it is for. */}
      {activityRunning && askQuestion === null ? (
        <div
          className={activityEntrance.active ? 'animate-arrive' : undefined}
          ref={activityEntrance.ref}
          onAnimationEnd={activityEntrance.onAnimationEnd}
        >
          {activeConnection.restingUntil ? (
            <RestingStatus until={activeConnection.restingUntil} />
          ) : (
            <ActivityIndicator
              verb={activity.verb}
              target={activity.target}
              targetIsProse={'targetIsProse' in activity && activity.targetIsProse}
              turnStartedAt={turnStartedAt}
              outputTokens={generating && jumpMove?.phase !== 'moving' ? outputTokens : UNAVAILABLE_OUTPUT_TOKENS}
              paused={paused}
              compacting={compacting}
              stopError={stopError}
              todoPlan={todoPlan}
            />
          )}
        </div>
      ) : null}

      {activeConnection.persistentUnavailable ? (
        <div role="status" className="text-sm text-text-muted">{activeConnection.persistentUnavailable}</div>
      ) : null}
      {completionBlocked ? (
        <div className="flex items-center gap-3 text-sm text-text-subtle" role="status">
          <span>{jumpMove?.completion === 'checking'
            ? 'Completion is not confirmed yet. Your draft is kept while this Chat checks its saved work.'
            : jumpMove?.recoveryGeneration ? 'Completion could not be confirmed. Recover this Chat to review saved work. Your draft is kept.'
            : 'Completion could not be confirmed. Recovery is unavailable until saved work can be checked. Your draft is kept.'}</span>
          {jumpMove?.completion === 'blocked' && jumpMove.recoveryGeneration ? (
            <button type="button" className="shrink-0 text-accent disabled:text-text-ghost" disabled={recoveryPending}
              onClick={() => { void recoverHandoff() }}>{recoveryPending ? 'Recovering…' : 'Recover Chat'}</button>
          ) : null}
        </div>
      ) : null}

      {activeDescriptor?.forked && isManagedChat ? (
        <p className="text-[11px] text-text-subtle">Files are shared with the source chat.</p>
      ) : null}

      {/* P4-24 composer, trued to Chat.jsx:1318's "minimal, borderless" input:
       * a transparent auto-growing field (no box), a pink up-arrow SEND icon
       * (not a "Send" button), a focus-rule underline that lights on focus, and
       * an icon-only actions row (attach + the context donut).
       *
       * Paste is handled here rather than on the field itself so the guard that
       * keeps this form's key handling composer-only covers it too. */}
      <form
        aria-keyshortcuts="ArrowUp ArrowDown"
        aria-label="Composer"
        aria-busy={workspaceSwitchPending}
        inert={composerInert}
        // `shrink-0`: the one child of the dock that never gives. A multi-line
        // draft would otherwise be squeezed back toward a single line before
        // the panel scroller above had finished giving up its own height.
        className="flex shrink-0 flex-col"
        onKeyDown={onComposerKeyDown}
        onPaste={handlePaste}
        onSubmit={event => {
          if (composerSubmitBlocked) { event.preventDefault(); return }
          if (railCommand) {
            event.preventDefault()
            if (railCommandReady) runRailCommand(railCommand)
            return
          }
          if (desktopCommand) {
            if (canExecuteDesktopCommand) submit(event)
            else event.preventDefault()
            return
          }
          if (projectRoute !== null) {
            event.preventDefault()
            return
          }
          if (managedFolderUnavailable) {
            event.preventDefault()
            return
          }
          if (preparingImage) {
            event.preventDefault()
            toast('Wait for the image to finish attaching.', { tone: 'info' })
            return
          }
          // Send-message motion — predicted from the SAME gate
          // `planSessionSubmit` uses (`composerGate.engineInputEnabled ||
          // composerGate.turnPending`), before the submit call rather than
          // after: a refused submit never retires the draft (the `catch` in
          // `App.submitSession`), so nothing here plays without a real clear
          // behind it, except the rare SYNCHRONOUS bridge throw — caught by
          // the `prompt`-non-empty safety net above rather than threading a
          // result back through `submit`.
          if (composerGate.engineInputEnabled || composerGate.turnPending) {
            beginSendMotion()
          } else if (composerGate.connectPending && pendingSubmit === null) {
            // Behavior 3's own carve-out: a held cold-spawn send still needs
            // the Welcome screen to exit once its row eventually lands.
            beginHeldSendMotion()
          }
          // CC-16 — a submit is intent too. Focus/pointer-down normally fired
          // the spawn already (`claimLazyRestore` makes a repeat a no-op), but
          // a send-arrow click on a pre-filled draft never touched the
          // textarea; without this the parked prompt would wait on a spawn
          // nobody started.
          engagePreviewPane()
          submit(event)
        }}
      >
        <OlderDraftNotice show={olderDraftRestored} />
        {images.length > 0 || fileAttachment ? (
          <div
            aria-label="Attachments"
            className="mb-2 flex items-center gap-2 px-1"
          >
            {images.map(image => (
              <div
                className="group relative overflow-hidden rounded-lg border border-accent/20 bg-accent/[0.06] p-1.5"
                key={image.id}
              >
                <button
                  aria-label={`Expand ${image.name}`}
                  className="block cursor-zoom-in rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  onClick={() => setPreviewImageId(image.id)}
                  type="button"
                >
                  <img
                    alt={image.name}
                    className="max-h-24 max-w-36 rounded-md object-contain"
                    src={`data:${image.mediaType};base64,${image.data}`}
                  />
                </button>
                <button
                  aria-label={`Remove ${image.name}`}
                  className="absolute right-1 top-1 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-shell-chrome/85 text-xs text-text-primary opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                  onClick={() => onRemoveImage?.(image.id)}
                  type="button"
                >
                  ×
                </button>
              </div>
            ))}
            {fileAttachment ? (
              <div className="group relative flex max-w-56 items-center gap-2 rounded-lg border border-accent/20 bg-accent/[0.06] px-2 py-1.5 text-sm text-text-primary">
                <svg
                  aria-hidden
                  className="shrink-0 text-text-muted"
                  fill="none"
                  height="16"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  viewBox="0 0 24 24"
                  width="16"
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <path d="M14 2v6h6" />
                </svg>
                <span className="truncate">{fileAttachment.name}</span>
                <button
                  aria-label={`Remove ${fileAttachment.name}`}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs text-text-primary opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                  onClick={onRemoveFile}
                  type="button"
                >
                  ×
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
        {previewImage ? (
          <ImagePreview
            src={`data:${previewImage.mediaType};base64,${previewImage.data}`}
            label={`Preview ${previewImage.name}`}
            onClose={() => setPreviewImageId(null)}
          />
        ) : null}
        {/* No bottom padding, deliberately. The prototype has 11px here
         * (Chat.jsx:1395 `padding: '0 4px 11px'`); the operator chose 0 on
         * 2026-08-02 to close the idle composer's dead band. A parity sweep
         * should not restore it without asking. */}
        <div className="peer relative flex items-end gap-[14px] px-1">
          <div ref={fieldWrapRef} className="relative min-w-0 flex-1">
            <SlashCommandPicker
              open={slashOpen}
              query={slashQuery ?? ''}
              commands={slashMatches}
              activeIndex={slashIndex}
              onPick={pickSlashCommand}
            />
            <MentionPicker
              open={mentionOpen}
              query={mentionQuery ?? ''}
              items={mentionItems}
              activeIndex={mentionIndex}
              onPick={pickMention}
            />
            {/* Send-message motion (behaviors 1 + 3): the pre-clear draft,
             * held at its exact former position while the field is already
             * empty. `composerGhostLifting` plays the ordinary fade+rise;
             * while false (the Welcome wait), it just sits there until the
             * flight or the fallback takes it. */}
            {composerGhost ? (
              <div
                ref={composerGhostRef}
                aria-hidden
                className={`composer-ghost whitespace-pre-wrap break-words py-1.5 text-[15px] font-medium leading-normal text-text-primary${
                  composerGhostLifting ? ' animate-composer-lift' : ''
                }`}
                onAnimationEnd={() => {
                  if (composerGhostLifting) setComposerGhost(null)
                }}
                // A static clone of the field's own DOM at capture time
                // (`captureComposerGhost`), never externally-sourced HTML.
                dangerouslySetInnerHTML={{ __html: composerGhost.html }}
              />
            ) : null}
            {/* Multi-line, auto-growing, BORDERLESS (Chat.jsx:1402-1409):
             * transparent, 16px light text, accent caret. Enter submits,
             * Shift/Alt/Meta+Enter insert a newline; grows to ~38vh then
             * scrolls. A contentEditable, matching the prototype, so a
             * collapsed paste can render as an inline pill at its token —
             * which also makes the field block-level, closing the descender
             * strip a textarea's `inline-block` line box left under it (the
             * gap that used to float the send arrow ~7px low). */}
            <ComposerInput
              key={activeSessionId}
              windowDropEnabled={isActivePane}
              ref={composerRef}
              ariaLabel="Prompt"
              disabled={!activeSessionId}
              readOnly={composerReadOnly}
              placeholderDimmed={workspaceMoving}
              onFocus={engagePreviewPane}
              // CC-84 — a Finder drag carries its payload on
              // `dataTransfer.files`, so the field's text-only drop handler
              // ignored it. A dropped image goes through the SAME `attachImage`
              // the ⌘V and native-picker paths use. Other files go through
              // preload so only main can mint a path-backed token (HC1).
              onAttachImageFile={attachImage}
              onAttachDroppedFile={attachFile}
              onDroppedFileUnavailable={() => setTransportErrorFromImage(DROPPED_FILE_UNAVAILABLE)}
              onPointerDown={engagePreviewPane}
              onValueChange={(next, restoredPastes) => {
                // A genuine keystroke abandons any active ↑/↓ recall cursor
                // (parity with the prototype resetting historyIdx on input) and
                // prunes pastes whose token was actually deleted (reason 'edit').
                // A real keystroke also abandons any caret a programmatic
                // rewrite was about to restore: the browser already placed it.
                pendingCaretRef.current = null
                setHistoryNav(EMPTY_HISTORY_NAV)
                setPrompt(next, 'edit', restoredPastes)
              }}
              onCompositionStart={() => {
                isComposingRef.current = true
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false
              }}
              onRemovePaste={onRemovePaste}
              pastes={pastes}
              placeholder={composerPlaceholder}
              placeholderParts={composerPlaceholderName}
              placeholderHeld={placeholderHeld}
              typeahead={composerTypeahead}
              value={prompt}
              commandNames={slashCommandNames}
              inlineCommandNames={inlineSlashCommandNames}
              onCaretChange={(text, caret) => {
                setInlineSlashCaret(findInlineSlashToken(text, caret) ? caret : null)
              }}
            />
          </div>
          {/* The send slot holds SEND or STOP, never both (Chat.jsx:1413-1423
           * `isGenerating ? Stop : Send`). This is the interrupt's only
           * always-visible mount: Escape is bound on the form
           * (`onComposerKeyDown`), so it reaches nothing once focus leaves the
           * composer, and while a permission card holds focus Escape is that
           * card's dismiss instead. A control that is only reachable when the
           * user happens to be in the textarea is not an interrupt. */}
          {generating && !(desktopCommand && canExecuteDesktopCommand) && !railCommandReady ? (
            <button
              aria-label="Stop the turn"
              title="Stop (Esc)"
              aria-keyshortcuts="Escape"
              className="flex h-[30px] w-[30px] shrink-0 items-center justify-center self-end rounded-lg text-tone-danger transition-colors hover:bg-tone-danger/10"
              onClick={stopTurn}
              disabled={workspaceSwitchPending}
              type="button"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="currentColor"
                className={stopArriving ? 'animate-arrive' : undefined}
                onAnimationEnd={() => setStopArriving(false)}
              >
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          ) : (
            <button
              aria-label="Send prompt"
              title="Send"
              className="flex h-[30px] w-[30px] shrink-0 items-center justify-center self-end rounded-lg text-accent transition-colors disabled:text-text-ghost"
              disabled={composerSubmitBlocked || (
                railCommand
                  ? !railCommandReady
                  : desktopCommand
                  ? !canExecuteDesktopCommand
                  : projectRoute !== null ||
                    managedFolderUnavailable ||
                    !composerGate.editable ||
                    preparingImage ||
                    (prompt.trim().length === 0 &&
                      images.length === 0 &&
                      fileAttachment === null) ||
                    pendingSubmit !== null)
              }
              type="submit"
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={arrowFading ? 'animate-composer-glyph-out' : undefined}
              >
                <line x1="12" y1="19" x2="12" y2="5" />
                <polyline points="5 12 12 5 19 12" />
              </svg>
            </button>
          )}
        </div>

        {/* Focus rule (Chat.jsx:1428): a hairline that lights to an accent
         * gradient while the input has focus. */}
        <div
          aria-hidden
          className="h-0.5 rounded-sm bg-white/[0.08] transition-colors peer-focus-within:bg-gradient-to-r peer-focus-within:from-accent peer-focus-within:to-accent/[0.12]"
        />

        {/* Actions row (Chat.jsx:1454 / Surfaces.jsx:745 `ChipStrip`): attach ·
         * model override · permission MODE · —— · active account · context donut.
         * Real data only — see `ComposerActionsBar` for the per-chip backing. */}
        <ComposerActionsBar
          inert={workspaceSwitchPending}
          workspaceBranch={workspaceBranch}
          attachDisabled={
            !composerGate.editable ||
            managedFolderUnavailable ||
            preparingImage ||
            pickingFile
          }
          onAttach={() => void attachFile()}
          model={railModel}
          modelLabel={railModelLabel}
          reasoningEffort={railEffort}
          readOnlyRunControls={preview ? null : readOnlyRunControls}
          permissionModeReadOnly={railPermissionMode}
          fastMode={fastMode}
          runControls={runControls}
          onSetModel={onSetModel}
          onSetEffort={onSetEffort}
          onSetPersistent={onSetPersistent}
          onSetFast={onSetFast}
          permissionContext={permissionContext}
          onSetMode={setPermissionMode}
          account={activeAccount}
          anthropicAccount={activeAnthropicAccount}
          accounts={accountsSnapshot?.accounts ?? []}
          anthropicAccounts={accountsSnapshot?.anthropicAccounts ?? []}
          onSwitchAccount={handleSwitchAccount}
          onSignInAndReconnect={onSignInAndReconnect}
          onManageAccounts={onManageAccounts}
          onOpenAccountSwitcher={onOpenAccountSwitcher}
          contextUsage={contextUsage}
          contextBreakdown={contextBreakdown}
          onRequestContextBreakdown={onRequestContextBreakdown}
          // No engine to take it, no row. `canSendUntypedSubmit` owns which gate
          // arms qualify and why `editable` is not one of them.
          onCompact={
            !composerSubmitBlocked && !managedFolderUnavailable && canSendUntypedSubmit(composerGate)
              ? onCompact
              : undefined
          }
          toolbarRef={actionBarRef}
          commandsRef={railCommandsRef}
          onFocusComposer={() => composerRef.current?.focus()}
        />
      </form>
      </div>

      {/* Raw-SDKMessage inspector — a developer tool, NOT part of the Chat.jsx
       * design. Hidden by default even in dev (see `showRawEvents`); opt in with
       * `localStorage['catcode:devPanels'] = '1'`. Vite DCE's it from prod. */}
      {showRawEvents ? (
        <section className="flex shrink-0 flex-col">
          <details
            className="max-h-64 overflow-auto"
            onToggle={e => setRawDebugOpen(e.currentTarget.open)}
          >
            <summary className="cursor-pointer text-sm text-text-muted">
              Raw SDKMessage events{' '}
              <span className="text-text-subtle">(last 20)</span>
            </summary>
            {rawDebugOpen ? (
              <pre className="mt-2 overflow-auto whitespace-pre-wrap rounded border border-text-subtle p-4 font-mono text-xs">
                {JSON.stringify(activeLog.messages.slice(-20), null, 2)}
              </pre>
            ) : null}
          </details>
        </section>
      ) : null}
    </main>
    </SubagentWorkspace>
    </TranscriptFileScopeContext.Provider>
    </LatestPaneFileCardContext.Provider>
    </AgentFaceRegistryContext.Provider>
    </InlineCommandProvider>
  )
}

/**
 * One waiting message. Two surfaces show one: the CC-16 cold-spawn park, which
 * is docked above the composer, and the D1a staged rows, which end the
 * transcript's own scroller. They were the same markup typed twice and free to
 * drift apart. The row itself is placement-agnostic, which is what let D1a move
 * without touching it.
 *
 * It is `UserBubble` (`TranscriptView.tsx`) unfilled: same geometry, same
 * bottom-right notch, same 82% measure, with a dashed accent hairline instead
 * of the solid one and no fill. That is the whole point of the shape. What is
 * waiting here IS the user's own turn, carrying the same uuid the transcript
 * row will carry, so it reads as their message before it is delivered and then
 * simply fills in when the engine takes it. The previous flat gray line said
 * "system text" about a message the user wrote. Not clamped: `line-clamp` plus
 * the bubble's vertical padding showed a sliver of the next line, and the user
 * wants the whole waiting message visible.
 *
 * The caption and the cold-spawn promise belong to the CALLER, not here: one
 * caption over a stack, not the word `Queued` repeated down the left of every
 * row.
 *
 * NOT exported, and not exportable: this is a production `.tsx` module under
 * the Fast Refresh boundary rule, so a second component export would break HMR.
 * The live region belongs to the CALLER, so a group of rows is announced once
 * (`role="status"` per row made a screen reader read one change several times).
 */
function QueuedRow({ text }: { text: string }) {
  return (
    <div className="conversation-prose max-w-[82%] whitespace-pre-wrap break-words rounded-2xl rounded-br border border-dashed border-accent/30 bg-accent/[0.035] px-4 py-2.5 text-text-subtle">
      {text || 'Image attachment'}
    </div>
  )
}

/**
 * P4-18c activity indicator (`Chat.jsx` SpinnerWithVerb): pulse dots + verb +
 * active target + elapsed clock + optional per-turn token byline. Paused (a
 * pending permission request) tints amber and reads "Waiting for approval".
 * Token accounting is owned above pane mounts, independently of transcript
 * visibility and raw-log retention. Unknown recovery totals stay hidden.
 *
 * No fill and no seam: the row floats on the pane background so it reads as a
 * byline over the conversation rather than a band separating it from the
 * composer. Interrupting the turn is Escape (handled on the composer, not
 * here); `stopError` stays so a failed interrupt is never silent.
 *
 * Everything sits left-packed with no `flex-1` spacer. The spacer only earned
 * its keep while the Stop button anchored the right edge; without it the
 * elapsed clock stranded itself against the far side of the transcript column
 * (`--transcript-width`, `theme.css`) with a hole in the middle. `target` keeps
 * `min-w-0 truncate` so a long tool name shrinks instead of pushing the clock
 * out of the row.
 *
 * ONE EXCEPTION, and it does reintroduce that hole: the todo readout carries its
 * own `ml-auto` and sits at the right edge (operator choice, 2026-08-29, from
 * `docs/design-html/2026-08-29-todo-surface-options.html`). It is a hover target,
 * and the verb and target either side of it re-measure as the turn moves from one
 * tool to the next, so anchoring it to the row's end is what stops it sliding
 * under the cursor. (The clock re-ticks every second but is `tabular-nums`, so it
 * only changes width at a digit-count boundary.) The clock itself stays
 * left-packed, which is the half the original ruling was about.
 *
 * NO INTERACTIVE CONTROL LIVES HERE. A `Foreground` pill and a `Background`
 * button briefly did (CC-85), and both facts about this row defeated them: they
 * were left-packed, so they slid as the verb and clock re-measured, and the row
 * unmounts whenever `askQuestion` is non-null while the work they acted on keeps
 * running. Backgrounding is a per-worker action now and belongs on the worker's
 * own card (`TranscriptView.tsx`, `AgentBackgroundContext`), which is where the
 * terminal has always put it (`BackgroundHint`, `src/tools/BashTool/UI.tsx:78`,
 * mounted per tool call by `AgentTool.tsx:1597`).
 */
function ActivityIndicator({
  verb,
  target,
  targetIsProse,
  turnStartedAt,
  outputTokens,
  paused,
  compacting,
  stopError,
  todoPlan,
}: {
  verb: string
  target: string | null
  targetIsProse?: boolean
  turnStartedAt: number | null
  outputTokens: OutputTokenReading
  paused: boolean
  /** Swaps the pulse dots for the compaction glyph (see `CompactingGlyph`). */
  compacting?: boolean
  stopError: string | null
  /** The session's live plan, or null when it has none (`todoPlan.ts`). */
  todoPlan: TodoPlan | null
}) {
  const tone = paused ? 'text-tone-warn' : 'text-accent'
  const dot = paused ? 'bg-tone-warn' : 'bg-accent'
  const todoReadout = selectTodoReadout(todoPlan)
  return (
    <div className="flex items-center gap-2.5 bg-transparent px-1 pb-1.5 pt-0 text-xs">
      {compacting && !paused ? (
        <CompactingGlyph />
      ) : (
      <span className="flex items-center gap-1" aria-hidden>
        <span className={`h-1.5 w-1.5 animate-pulse rounded-full ${dot}`} />
        <span
          className={`h-1.5 w-1.5 animate-pulse rounded-full ${dot} [animation-delay:150ms]`}
        />
        <span
          className={`h-1.5 w-1.5 animate-pulse rounded-full ${dot} [animation-delay:300ms]`}
        />
      </span>
      )}
      <span className={`font-semibold ${tone}`}>
        {paused ? 'Waiting for approval' : verb}
      </span>
      {target ? (
        <span className={`min-w-0 truncate text-text-subtle${targetIsProse ? '' : ' font-mono text-[11.5px]'}`}>
          {target}
        </span>
      ) : null}
      <PaneElapsedReadout turnStartedAt={turnStartedAt} outputTokens={outputTokens} />
      {stopError ? (
        <span className="shrink-0 text-[11px] text-tone-danger">{stopError}</span>
      ) : null}
      {/* The plan's readout owns the row's right edge (`ml-auto` on the
       * readout itself), the one part of this byline that is not left-packed.
       * A fixed anchor is what makes it a stable hover target while the verb
       * and the clock either side of it change width every second. Absent
       * whenever the session has no plan, or has one with nothing yet in
       * progress — see `selectTodoReadout`. */}
      {todoReadout === null || todoPlan === null ? null : (
        <TodoStepReadout plan={todoPlan} readout={todoReadout} />
      )}
    </div>
  )
}

/**
 * The compaction verb's own motion: three marks travelling into one that
 * absorbs them. Compaction is the one activity the pulse dots misrepresent —
 * they say "a turn is running", and what is running is the conversation being
 * folded into a summary.
 *
 * Occupies the same 30px the three dots do, so swapping it in does not shift
 * the verb. The motion lives in `theme.css` as named classes
 * (`animate-compact-ingest` / `animate-compact-absorb`), NOT as interpolated
 * arbitrary-value utilities: an `[animation:name_1.5s_…]` class silently
 * no-ops unless Tailwind saw that exact literal, and `codeTheme.test.ts`
 * enforces that every renderer animation class is neutralised under
 * `prefers-reduced-motion`, which only sees named classes.
 */
function CompactingGlyph() {
  return (
    <span className="relative block h-1.5 w-[30px] shrink-0" aria-hidden>
      <span className="animate-compact-absorb absolute left-0 top-0 h-1.5 w-1.5 rounded-full bg-accent" />
      <span className="animate-compact-ingest absolute top-px h-1 w-1 rounded-full bg-accent opacity-0" />
      <span className="animate-compact-ingest absolute top-px h-1 w-1 rounded-full bg-accent opacity-0 [animation-delay:500ms]" />
      <span className="animate-compact-ingest absolute top-px h-1 w-1 rounded-full bg-accent opacity-0 [animation-delay:1000ms]" />
    </span>
  )
}

export function ConnectionRecovery({
  connection,
  sessionId,
}: {
  connection: ConnectionSnapshot
  sessionId: SessionId | null
}) {
  const [restartError, setRestartError] = useState<string | null>(null)
  // Only a TERMINAL connection earns a failure bar. Retryable failures also
  // offer Restart; a proven unloadable restore does not. A still-spawning
  // session (`connecting`/`starting`) has not failed, so the shared two-tone
  // grammar decides whether anything mounts.
  const tone = connectionTone(connection.status)
  const message = connectionRecoveryMessage(connection.status)
  if (!sessionId || tone !== 'danger' || message === null) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-tone-danger/30 bg-tone-danger/5 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-xs font-semibold text-text-primary">{message.split('.')[0]}</div>
        {restartError ? <div className="mt-0.5 text-xs text-text-muted">{restartError}</div> : null}
      </div>
      {connection.status !== 'restore_failed' ? (
        <button
          className="rounded-md border border-shell-seam px-2 py-1 text-[11px] text-text-muted transition-colors hover:border-accent/50 hover:text-accent"
          onClick={() => {
            void restartConnection(getBridge(), sessionId).then(setRestartError)
          }}
          type="button"
        >
          Restart
        </button>
      ) : null}
    </div>
  )
}

type SessionPaneProps = {
  projects?: readonly DesktopProject[]
  /**
   * This session's Codex leases (the P4-32b read seam), forwarded to the
   * transcript so an agent card can name the account its worker holds. Null on
   * an Anthropic-path session, which holds no Codex lease at all.
   */
  leases?: LeaseSnapshot | null
  /** In-session empty-state Welcome context: this session's real Codex pool
   * snapshot (P4-5), read-only (HC1). Null before any pool frame lands. */
  accountsSnapshot: AccountsSnapshot | null
  /** Whether this renderer document is still waiting for its first global pool
   * event; affects only the empty-session Welcome usage presentation. */
  accountsUsagePending: boolean
  /** This session's active pool account (real alias), or null before its snapshot. */
  activeAccount: AccountStatus | null
  /** Active Anthropic subscription account when this session routes Anthropic. */
  activeAnthropicAccount?: AnthropicAccountStatus | null
  /** Dispatch a minted `account.switch` verb (its requestId already assigned by
   * SessionPane, ACCT-5) to this session's sidecar. Absent → the account face
   * stays read-only. */
  onSwitchAccount?: (verb: AccountSwitchMessage) => void
  onSignInAndReconnect?: (accountId: string) => void
  /** Open the Accounts page (the profile popover's "Manage accounts →"). */
  onManageAccounts?: () => void
  /** Request a fresh host-owned account pool when the composer switcher opens. */
  onOpenAccountSwitcher?: () => void
  /** Global most-recent `account.result` (ACCT-5) — SessionPane correlates it by
   * requestId + sessionId against its own in-flight composer switch and toasts
   * the real outcome; no optimistic UI, mirrors AccountsPage's `pendingRef`. */
  accountsLastResult: AccountResultFrame | null
  activeConnection: ConnectionSnapshot
  /** When this session's running turn started, or the source turn of a pending jump.
   * Owned by App (`reduceTurnStarts`) because a pane is unmounted while its
   * session is off screen, and the elapsed clock must survive that. */
  turnStartedAt?: number | null
  activeDescriptor: SessionDescriptor | undefined
  activeLog: RawMessageSessionLog
  onDismissLogNotice?: (notice: string) => void
  /** Main-session current-turn output, independent of the retained raw log. */
  outputTokens?: OutputTokenReading
  /** Git branch for the empty-state meta strip — this session's own
   * `diagnostics.snapshot`, falling back to the session log's `gitBranch`. */
  branch: string | null
  /** Freeze unsent input while main changes this session's checkout. */
  branchSwitchPending?: boolean
  branchSwitchTarget?: string | null
  onSwitchBranch?: (branch: string) => Promise<string | null>
  onFocusBranchChat?: (sessionId: string) => void
  /** Whether this session's tools run sandboxed (`diagnostics.snapshot`), read by
   * the empty-state meta strip's "Start in" column. */
  sandboxed?: boolean
  activeSessionId: SessionId | null
  /** Shell-owned lookup and navigation for completed CreatePeer rows. */
  createdPeerNavigation?: CreatedPeerNavigation | null
  /** Shell-lifetime card/disclosure memory, shared by every pane. */
  toolCardExpansionStore?: ToolCardExpansionStore | null
  /** This pane is the operator's focused one — gates window-level keyboard ownership in a split. */
  isActivePane: boolean
  /** Monotonic request to focus this pane's composer. */
  composerFocusRequest?: number
  /** Cache-backed transcript is currently painted; operational stores stay live-only. */
  preview?: boolean
  /** First focus, pointer-down, or pane dwell lazily restores the real session. */
  onPreviewEngage?: () => void
  /** Stable App-owned message action dispatcher, absent without a live engine. */
  onMessageAction?: MessageActionHandler
  /** What the cached transcript says this session ran on; feeds the rail while
   * no engine exists to report it live. */
  previewRunFacts?: PreviewRunFacts | null
  allowPermission: (requestId: string, applySuggestions?: number[]) => void
  /**
   * The RESOLVED model this session runs, or last ran
   * (`RunControlsSnapshot.model.current`); null before the first snapshot.
   *
   * These four are the DISPLAY seam and deliberately survive the session's
   * engine: they come from `selectLastRunControlsSnapshot`, not the live one, so
   * a disconnected or parked pane still says what it ran on. `runControls` below
   * is the capability seam and does NOT survive it, which is what turns each
   * face read-only instead of blank.
   */
  model: string | null
  /** The model's product name, when the engine gave one. The face shows THIS;
   * `model` above stays the resolved id, which is what `selectContextUsage`
   * matches `modelUsage` on. */
  modelLabel?: string | null
  /** Last snapshot is display-only once the live run-control seam disappears. */
  readOnlyRunControls?: RunControlsSnapshot | null
  /** The session's reasoning-effort tier, or null when running at the provider default. */
  reasoningEffort: string | null
  /** Fast state for the read-only face: true/false when known, null when nothing
   * has reported it or the model cannot do fast (no face either way). */
  fastMode: boolean | null
  /** The engine-resolved window for `model`, the donut's denominator before any
   * turn reports one. Null falls back to `contextUsage.ts`'s default. */
  contextWindow?: number | null
  /** The mode this session is in, or was last in. Display only — the picker is
   * armed by `permissionContext`, which a dead session does not have. */
  lastPermissionMode?: string | null
  /** P4-24c — the live run-controls snapshot (current + real picker options + availability). */
  runControls?: RunControlsSnapshot | null
  /** Per-category context occupancy for the donut popover. */
  contextBreakdown?: ContextBreakdownSnapshot | null
  /** Ask the sidecar to recompute the breakdown (the popover was opened). */
  onRequestContextBreakdown?: () => void
  /** Submit `/compact` for this session. Gated again below by `composerGate`. */
  onCompact?: () => void
  /** The session's rich slash-command catalog (name + description + arg hint) for
   * the composer picker; empty/absent falls the picker back to the names-only list. */
  slashCatalog?: readonly SlashCatalogEntry[]
  /** P4-24c — set this session's model (a value from `runControls.model.options`). */
  onSetModel?: (model: string | null) => void
  /** P4-24c — set this session's reasoning-effort tier (a level, or `auto` to clear). */
  onSetEffort?: (effort: string) => void
  onSetPersistent?: (active: boolean) => void
  /** P4-24c — toggle this session's fast mode on/off. */
  onSetFast?: (active: boolean) => void
  copyForLlm: () => void
  denyPermission: (requestId: string, message?: string) => void
  /** This session's live workers, shown in the top-right subagent dock. */
  workers?: readonly LiveWorkerItem[]
  /** Open this pane's workers/tasks list when the dock needs a dialog fallback. */
  onOpenTasks?: (agentId?: string, workersTab?: boolean) => void
  /** Live engine task mode. Kept outside transcript cards so task state never mutates transcript history. */
  tasksSnapshot?: TasksSnapshot | null
  /**
   * Move ONE running subagent to the background, named by the `tool_use` id its
   * transcript card carries. The card owns this affordance, not the activity
   * byline — see `ActivityIndicator`'s header for why the byline cannot hold it.
   */
  onBackgroundSubagent?: (toolUseId: string) => void
  permissionContext: ReturnType<typeof selectPermissionContext>
  /** P4-43 — the request the shortcuts act on in THIS pane, or null. A split
   * workspace renders one queue per pane, and only the active pane's card may
   * take focus and register the listener, which acts solely on that request.
   * Absent = no card here owns the keyboard, which is the safe default. */
  permissionKeyTargetRequestId?: string | null
  permissionQueue: ReturnType<typeof selectPermissionQueue>
  /** Hide a card locally, keeping the request live engine-side (the card's
   * "Keep pending" footer lane). Esc refuses instead, per the prototype.
   * Absent = the card offers no such lane. */
  snoozePermission?: (requestId: string) => void
  /** P4-11 — the pending ExitPlanMode review, or `null`; drives PlanBar/PlanPanel. */
  planReview: PlanReview | null
  /** Submits a mode selection for the pending plan-review request. */
  onApprovePlan: (mode: PlanApprovalMode) => void
  /** Denies the plan-review request with feedback (real "keep planning"). */
  onRevisePlan: (message: string) => void
  /** P4-20 — the pending AskUserQuestion request, or `null`; drives AskQuestionFlow. */
  askQuestion: AskQuestionReview | null
  pendingQuestions?: QuestionSnapshot
  pendingQuestionsSuspended?: boolean
  onReplyPendingQuestions?: (batch: QuestionReplyBatch) => Promise<void>
  onDismissPendingQuestion?: (request: QuestionDismiss) => Promise<void>
  askDraft?: AskQuestionDraft
  onAskDraftChange?: (draft: AskQuestionDraft) => void
  /** Session-wide requests still awaiting an answer, this question included.
   * Optional like the sibling card's `pendingCount`; absent reads as "nothing
   * queued behind this", which is what the kicker shows below two. */
  askPendingCount?: number
  /** Sends the answer via the `answerQuestions` verb (index selection + freeform). */
  onAnswerQuestions: (answers: AskUserQuestionAnswer[]) => void
  /** Declines the AskUserQuestion request (reuses the permission deny path). */
  onCancelQuestions: () => void
  onChatQuestions?: (message: string) => void
  prompt: string
  olderDraftRestored?: boolean
  restorePermission: (requestId: string) => void
  /**
   * P4-36 transcript mode: show THIS pane's hidden tier (`isSynthetic` rows),
   * dimmed. Owned by App per session and toggled from the session actions menu;
   * defaults to the ordinary transcript.
   */
  revealHidden?: boolean
  /**
   * Where this session's reader was when the pane last held it, or null for a
   * session this window has not shown yet. Owned by App (`transcriptScrollMemory`)
   * because a pane is unmounted while its session is off screen, exactly like
   * `turnStartedAt`. Read once, at bind.
   */
  scrollAnchor?: TranscriptScrollAnchor | null
  /** Report the reading position back, on every scroll of this pane. */
  onScrollAnchorChange?: (anchor: TranscriptScrollAnchor) => void
  /** A read further back is running for this session. */
  historyLoadEarlierPending?: boolean
  /** App retains this across tab switches so opening a pane cannot retry forever. */
  historyLoadEarlierAttempted?: boolean
  /** What to say about this session's last read that did not work. */
  historyLoadEarlierFailure?: string | null
  historyLoadEarlierUnavailable?: string | null
  /**
   * Read further back into this session's transcript. Owned by App because the
   * answer arrives as a frame, and a pane is unmounted while its session is off
   * screen. ABSENT on a pane with no engine to ask, which is what withholds the
   * control from the boundary row.
   */
  onLoadEarlierHistory?: () => void
  setPermissionMode: (mode: PermissionSetModeMode) => void
  setPrompt: (value: string, reason?: DraftWriteReason, restoredPastes?: PasteEntry[]) => void
  submit: (event: FormEvent<HTMLFormElement>) => void
  retryTurn?: (text: string, resultId: string) => void | TurnRetryResult | Promise<TurnRetryResult>
  onRetryBlockChange?: (sessionId: SessionId, blocker: NotificationRetryBlocker, blocked: boolean) => void
  /** Real @-mention sources for this session (agents; files need a read-seam). */
  mentionItems: MentionItem[]
  /** Collapsed pastes held aside for this session, oldest first. */
  pastes: PasteEntry[]
  /** Images attached from the clipboard or picker for this session. */
  images?: ImageAttachment[]
  onAttachImage?: (attachment: Omit<ImageAttachment, 'id'>) => void
  onRemoveImage?: (id: number) => void
  /** One native-picker file, held as a main-issued opaque token. */
  fileAttachment?: FileAttachment | null
  onAttachFile?: (attachment: FileAttachment) => void
  onRemoveFile?: () => void
  /** CC-16 — a prompt submitted before the engine could accept it. The cold-spawn
   * row is presentation metadata; every pending prompt still blocks a second hold. */
  pendingSubmit?: PendingSubmit | null
  projectRoute?: ProjectRouteSnapshot | null
  onProjectRouteChoice?: (choice: ProjectRouteChoice) => void
  /** D1a — messages this session has waiting for its running response, oldest
   * first. Display only: they stay out of the transcript until delivered. */
  queuedPrompts?: readonly QueuedPromptItem[]
  recoveredPrompts?: readonly QueuedPromptItem[]
  recoveredPromptCount?: number
  onReviewRecoveredPrompt?: ((id: string) => void) | null
  onRemoveRecoveredPrompt?: ((id: string) => void) | null
  /** A desktop `/clear` or `/new` request is creating its destination chat. */
  desktopCommandPending?: boolean
  /** D1b — take every waiting message back into the composer. The pane always
   * passes it; what hides the control is having nothing waiting, since the rows
   * and the control are rendered together. */
  onRecallQueuedPrompts?: (() => void) | null
  /** Bug fix — hands `pendingSubmit` back to the composer without sending it.
   * `stopTurn` calls this so Stop cancels a queued prompt along with the turn,
   * instead of the CC-16 drain firing it as a fresh turn the instant the
   * abort's `turn.status(false)` re-enables input. */
  releasePendingSubmit: () => void
  /** Prior submitted prompts for ↑/↓ recall (per session, newest last). */
  history: string[]
  /** App-owned per-session navigation, including the draft saved by ↑ recall. */
  historyNav: HistoryNav
  onHistoryNavChange: (nav: HistoryNav) => void
  /** Store a large paste as a collapsed chip and splice its token in at the
   * composer caret (`selectionStart`/`selectionEnd`); absent selection appends. */
  onPaste: (
    content: string,
    selectionStart?: number,
    selectionEnd?: number,
  ) => void
  /** Remove ONE collapsed paste: cut the occurrence starting at `at` (the live
   * position of the pill the user clicked, so a duplicated token removes the
   * right one). Pruning drops the stored text once no reference is left. */
  onRemovePaste: (entry: PasteEntry, at: number) => void
  transcript: TranscriptState
  transportError: string | null
}
