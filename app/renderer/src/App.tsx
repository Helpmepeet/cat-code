import { ExternalLinkRecovery } from './ExternalLinkRecovery.js'
import { RoutingStorageRecovery } from './RoutingStorageRecovery.js'
import type { RoutingStorageHealth } from '../../shared/projectRouting.js'
import { isDefiniteLocalSendRefusal } from './localSendFailure.js'
import { useContext } from 'react'
import { isTurnRunning } from './appModel.js'
import { TranscriptModeContext } from './transcriptMode.js'
import { LidClosedProvider, LidClosedNotice } from './LidClosedMode.js'
import { selectObservedProposal } from './observedProposal.js'
import { ScheduledTasksPage } from './ScheduledTasksPage.js'
import { UsagePage } from './UsagePage.js'
import { initialUsageDashboardState, initialUsageSelection, reduceUsageDashboard } from './usageDashboardState.js'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type ComponentProps,
} from 'react'
import { getBridge } from './bridge.js'
import { subscribeToServerFrames } from './serverFrameSubscription.js'
import { useNotificationVisibility } from './notificationVisibility.js'
import { parseNotificationOpenEvent } from '../../shared/notificationNavigation.js'
import { newChatWorkspaces } from './newChatWorkspaces.js'
import { requestSessionMove } from './sessionMoveAction.js'
import type { ProjectRouteSnapshot } from '../../shared/projectRouting.js'
import { buildDebugShellStateSnapshot } from './debugStateReport.js'
import { PermissionQueue } from './PermissionQueue.js'
import {
  buildAllowResponse,
  buildDenyResponse,
  createPermissionState,
  reducePermissionState,
  selectPendingPermissionCount,
  selectPermissionContext,
  selectPermissionQueue,
  selectVisiblePermission,
} from './permissionState.js'
import {
  selectNonPlanPermissionQueue,
  PLAN_APPROVE_OPTIONS,
  selectPlanReview,
} from './planState.js'
import {
  selectAskQuestion,
  selectGenericPermissionQueue,
} from './askQuestionState.js'
import { AskQuestionFlow } from './AskQuestionFlow.js'
import { PlanBar, PlanPanel } from './PlanPanel.js'
import { useToast } from './toastContext.js'
import { disposeComputerWindowCaptures } from './useComputerWindowCaptures.js'
import { captureFilePaneScroll, disposeFilePaneSession, getFilePaneSession, paneTargetLabel, requestOpenFile, toggleFilePane, useFilePaneSession } from './filePaneState.js'
import { installBrowserPaneSubscription } from './browserPaneState.js'
import { newestPaneFilePath, paneFileIndex } from './transcriptPaneFiles.js'
import { FilePaneFilesContext } from './filePaneFilesContext.js'
import { peekWorkspaceFileAvailability, requestWorkspaceFileAvailability, subscribeWorkspaceFileAvailability } from './workspaceFileAvailabilityQueue.js'
import { normalizeLocalhostPreviewUrl } from '../../shared/filePreview.js'
import { selectNestedTranscriptRows } from './transcriptProjector.js'
import { requestDiagnosticsSave } from './diagnosticsSaveAction.js'
import {
  activeAfterPaneChange,
  createShellState,
  reduceShellState,
  selectPaneSessions,
  selectPeerOpenUnseen,
  withReloadedStopAttempts,
  type ShellState,
} from './shellState.js'
import {
  classifyStopResult,
  NO_STOP_ATTEMPTS,
  selectStopNotices,
  type StopAttemptAction,
  type StopOutcome,
} from './stopAttempts.js'
import { readPeerOpensSeen, writePeerOpensSeen } from './peerOpensSeen.js'
import {
  attemptRosterBootstrap,
  createRosterBootstrapState,
  mergeRosterSnapshot,
  reduceRosterBootstrapState,
} from './rosterBootstrap.js'
import { deriveTabVisualState } from './tabStatus.js'
import { sessionStatusVisual } from './sessionStatusVisual.js'
import {
  dismissSession,
  dismissSessionAndRequestStop,
  isSessionDismissed,
  loadSessionDismissalPreferences,
  reopenSession,
  resolveDismissiblePendingSubmit,
  saveSessionDismissalPreferences,
  type SessionDismissals,
} from './sessionDismissal.js'
import { TabBar, type TabBarEntry, type TabModel } from './TabBar.js'
import { SidePaneShell } from './SidePaneShell.js'
import {
  createTabNavigation,
  applyForegroundSelectionIfCurrent,
  claimForegroundSelection,
  createForegroundSelectionClaim,
  isForegroundSelectionCurrent,
  isSessionSelected,
  reduceTabNavigation,
  selectedPage,
  selectedSessionId,
  supersedeForegroundSelection,
  type PageTab,
} from './pageTabNavigation.js'
import { Sidebar } from './Sidebar.js'
import { CreateProjectDialog } from './CreateProjectDialog.js'
import { createProjectsState, reduceProjectsState } from './projectsState.js'
import {
  INITIAL_SESSION_WORK_STATE,
  OpenTabSessionsContext,
  reduceSessionWork,
  selectSessionWorkMark,
  SessionWorkMarksContext,
  type SessionWorkMark,
} from './sessionWorkState.js'
import { selectShellDescriptors } from './sidebarState.js'
import {
  createArchivedSessions,
  readArchivedSessionsFromStorage,
  reduceArchivedSessionsReconciled,
  reduceSessionArchived,
  reduceSessionUnarchived,
  selectArchivedSidebarRows,
  writeArchivedSessionsToStorage,
  type ArchivedSessions,
} from './sidebarArchivedSessions.js'
import { defaultViewPreferenceStorage } from './viewPreference.js'
import {
  canExecuteDesktopNewChat,
  isDesktopNewChatCommand,
} from './desktopChatCommands.js'
import { CommandPalette } from './CommandPalette.js'
import { ScriptInspector } from './ScriptInspector.js'
import { buildPaletteItems, type PaletteItem } from './commandPaletteModel.js'
import { applyServerFrameBatch, batch, withBatch } from './serverFrameBatch.js'
import { removeSessionKey, type SessionRemoved } from './sessionRemoval.js'
import {
  type RawMessageSessionLog,
  createRawMessageLogState,
  reduceRawMessageLog,
  selectRawMessageLog,
} from './rawMessageLog.js'
import { retainToolText } from './retainedToolText.js'
import {
  type TranscriptState,
  createTranscriptState,
  selectHasHiddenRows,
  selectTranscriptRows,
} from './transcriptProjector.js'
import {
  type PreviewTranscriptState,
  applyPreviewHandover,
  claimLazyRestore,
  createPreviewTranscriptState,
  hasPreviewTranscript,
  openPreloadedPreview,
  previewGeneratedImageFrames,
  reduceLiveTranscriptState,
  reducePreviewTranscriptState,
  selectPaneTranscript,
} from './previewTranscriptState.js'
import {
  STARTUP_PRELOAD_MAX_SESSIONS,
  calculateStartupPreloadCapacity,
  estimateProjectedPreviewBytes,
  runStartupTranscriptPreload,
  selectStartupPreloadCandidates,
} from './sessionPreload.js'
import {
  type MessageActionHandler,
} from './TranscriptView.js'
import {
  createTranscriptScrollMemoryState,
  reduceTranscriptScrollMemoryState,
  selectTranscriptScrollAnchor,
  type TranscriptScrollAnchor,
  type TranscriptScrollMemoryState,
} from './transcriptScrollMemory.js'
import {
  createHistoryLoadEarlierState,
  reduceHistoryLoadEarlierState,
  selectHistoryLoadEarlierFailure,
  selectHistoryLoadEarlierUnavailable,
  selectHistoryLoadEarlierPending,
  type HistoryLoadEarlierState,
} from './historyLoadEarlierState.js'
import {
  parseSlashDraft,
} from './slashCommandPickerModel.js'
import {
  buildSubmitPrompt,
  createFileAttachmentState,
  createHistoryState,
  createImageAttachmentState,
  createPasteState,
  createPendingSubmitState,
  createRetainedSubmitState,
  createTransportErrorState,
  foldRecalledPrompts,
  formatPasteRef,
  PENDING_SUBMIT_RELEASED_MESSAGE,
  planSessionSubmit,
  reduceHistoryPushed,
  reduceFileAttachmentRemoved,
  reduceFileAttachmentSelected,
  reduceImageAttachmentAdded,
  reduceImageAttachmentRemoved,
  reducePasteAdded,
  reducePasteStateForDraftWrite,
  reducePendingSubmitCleared,
  reducePendingSubmitHeld,
  reduceRetainedSubmitCleared,
  reduceRetainedSubmitHeld,
  reduceSubmitAnswers,
  reduceSessionImagesReplaced,
  reduceSessionImagesRestored,
  reduceSessionFileAttachmentRestored,
  reduceSessionPastesCleared,
  reduceSessionPastesRestored,
  removePasteOccurrence,
  reduceTransportErrorCleared,
  reduceTransportErrorSet,
  restoreSelectedPrompt,
  applyRefusedSubmitRestoration,
  restoreDraftWithPending,
  expandPasteRefs,
  selectAgentMentionItems,
  selectFileAttachment,
  selectHistory,
  selectImageAttachments,
  selectPendingSubmit,
  selectSessionPasteList,
  selectSessionPasteState,
  selectTransportError,
  type DraftWriteReason,
  type FileAttachmentState,
  type HistoryState,
  type HistoryNav,
  EMPTY_HISTORY_NAV,
  type ImageAttachmentState,
  type PasteEntry,
  type PasteState,
  type PendingSubmitState,
  type RetainedSubmit,
  type RetainedSubmitState,
  type TransportErrorState,
} from './composerState.js'
import { retrySendBlocked, retryComposerBlocked, type NotificationRetryBlocker } from './turnFailure.js'
import { reconcileShownSession } from './shownSession.js'
import {
  connectionHasEngine,
  createConnectionState,
  isTerminalConnectionStatus,
  reduceConnectionState,
  selectConnection,
} from './connectionState.js'
import {
  createSettingsState,
  reduceSettingsState,
  selectSettingsSnapshot,
} from './settingsState.js'
import {
  createAgentConfigState,
  reduceAgentConfigState,
  selectAgentConfigSnapshot,
} from './agentConfigState.js'
import {
  createGoalMemoryState,
  reduceGoalMemoryState,
  selectThreadGoalSnapshot,
} from './goalMemoryState.js'
import { selectComposerRail } from './composerRailModel.js'
import {
  createAccountsState,
  reduceAccountsState,
  selectAccountsSnapshot,
  selectActiveAccount,
  selectActiveAnthropicAccount,
  selectGlobalAccountsSnapshot,
  useAccountsPoolPresentationState,
  hasCompleteAccountsUsage,
  matchesChatLoginReconnect,
  type ChatLoginReconnect,
} from './accountsState.js'
import { selectAccountHealthBanner } from './accountHealthBanner.js'
import { selectUnusableProviders } from '../../shared/newChatFallback.js'
import { BannerStack, type BannerNotice } from './BannerStack.js'
import {
  createWorkspaceTrustState,
  reduceWorkspaceTrustState,
  selectWorkspaceTrustError,
  selectWorkspaceTrustSnapshot,
} from './workspaceTrustState.js'
import {
  createDiagnosticsState,
  reduceDiagnosticsState,
  selectDiagnosticsSnapshot,
} from './diagnosticsState.js'
import {
  createRunControlsState,
  reduceRunControlsState,
  selectRunControlsSnapshot,
} from './runControlsState.js'
import {
  createContextBreakdownState,
  reduceContextBreakdownState,
  selectContextBreakdown,
} from './contextBreakdownState.js'
import {
  createSlashCatalogState,
  reduceSlashCatalogState,
  selectSlashCatalog,
} from './slashCatalogState.js'
import {
  createQueuedPromptsState,
  reduceQueuedPromptsState,
  selectQueuedPrompts,
  selectRecoveredPrompts,
  selectRecoveredPromptCount,
} from './queuedPromptsState.js'
import {
  createRemoteSettingsState,
  reduceRemoteSettingsState,
  selectRemoteSettingsSnapshot,
} from './remoteSettingsState.js'
import {
  createTasksState,
  reduceTasksState,
  selectTasksSnapshot,
} from './tasksState.js'
import {
  createSessionsCatalogState,
  filterInteractiveSessionDescriptors,
  groupByWorkspace,
  reduceSessionsCatalogState,
  resolveCreatedPeerSessionRoute,
  resolvePeerNameSessionRoute,
  resolveSessionOpenRoute,
  selectMergedSessionRows,
  selectRowEngineSessionId,
  selectSessionsCatalog,
  withResolvedTitle,
  type MergedSessionRow,
  type SessionOpenRoute,
} from './sessionsCatalogState.js'
import { TasksDialog } from './TasksDialog.js'
import { useSubagentDockObservation } from './subagentDockObservation.js'
import {
  createWorkersState,
  reduceWorkersState,
  selectLiveWorkersSnapshot,
} from './workersState.js'
import {
  AgentFaceRegistryContext,
  AgentFaceRegistryStoreContext,
  useAgentFaceRegistryStore,
} from './agentFace.js'
import {
  createLeaseState,
  reduceLeaseState,
  selectLastMainFailoverAccountId,
  selectLeaseSnapshot,
  selectSessionCodexAccount,
} from './leaseState.js'
import { AccountsPage } from './AccountsPage.js'
import {
  loginVerb,
  oauthAliasVerb,
  oauthCancelVerb,
  oauthPasteCodeVerb,
  selectAccountsNeedingSignIn,
} from './accountsPageModel.js'
import {
  StartupOAuth,
  WorkspaceTrustGate,
  type StartupOAuthView,
} from './StartupSurfaces.js'
import { SessionsPage } from './SessionsPage.js'
import { isWritableSessionRow } from './sessionsPageState.js'
import { MetadataInspector } from './MetadataInspector.js'
import { buildSessionInspectorState } from './sessionInspectorState.js'
import { buildSessionMetadataView } from './messageMetadata.js'
import {
  SessionActionsMenu,
  SessionRenamePopover,
  type SessionActionsAnchor,
} from './SessionActionsMenu.js'
import {
  resolveSessionActions,
  selectSessionMenuActions,
  selectSessionsPageActions,
} from './sessionActions.js'
import { ExportDialog } from './SessionActionDialogs.js'
import {
  buildBulkExportDocument,
  bulkExportSavedMessage,
  describeSaveOutcome,
  exportFileName,
  selectBulkExportOutcome,
  selectExportPreview,
  selectLatchedExportPreview,
  type BulkExportRequest,
  type LatchedExportPreview,
} from './sessionActionDialogState.js'
import {
  createSessionActionRuntimeState,
  reduceSessionActionRuntimeState,
  selectLatestSessionActionError,
  selectLatestSessionActionResult,
} from './sessionActionRuntimeState.js'
import {
  classifyRecallAnswer,
  createRecallRequests,
  createVerbAckResultState,
  forgetRecallRequests,
  recallDeliveryFailureNotice,
  reduceVerbAckResultState,
  releaseRecallRequest,
  selectLatestVerbAckResult,
  takeRecallErrorRequest,
  trackRecallRequest,
  verbAckErrorToast,
} from './verbAckResultState.js'
import type { RecallRequests } from './verbAckResultState.js'
import { SettingsShell } from './SettingsShell.js'
import { selectSettingsProjectBinding } from './settingsProjectBinding.js'
import { PROTOCOL_VERSION } from '../../shared/protocol.js'
import type {
  AccountVerbMessage,
  LiveWorkerItem,
  PermissionResponseInput,
  RecalledPrompt,
  RemoteVerbMessage,
  SessionActionVerbMessage,
  SessionId,
} from '../../shared/protocol.js'
import type {
  HostEvent,
  SessionDescriptor,
} from '../../shared/hostApi.js'
import {
  buildDebugExport,
  claimOAuthContextForAccountLogin,
  hostErrorMessage,
  reducePromptDrafts,
  reduceTurnStarts,
  type TurnStart,
  selectPromptDraft,
  sendPermissionResponse,
  shouldShowAnthropicPoolAccount,
  settleOAuthSubmitStatus,
  shouldShowFirstRunOAuth,
  type OAuthContext,
  type OAuthSubmitStatus,
  type PromptDraftState,
} from './appModel.js'
import {
  readOlderPromptDraftsFromStorage,
  readPromptDraftsFromStorage,
  writePromptDraftsToStorage,
} from './promptDraftPersistence.js'
import { SessionPane } from './SessionPane.js'
import type { AskQuestionDraft } from './askQuestionFlowModel.js'
import { createPendingQuestionsState, reducePendingQuestionsState } from './pendingQuestionsState.js'
import { sendQuestionVerb } from './sendQuestionVerb.js'
import { forgetQuestionDrafts } from './pendingQuestionDrafts.js'
import {
  createToolCardExpansionStore,
  type ToolCardExpansionStore,
} from './toolCardExpansion.js'
import { errorMessage } from './appModel.js'
import { createOutputTokenState, reduceOutputTokenState, selectOutputTokens } from './outputTokenState.js'

// Perf F3 (2026-07-08): batch-folding reducer variants, defined at module scope
// so their identity is stable across renders. A batched server-frame delivery is
// folded into each store in ONE dispatch (`applyServerFrameBatch`); single
// actions still pass straight through, so every other dispatch site is unchanged.
const reducePermissionStateBatched = withBatch(reducePermissionState)
const reducePendingQuestionsStateBatched = withBatch(reducePendingQuestionsState)
const reduceConnectionStateBatched = withBatch(reduceConnectionState)
const reduceSettingsStateBatched = withBatch(reduceSettingsState)
const reduceAgentConfigStateBatched = withBatch(reduceAgentConfigState)
const reduceGoalMemoryStateBatched = withBatch(reduceGoalMemoryState)
const reduceTasksStateBatched = withBatch(reduceTasksState)
const reduceWorkersStateBatched = withBatch(reduceWorkersState)
const reduceLeaseStateBatched = withBatch(reduceLeaseState)
const reduceAccountsStateBatched = withBatch(reduceAccountsState)
const reduceWorkspaceTrustStateBatched = withBatch(reduceWorkspaceTrustState)
const reduceDiagnosticsStateBatched = withBatch(reduceDiagnosticsState)
const reduceRunControlsStateBatched = withBatch(reduceRunControlsState)
const reduceContextBreakdownStateBatched = withBatch(reduceContextBreakdownState)
const reduceSlashCatalogStateBatched = withBatch(reduceSlashCatalogState)
const reduceQueuedPromptsStateBatched = withBatch(reduceQueuedPromptsState)
/** Stable empty notice list so a healthy pool re-renders nothing (P4-50). */
const EMPTY_BANNERS: readonly BannerNotice[] = []
/** Stable identity so a session with no worker snapshot never re-renders. */
const EMPTY_WORKERS: readonly LiveWorkerItem[] = []
  /** Stable identity for the pre-first-turn map, so the initial state is one object. */
const EMPTY_TURN_STARTS: ReadonlyMap<SessionId, TurnStart> = new Map()

/** Renderer-minted correlation id for a run-control verb (T5a-analog; echoed on
 * `run-control.result`). A UX field, not a security one — the sidecar bounds it. */
const newRequestId = (): string => crypto.randomUUID()
const TOASTED_ACTION_REQUEST_CAP = 512
function rememberToastedActionRequest(seen: Set<string>, requestId: string): void {
  seen.add(requestId)
  while (seen.size > TOASTED_ACTION_REQUEST_CAP) {
    const oldest = seen.values().next().value
    if (oldest === undefined) return
    seen.delete(oldest)
  }
}
const reduceRemoteSettingsStateBatched = withBatch(reduceRemoteSettingsState)
const reduceSessionsCatalogStateBatched = withBatch(reduceSessionsCatalogState)
const reduceSessionActionRuntimeStateBatched = withBatch(
  reduceSessionActionRuntimeState,
)
const reduceVerbAckResultStateBatched = withBatch(reduceVerbAckResultState)

/** Which surface raised the session-actions overlay. The TabBar ⋯, a sidebar
 * row ⋮ and the Sessions page's row ⋯ share one piece of state, and only the
 * sidebar-anchored case may hold the sidebar open (P4-33). `sessions-page` is a
 * third entry point (P4-29) and deliberately does not pin the rail: the menu is
 * anchored on the page, not on the sidebar. */
type SessionActionsOrigin = 'sidebar' | 'tab' | 'sessions-page'

/** The renderer's own storage, or null where it does not exist or throws on
 * access (SSR, a locked-down window). The `Sidebar.tsx` `defaultOrderStorage`
 * idiom. */
function defaultPromptDraftStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage
  } catch {
    return null
  }
}

// A long-lived shell callback can keep every variable captured by *any*
// closure in its render alive. Keep the history snapshots on the render path
// and let event handlers read the last committed version through a stable ref.
function useCommittedValue<T>(value: T) {
  const ref = useRef(value)
  useLayoutEffect(() => { ref.current = value }, [value])
  return ref
}

export function App() {
  useEffect(() => {
    if (typeof window.catcode.browserPaneSnapshot === 'function' && typeof window.catcode.onBrowserPane === 'function') return installBrowserPaneSubscription()
  }, [])
  const { mode: transcriptMode } = useContext(TranscriptModeContext)
  const [usageDashboard, dispatchUsageDashboard] = useReducer(reduceUsageDashboard, initialUsageDashboardState)
  const [usageSelection, setUsageSelection] = useState(initialUsageSelection)
  const pendingDeliveryStateAcksRef = useRef<Array<{ sessionId: SessionId; sequence: number; deliveryAttempt: number; streamEpoch: string; traceId: string }>>([])
  const pendingDeliveryCommitAcksRef = useRef<Array<{ sessionId: SessionId; sequence: number; deliveryAttempt: number; streamEpoch: string; traceId: string }>>([])
  const [state, dispatch] = useReducer(
    reduceRawMessageLog,
    undefined,
    createRawMessageLogState,
  )
  const [outputTokens, dispatchOutputTokens] = useReducer(
    reduceOutputTokenState,
    undefined,
    createOutputTokenState,
  )
  const [transcript, dispatchSessionEvent] = useReducer(
    reduceLiveTranscriptState,
    undefined,
    createTranscriptState,
  )
  const [previewTranscript, dispatchPreviewTranscript] = useReducer(
    reducePreviewTranscriptState,
    undefined,
    createPreviewTranscriptState,
  )
  const logRef = useCommittedValue(state)
  const transcriptRef = useCommittedValue(transcript)
  const previewTranscriptRef = useCommittedValue(previewTranscript)
  const [permissions, dispatchPermission] = useReducer(
    reducePermissionStateBatched,
    undefined,
    createPermissionState,
  )
  const toast = useToast()
  const [routingStorageHealth, setRoutingStorageHealth] = useState<RoutingStorageHealth>({ status: 'healthy', code: null })
  const [pendingQuestions, dispatchPendingQuestions] = useReducer(reducePendingQuestionsStateBatched, undefined, createPendingQuestionsState)
  const [questionDrafts, setQuestionDrafts] = useState<Partial<Record<SessionId, Record<string, AskQuestionDraft>>>>({})
  useEffect(() => {
    setQuestionDrafts(current => {
      let changed = false
      const next: typeof current = {}
      for (const [key, drafts] of Object.entries(current)) {
        if (!drafts) continue
        const sessionId = key as SessionId
        const pendingIds = new Set(permissions.sessions[sessionId]?.pending.map(item => item.requestId) ?? [])
        const kept = Object.fromEntries(Object.entries(drafts).filter(([requestId]) => pendingIds.has(requestId)))
        if (Object.keys(kept).length !== Object.keys(drafts).length) changed = true
        if (Object.keys(kept).length > 0) next[sessionId] = kept
      }
      return changed ? next : current
    })
  }, [permissions])
  // CC-84 — unsent composer text survives a reload. The draft is the only state
  // in the window the engine has never seen and cannot replay, and the app's own
  // crash recovery reloads the document (`app/main/main.ts` `render-process-gone`),
  // so the healing path used to destroy it. Renderer-local, best-effort
  // (`promptDraftPersistence.ts`).
  const [promptDrafts, setPromptDrafts] = useState<PromptDraftState>(
    () => readPromptDraftsFromStorage(defaultPromptDraftStorage()) ?? {},
  )
  const [olderRestoredDrafts, setOlderRestoredDrafts] = useState(
    () => readOlderPromptDraftsFromStorage(defaultPromptDraftStorage()),
  )
  const olderRestoredDraftsRef = useRef(olderRestoredDrafts)
  olderRestoredDraftsRef.current = olderRestoredDrafts
  const clearOlderDraftNotice = useCallback((sessionId: SessionId) => {
    if (!olderRestoredDraftsRef.current[sessionId]) return
    const next = { ...olderRestoredDraftsRef.current }
    delete next[sessionId]
    olderRestoredDraftsRef.current = next
    setOlderRestoredDrafts(next)
  }, [])
  const promptDraftsRef = useRef(promptDrafts)
  promptDraftsRef.current = promptDrafts
  const [pasteState, setPasteState] = useState<PasteState>(createPasteState)
  const pasteStateRef = useRef(pasteState)
  pasteStateRef.current = pasteState
  const [historyNavigation, setHistoryNavigation] = useState<Partial<Record<SessionId, HistoryNav>>>({})
  const historyNavigationRef = useRef(historyNavigation)
  historyNavigationRef.current = historyNavigation
  // Held input has not reached the engine. Keep its text in draft recovery until
  // it is sent or returned to the composer; reloads never replay it automatically.
  const [pendingSubmits, setPendingSubmits] = useState<PendingSubmitState>(createPendingSubmitState)
  const pendingSubmitsRef = useRef(pendingSubmits)
  pendingSubmitsRef.current = pendingSubmits
  const updatePromptDrafts = useCallback(
    (update: (current: PromptDraftState) => PromptDraftState, preserveOlderNotice = false): void => {
      const next = update(promptDraftsRef.current)
      if (!preserveOlderNotice) {
        for (const [id, text] of Object.entries(olderRestoredDraftsRef.current)) {
          if (next[id as SessionId] !== text) clearOlderDraftNotice(id as SessionId)
        }
      }
      promptDraftsRef.current = next
      setPromptDrafts(next)
    },
    [],
  )
  const selectRecoveryDraft = useCallback((drafts: PromptDraftState, sessionId: SessionId): string => {
    const navigation = historyNavigationRef.current[sessionId]
    return navigation?.index != null ? navigation.savedDraft : selectPromptDraft(drafts, sessionId)
  }, [])
  // Persist the bounded record for every edit.
  useEffect(() => {
    writePromptDraftsToStorage(defaultPromptDraftStorage(), promptDrafts, pasteState, {
      pendingSubmits, historyNavigation, olderRestoredDrafts,
    })
  }, [promptDrafts, pasteState, pendingSubmits, historyNavigation, olderRestoredDrafts])
  // A reload or a quit can precede the save effect. `pagehide` still allows a
  // synchronous write, so the pending one is flushed there.
  useEffect(() => {
    const storage = defaultPromptDraftStorage()
    if (!storage || typeof window === 'undefined') return
    const flush = () => writePromptDraftsToStorage(
      storage, promptDraftsRef.current, pasteStateRef.current, {
        pendingSubmits: pendingSubmitsRef.current,
        historyNavigation: historyNavigationRef.current,
        olderRestoredDrafts: olderRestoredDraftsRef.current,
      },
    )
    window.addEventListener('pagehide', flush)
    return () => window.removeEventListener('pagehide', flush)
  }, [])
  // Composer attachments and sent history stay per session across pane remounts.
  const [imageAttachmentState, setImageAttachmentState] =
    useState<ImageAttachmentState>(createImageAttachmentState)
  const [fileAttachmentState, setFileAttachmentState] =
    useState<FileAttachmentState>(createFileAttachmentState)
  const [branchSwitchPendingSessions, setBranchSwitchPendingSessions] = useState<ReadonlySet<SessionId>>(() => new Set())
  const [notificationRetryLocalBlocks, setNotificationRetryLocalBlocks] = useState<
    Partial<Record<SessionId, { attachments: number; folder: boolean }>>
  >({})
  const changeNotificationRetryBlock = useCallback((sessionId: SessionId, blocker: NotificationRetryBlocker, blocked: boolean) => {
    setNotificationRetryLocalBlocks(current => {
      const previous = current[sessionId] ?? { attachments: 0, folder: false }
      const next = blocker === 'attachment'
        ? { ...previous, attachments: Math.max(0, previous.attachments + (blocked ? 1 : -1)) }
        : { ...previous, folder: blocked }
      if (next.attachments === previous.attachments && next.folder === previous.folder) return current
      if (!next.attachments && !next.folder) {
        const cleared = { ...current }
        delete cleared[sessionId]
        return cleared
      }
      return { ...current, [sessionId]: next }
    })
  }, [])
  // Host close events can precede the switch reply. Keep the source's spatial
  // slot until the reply can replace it, rather than letting roster repair
  // choose another tab or move the shown pane in between.
  const branchSwitchSourcesRef = useRef(new Map<SessionId, SessionDescriptor>())
  const [branchSwitchTargets, setBranchSwitchTargets] = useState<Partial<Record<SessionId, string>>>({})
  const [branchSeeds, setBranchSeeds] = useState<Partial<Record<SessionId, string>>>({})
  const [composerFocusRequests, setComposerFocusRequests] = useState<
    Partial<Record<SessionId, number>>
  >({})
  const [historyState, setHistoryState] = useState<HistoryState>(createHistoryState)
  const [projectsState, dispatchProjects] = useReducer(reduceProjectsState, undefined, createProjectsState)
  const projects = projectsState.projects
  const [createProjectOpen, setCreateProjectOpen] = useState(false)
  const [projectRoutes, setProjectRoutes] = useState<Record<SessionId, ProjectRouteSnapshot>>({})
  const projectRoutesRef = useRef(projectRoutes)
  const [desktopCommandPending, setDesktopCommandPending] = useState<
    ReadonlySet<SessionId>
  >(() => new Set())
  const desktopCommandPendingRef = useRef(new Set<SessionId>())
  // D5 — a submit the sidecar refuses (the mid-turn depth cap is the reachable
  // case) used to leave the composer empty and the images gone: `↑` history is
  // text-only, so the attachments had no recovery path at all. The submitted
  // message is retained HERE across the optimistic clear, keyed by the
  // correlation id that went out with it, and handed back when its OWN answer
  // says it was refused (`reduceSubmitAnswers`). A ref, not state: nothing
  // renders it, and the frame subscription below is mounted once with no deps,
  // so a state value read inside it would always be the first one.
  const retainedSubmitsRef = useRef<RetainedSubmitState>(
    createRetainedSubmitState(),
  )
  const refusedSubmitPrefixesRef = useRef(
    new Map<SessionId, import('./composerState.js').RefusedDraftRestoreState>(),
  )
  // D1b — recall requests this page is waiting on or has answered, each against
  // the session it was asked for. A ref for the same reason as the one above, and
  // the reason it exists at all is the replay ring: a `prompt-recall.result` is
  // request-scoped, so only the page that asked may act on it. It keeps ANSWERED
  // ids for one more frame because a recall can correct its own answer
  // (`classifyRecallAnswer`). The session is what lets a request be released when
  // the row it belongs to goes away (`forgetRecallRequests`).
  const recallRequestsRef = useRef<RecallRequests>(createRecallRequests())
  // Bug fix — per-session (was one app-wide string shown on every pane
  // regardless of which session actually failed; `selectTransportError`
  // resolves it for the pane it belongs to).
  const [transportErrors, setTransportErrors] = useState<TransportErrorState>(
    createTransportErrorState,
  )
  const [shellError, setShellError] = useState<string | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [scriptInspectorSessionId, setScriptInspectorSessionId] = useState<SessionId | null>(null)
  const closeScriptInspector = useCallback(() => setScriptInspectorSessionId(null), [])
  const [activeSessionId, setActiveSessionId] = useState<SessionId | null>(null)
  const activeSessionIdRef = useRef(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const fileSelectionRef = useRef(0)
  const captureBeforePaneSwitch = useCallback((select: () => void) => {
    const claim = ++fileSelectionRef.current
    const previous = activeSessionIdRef.current
    const finish = () => {
      if (claim === fileSelectionRef.current && activeSessionIdRef.current === previous) select()
    }
    if (previous && getFilePaneSession(previous).open) void captureFilePaneScroll(previous).then(finish, finish)
    else finish()
  }, [])
  const newChatInFlightRef = useRef(false)
  const newManagedChatInFlightRef = useRef(false)
  const emptyChatAttemptedRef = useRef(false)
  // The window's face registries, one per SESSION, mounted at the shell so every
  // surface that draws a worker shares one. The transcript, the subagent dock,
  // the Workers list and a relayed permission card can all show the same worker
  // at the same moment; separate registries would dedupe separately and put that
  // worker on screen twice wearing two different faces.
  //
  // Per session and not per ACTIVE session: one registry for every session spent
  // the ten identity colours across unrelated transcripts, and re-minting it on
  // each switch re-rolled faces on rows that were already settled (the pane can
  // trail the active session while a new one opens). `SessionPane` therefore re-provides
  // its OWN session's registry to its subtree; what stays on the active session
  // here is the shell's own furniture (the Workers list, the ⌘K palette).
  const faceRegistries = useAgentFaceRegistryStore()
  const faceRegistry = faceRegistries.registryFor(activeSessionId)
  // P4-6b — the tab ⋯ actions overflow (SessionActionsMenu) + its MetadataInspector
  // drawer + the inline rename editor. The menu is bound to the session it was
  // OPENED for (the clicked tab's `sessionId`, NOT `activeSessionId`), so it never
  // retargets if the active tab changes while the overlay is open.
  //
  // P4-33 — `origin` records which surface RAISED the overlay. Both the TabBar ⋯
  // and a sidebar row ⋮ set this same state, but only a sidebar-anchored overlay
  // should hold the sidebar open (see `sidebarOverlayOpen`): pinning it for a tab
  // menu would slide the rail out over the transcript for no reason.
  const [sessionActionsTarget, setSessionActionsTarget] = useState<{
    sessionId: SessionId
    anchor: SessionActionsAnchor
    /**
     * P4-29 — opened from a Sessions-page row, whose Rename affordance is the
     * INLINE row editor (the prototype's), not the anchored rename popover the
     * tab/sidebar entry points use. Absent for those two, so they are unchanged.
     */
    fromSessionsPage?: boolean
    /**
     * P4-33 — which surface raised the menu. The ⋯ state is SHARED with the
     * TabBar, so only a sidebar-anchored overlay may pin the rail open.
     */
    origin: SessionActionsOrigin
  } | null>(null)
  const fileMenuPane = useFilePaneSession(sessionActionsTarget?.sessionId ?? '')
  const archiveStorage = useMemo(defaultViewPreferenceStorage, [])
  const [archivedSessions, setArchivedSessions] = useState<ArchivedSessions>(
    () => readArchivedSessionsFromStorage(archiveStorage) ?? createArchivedSessions(),
  )
  useEffect(() => {
    writeArchivedSessionsToStorage(archiveStorage, archivedSessions)
  }, [archiveStorage, archivedSessions])
  // P4-29 — the Sessions page's inline rename request + the confirmed-tag echo.
  const [sessionsRenameRequest, setSessionsRenameRequest] = useState<{
    sessionId: string
  } | null>(null)
  const [sessionsTagEcho, setSessionsTagEcho] = useState<{
    entries: readonly { sessionIds: readonly string[]; tag: string | null }[]
  } | null>(null)
  const [renamingSession, setRenamingSession] = useState<{
    sessionId: SessionId
    anchor: SessionActionsAnchor
    initial: string
    origin: SessionActionsOrigin
  } | null>(null)
  const [metadataOpen, setMetadataOpen] = useState(false)
  // P4-36 — transcript mode, PER SESSION: which sessions currently reveal their
  // hidden tier. Per-session rather than one global flag because tabs persist
  // here, so switching away and back must not silently re-hide what you asked to
  // see (the prototype's single chat view resets on switch, `Chat.jsx:339`,
  // because it has nowhere else to keep it). A view preference only: the rows
  // are already in projector state either way.
  const [revealHiddenSessions, setRevealHiddenSessions] = useState<
    Record<SessionId, true>
  >({})
  // P4-30 — Export is dispatched WHEN the dialog opens,
  // because the dialog's whole job is to show the transcript the sidecar renders.
  // The dialog holds the `requestId` it minted so it displays its OWN result and
  // never another action's (T5a-analog).
  const [exportDialog, setExportDialog] = useState<{
    sessionId: SessionId
    requestId: string
    title: string | null
  } | null>(null)
  // The export result, LATCHED against the request that asked for it. The
  // runtime state keeps only the latest result per session, so without this an
  // unrelated rename/branch result arriving while the dialog is open would blank
  // the transcript back to pending (`selectLatchedExportPreview`).
  const [latchedExport, setLatchedExport] =
    useState<LatchedExportPreview | null>(null)
  const pendingMessageActionsRef = useRef<
    Map<
      SessionId,
      {
        requestId: string
        action: 'edit' | 'branch' | 'fork'
        awaitingReconnect: boolean
      }
    >
  >(new Map())
  const [rosterBootstrap, dispatchRosterBootstrap] = useReducer(
    reduceRosterBootstrapState,
    undefined,
    createRosterBootstrapState,
  )
  const hostSnapshotReady = rosterBootstrap.status === 'ready'
  // The session whose pane is on screen. It trails `activeSessionId` only while
  // the active session has no pane yet (`reconcileShownSession`).
  const [shownSessionId, setShownSessionId] = useState<SessionId | null>(null)
  const [connection, dispatchConnection] = useReducer(
    reduceConnectionStateBatched,
    undefined,
    createConnectionState,
  )
  const [sessionWork, dispatchSessionWork] = useReducer(
    reduceSessionWork,
    INITIAL_SESSION_WORK_STATE,
  )
  // Read by the frame subscription, which outlives any one render: a turn that
  // ends in a session on screen is seen, and the first batch is main's
  // attachment replay (see `SessionWorkAction`).
  const onScreenSessionsRef = useRef<ReadonlySet<SessionId>>(new Set())
  const sessionWorkBaselineTakenRef = useRef(false)
  // Acknowledge UI commitment only after React has committed a render caused by
  // the reducer batch. Dispatch return alone intentionally never satisfies it.
  useEffect(() => {
    getBridge().recordRenderCommit()
    const applied = pendingDeliveryStateAcksRef.current.splice(0)
    for (const entry of applied) {
      getBridge().deliveryAck(entry.sessionId, entry.sequence, entry.deliveryAttempt, entry.streamEpoch, entry.traceId, 'renderer.state.applied')
    }
    const pending = pendingDeliveryCommitAcksRef.current.splice(0)
    for (const entry of pending) {
      // A terminal UI acknowledgement is stronger than a generic React commit:
      // the *active, rendered* session must expose the terminal connection
      // projection produced by its reducer. Background tabs intentionally retain
      // only `renderer.state.applied` evidence instead of claiming visible UI.
      const projected = connection.sessions[entry.sessionId]
      if (activeSessionId !== entry.sessionId || !projected || !isTerminalConnectionStatus(projected.status)) continue
      getBridge().deliveryAck(entry.sessionId, entry.sequence, entry.deliveryAttempt, entry.streamEpoch, entry.traceId, 'renderer.ui.committed')
    }
  })
  // When each session's turn started, held above the panes because a pane only
  // exists while its session is on screen (`reduceTurnStarts`). The panes read
  // their own start from here to tick the activity clock.
  const [turnStarts, setTurnStarts] = useState<ReadonlyMap<SessionId, TurnStart>>(
    EMPTY_TURN_STARTS,
  )
  // Where the reader is in each session's transcript, held above the panes for
  // the same reason `turnStarts` is: a pane is unmounted while its session is
  // off screen, so it cannot remember its own place across a tab switch. A ref
  // rather than state — the pane reports on every scroll event and nothing
  // renders from this, so storing it in state would re-render the window at
  // scroll rate.
  const transcriptScrollMemoryRef = useRef<TranscriptScrollMemoryState>(
    createTranscriptScrollMemoryState(),
  )
  const rememberTranscriptScroll = useCallback(
    (sessionId: SessionId, anchor: TranscriptScrollAnchor): void => {
      transcriptScrollMemoryRef.current = reduceTranscriptScrollMemoryState(
        transcriptScrollMemoryRef.current,
        { type: 'remember', sessionId, anchor },
      )
    },
    [],
  )
  // Which sessions are waiting on a read further back, and what the last one
  // that failed said. State, not a ref: the control on the boundary row renders
  // from it. Held here rather than in the pane for the reason above — a pane is
  // unmounted while its session is off screen, and a read outlives that.
  const [historyLoadEarlier, setHistoryLoadEarlier] =
    useState<HistoryLoadEarlierState>(createHistoryLoadEarlierState)
  const [settings, dispatchSettings] = useReducer(
    reduceSettingsStateBatched,
    undefined,
    createSettingsState,
  )
  const [agentConfig, dispatchAgentConfig] = useReducer(
    reduceAgentConfigStateBatched,
    undefined,
    createAgentConfigState,
  )
  const [goalMemory, dispatchGoalMemory] = useReducer(
    reduceGoalMemoryStateBatched,
    undefined,
    createGoalMemoryState,
  )
  const [accounts, dispatchAccounts] = useReducer(
    reduceAccountsStateBatched,
    undefined,
    createAccountsState,
  )
  const accountsPoolPresentationState = useAccountsPoolPresentationState(
    hasCompleteAccountsUsage(accounts.pool),
  )
  const accountsUsagePending = accountsPoolPresentationState === 'pending'
  const [workspaceTrust, dispatchWorkspaceTrust] = useReducer(
    reduceWorkspaceTrustStateBatched,
    undefined,
    createWorkspaceTrustState,
  )
  const [diagnostics, dispatchDiagnostics] = useReducer(
    reduceDiagnosticsStateBatched,
    undefined,
    createDiagnosticsState,
  )
  const [runControls, dispatchRunControls] = useReducer(
    reduceRunControlsStateBatched,
    undefined,
    createRunControlsState,
  )
  const [contextBreakdown, dispatchContextBreakdown] = useReducer(
    reduceContextBreakdownStateBatched,
    undefined,
    createContextBreakdownState,
  )
  const [slashCatalog, dispatchSlashCatalog] = useReducer(
    reduceSlashCatalogStateBatched,
    undefined,
    createSlashCatalogState,
  )
  // D1a — what each session has waiting for its running response. Rendered at
  // the end of the transcript document but never a transcript ROW: until the
  // engine takes one of these the model has not seen it, so it stays out of
  // `transcriptProjector` and out of history.
  const [queuedPrompts, dispatchQueuedPrompts] = useReducer(
    reduceQueuedPromptsStateBatched,
    undefined,
    createQueuedPromptsState,
  )
  const [remoteSettings, dispatchRemoteSettings] = useReducer(
    reduceRemoteSettingsStateBatched,
    undefined,
    createRemoteSettingsState,
  )
  const [tasks, dispatchTasks] = useReducer(
    reduceTasksStateBatched,
    undefined,
    createTasksState,
  )
  const [sessionsCatalog, dispatchSessionsCatalog] = useReducer(
    reduceSessionsCatalogStateBatched,
    undefined,
    createSessionsCatalogState,
  )
  const sessionsCatalogRef = useRef(sessionsCatalog)
  sessionsCatalogRef.current = sessionsCatalog
  // P4-6b — the WRITE half of the ⋯ menu: the sidecar's `session-action.result`
  // per session (A's reducer, previously unwired). Read by the outcome toast below.
  const [sessionActionRuntime, dispatchSessionActionRuntime] = useReducer(
    reduceSessionActionRuntimeStateBatched,
    undefined,
    createSessionActionRuntimeState,
  )
  // Decision #5 (audit §I.4) — the four verb-ack `.result` frames that had no
  // renderer consumer. A verb's SUCCESS re-broadcasts a snapshot (the UI already
  // updates); a FAILURE mutates nothing, so this reducer records the ack and the
  // outcome toast below surfaces the sidecar's real error — previously silent.
  const [verbAckResult, dispatchVerbAckResult] = useReducer(
    reduceVerbAckResultStateBatched,
    undefined,
    createVerbAckResultState,
  )
  const [workersState, dispatchWorkers] = useReducer(
    reduceWorkersStateBatched,
    undefined,
    createWorkersState,
  )
  // P4-32b — the read-only Codex lease seam (L1). Session-scoped: which account
  // each agent in this session's swarm is leasing right now.
  const [leases, dispatchLease] = useReducer(
    reduceLeaseStateBatched,
    undefined,
    createLeaseState,
  )
  const [tasksOpen, setTasksOpen] = useState(false)
  // A pane dock can open the Workers list even when no single worker is selected.
  const [tasksInitialTab, setTasksInitialTab] = useState<'tasks' | 'workers'>('tasks')
  const [tasksFocusAgentId, setTasksFocusAgentId] = useState<string | null>(null)
  const openTasksDialog = useCallback((agentId?: string, workersTab = false) => {
    setTasksInitialTab(workersTab || agentId ? 'workers' : 'tasks')
    setTasksFocusAgentId(agentId ?? null)
    setTasksOpen(true)
  }, [])
  const closeTasksDialog = useCallback(() => {
    setTasksOpen(false)
    setTasksFocusAgentId(null)
  }, [])
  // P4-34 — cosmetic palette recents are derived from real invocations in this
  // renderer lifetime. No disk store: the prompt explicitly forbids inventing
  // persistence for this convenience list.
  const [recentPaletteItemIds, setRecentPaletteItemIds] = useState<string[]>([])
  // Host-owned OAuth progress is shared by first-run and account-management views.
  const [oauthContext, setOauthContext] = useState<OAuthContext>(null)
  const [oauthStarting, setOauthStarting] = useState(false)
  const [appOAuthProgress, setAppOAuthProgress] = useState<import('../../shared/protocol.js').OAuthLoginProgress | null>(null)
  const chatLoginReconnectRef = useRef<ChatLoginReconnect | null>(null)
  const [oauthProvider, setOauthProvider] = useState<'anthropic' | 'openai'>(
    'anthropic',
  )
  const [oauthCodeStatus, setOauthCodeStatus] = useState<OAuthSubmitStatus>({
    state: 'idle',
  })
  const [oauthAliasStatus, setOauthAliasStatus] = useState<OAuthSubmitStatus>({
    state: 'idle',
  })
  const [tabNavigation, dispatchTabNavigation] = useReducer(
    reduceTabNavigation,
    undefined,
    createTabNavigation,
  )
  const activeView = selectedPage(tabNavigation)
  const [tabPeek, setTabPeek] = useState<true | SessionId | null>(null)
  const pendingPeerTabs = useRef(new Map<SessionId, SessionId>())
  const peerCreatorOnScreen = useRef<SessionId | null>(null)
  const tabPeekTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const peekWorkspaceTabs = useCallback((peerId?: SessionId) => {
    clearTimeout(tabPeekTimer.current)
    setTabPeek(peerId ?? true)
    tabPeekTimer.current = setTimeout(() => setTabPeek(null), 1600)
  }, [])
  useEffect(() => () => clearTimeout(tabPeekTimer.current), [])
  const usageActivatedRef = useRef(false)
  const selectedNavigationSessionId = selectedSessionId(tabNavigation)
  const tabNavigationRef = useRef(tabNavigation)
  tabNavigationRef.current = tabNavigation
  const foregroundSelectionClaimRef = useRef(createForegroundSelectionClaim())
  const openPage = useCallback((page: PageTab) => {
    captureBeforePaneSwitch(() => {
      supersedeForegroundSelection(foregroundSelectionClaimRef.current)
      dispatchTabNavigation({ type: 'open-page', page })
    })
  }, [captureBeforePaneSwitch])
  const closePage = useCallback((page: PageTab) => {
    const selected = tabNavigationRef.current.selected
    if (selected?.kind === 'page' && selected.page === page) {
      supersedeForegroundSelection(foregroundSelectionClaimRef.current)
    }
    dispatchTabNavigation({ type: 'close', target: { kind: 'page', page } })
  }, [])
  // The app-level session roster — a projection of the host control plane's
  // HostEvent stream (REGISTRY §6.1), not a poll loop. Seeded once from
  // listSessions() below, then kept live off subscribeHost.
  const [dismissalSeed] = useState(() => loadSessionDismissalPreferences(defaultPromptDraftStorage()))
  const [dismissalPreferenceError, setDismissalPreferenceError] = useState(dismissalSeed.error)
  const [shell, dispatchShell] = useReducer(
    reduceShell,
    undefined,
    () => ({
      ...createShellState(),
      dismissals: dismissalSeed.entries,
      peerOpensSeen: readPeerOpensSeen(defaultPromptDraftStorage()),
    }),
  )
  useEffect(() => {
    writePeerOpensSeen(defaultPromptDraftStorage(), shell.peerOpensSeen ?? {})
  }, [shell.peerOpensSeen])
  const dockObservedSessions = useMemo(() => selectShellDescriptors(shell), [shell])
  useSubagentDockObservation({ sessions: dockObservedSessions, workers: workersState, tasks, transcript, leases })
  useLayoutEffect(() => {
    setTurnStarts(prev => reduceTurnStarts(prev, connection, shell.byId, Date.now()))
  }, [connection, shell])
  // Mirror the roster so the host-event handler (subscribed once) can read the
  // live order without re-subscribing — used to compute the neighbour tab when
  // the active tab is removed.
  const shellRef = useRef(shell)
  shellRef.current = shell
  const updateDismissals = useCallback((dismissals: SessionDismissals) => {
    setDismissalPreferenceError(saveSessionDismissalPreferences(
      defaultPromptDraftStorage(), dismissals, dismissalSeed.error,
    ))
    const action = { type: 'session-dismissals' as const, dismissals }
    shellRef.current = reduceShellState(shellRef.current, action)
    dispatchShell(action)
  }, [dismissalSeed.error])
  const stopAttemptCounterRef = useRef(0)
  const requestStopAttempt = useCallback((sessionId: SessionId): number => {
    const attempt = ++stopAttemptCounterRef.current
    dispatchShell({ type: 'stop-requested', sessionId, attempt })
    return attempt
  }, [])
  const settleStopAttempt = useCallback((sessionId: SessionId, attempt: number, outcome: StopOutcome) => {
    dispatchShell({ type: 'stop-settled', sessionId, attempt, outcome })
  }, [])
  const deliberatelyReopen = useCallback((session: SessionDescriptor) => {
    cancelledRestoresRef.current.delete(session.appSessionId)
    updateDismissals(reopenSession(shellRef.current.dismissals ?? [], session))
    dispatchShell({ type: 'event', event: { type: 'session-status', session } })
  }, [updateDismissals])
  useEffect(() => {
    if (shell.dismissals === dismissalSeed.entries) return
    setDismissalPreferenceError(saveSessionDismissalPreferences(
      defaultPromptDraftStorage(), shell.dismissals ?? [], dismissalSeed.error,
    ))
  }, [shell.dismissals, dismissalSeed.entries, dismissalSeed.error])
  const toolCardExpansionStoreRef = useRef<ToolCardExpansionStore | null>(null)
  toolCardExpansionStoreRef.current ??= createToolCardExpansionStore()
  const pendingCloseRequestsRef = useRef<
    Map<SessionId, { openOrder: SessionId[] }>
  >(new Map())
  const pendingExplicitSessionRef = useRef<SessionId | null>(null)
  const lazyRestoreClaimsRef = useRef<Set<SessionId>>(new Set())
  const cancelledRestoresRef = useRef<Set<SessionId>>(new Set())
  // Sessions whose cached preview has already handed over to its live engine.
  // Released when a preview pane opens again (`openPreviewPane`) or the row is
  // reaped, so a later preview→live cycle still swaps exactly once.
  const swappedPreviewsRef = useRef<Set<SessionId>>(new Set())
  const startupPreloadStartedRef = useRef(false)
  const preloadCandidateIdsRef = useRef<Set<SessionId>>(new Set())
  const preloadQueuedIdsRef = useRef<Set<SessionId>>(new Set())
  const preloadReservedBytesRef = useRef<Map<SessionId, number>>(new Map())
  const preloadQueueRef = useRef<Promise<void>>(Promise.resolve())
  const preloadCancelledRef = useRef(false)
  // A live removal wins over an older roster snapshot (F3). The count also
  // distinguishes a pending file picker from a new composer with the same id.
  const removedIdsRef = useRef(new Map<SessionId, number>())
  const rosterReadAttemptRef = useRef(0)
  const retireComposer = useCallback((sessionId: SessionId) => {
    // A branch switch can keep its source visible until the host replies.
    if (branchSwitchSourcesRef.current.has(sessionId)) return
    setImageAttachmentState(current => removeSessionKey(current, sessionId))
    setFileAttachmentState(current => removeSessionKey(current, sessionId))
    setHistoryState(current => removeSessionKey(current, sessionId))
    setBranchSeeds(current => removeSessionKey(current, sessionId))
    setComposerFocusRequests(current => removeSessionKey(current, sessionId))
    setTransportErrors(current => reduceTransportErrorCleared(current, sessionId))
    // Preserve unsent text, pastes and recovery state, including a saved draft
    // that may still be in use during history navigation.
    setHistoryNavigation(current =>
      current[sessionId]?.index === null ? removeSessionKey(current, sessionId) : current,
    )
  }, [])

  /**
   * One admission queue + one reservation ledger for startup and same-launch
   * backfill. React dispatches commit asynchronously, so the byte reservations
   * close the window where two serialized jobs could otherwise both observe a
   * stale store and independently spend the full 12-session / 64 MiB budget.
   */
  const queueTranscriptPreload = useCallback(
    (
      descriptors: readonly SessionDescriptor[],
      options: { throttleMs?: number; quiet?: boolean } = {},
    ) => {
      const selected: SessionDescriptor[] = []
      for (const descriptor of selectStartupPreloadCandidates(
        descriptors,
        STARTUP_PRELOAD_MAX_SESSIONS,
      )) {
        const sessionId = descriptor.appSessionId
        if (
          preloadCandidateIdsRef.current.has(sessionId) ||
          preloadCandidateIdsRef.current.size < STARTUP_PRELOAD_MAX_SESSIONS
        ) {
          preloadCandidateIdsRef.current.add(sessionId)
          if (!preloadQueuedIdsRef.current.has(sessionId)) {
            preloadQueuedIdsRef.current.add(sessionId)
            selected.push(descriptor)
          }
        }
      }
      if (selected.length === 0) return

      preloadQueueRef.current = preloadQueueRef.current.then(async () => {
        try {
          const current = previewTranscriptRef.current
          const { remainingSessions, remainingBytes } =
            calculateStartupPreloadCapacity(
              current,
              preloadReservedBytesRef.current,
            )
          if (remainingSessions <= 0 || remainingBytes <= 0) return

          const selectedById = new Map(
            selected.map(descriptor => [descriptor.appSessionId, descriptor]),
          )
          await runStartupTranscriptPreload({
            descriptors: selected,
            previewSession: id => getBridge().previewSession(id),
            onLoad: (cache, projected) => {
              preloadReservedBytesRef.current.set(
                cache.header.appSessionId,
                estimateProjectedPreviewBytes(projected),
              )
              // A new cache is a new preview generation, and this path reaches
              // one without `openPreviewPane` (a live row that became restorable
              // again re-preloads through the host-event stream). The handover
              // claim belongs to the generation, not the session: leaving it set
              // would pin the pane to this cache while a live engine ran under it.
              swappedPreviewsRef.current.delete(cache.header.appSessionId)
              dispatchPreviewTranscript({
                type: 'preview-load',
                cache,
                projected,
              })
            },
            isEligible: id => {
              const currentDescriptor = shellRef.current.byId[id]
              return (
                !removedIdsRef.current.has(id) &&
                (currentDescriptor?.restorable === true ||
                  (currentDescriptor === undefined &&
                    selectedById.get(id)?.restorable === true))
              )
            },
            isAlreadyLoaded: id =>
              hasPreviewTranscript(previewTranscriptRef.current, id) ||
              preloadReservedBytesRef.current.has(id),
            isCancelled: () => preloadCancelledRef.current,
            maxSessions: remainingSessions,
            maxProjectedBytes: remainingBytes,
            throttleMs: options.throttleMs,
            log: options.quiet ? () => {} : undefined,
          })
        } finally {
          for (const descriptor of selected) {
            preloadQueuedIdsRef.current.delete(descriptor.appSessionId)
          }
        }
      })
    },
    [],
  )

  useEffect(() => {
    const bridge = getBridge()
    preloadCancelledRef.current = false
    // Main delivers a batch of frames per IPC message (perf F3). Fold the whole
    // batch into every store with ONE dispatch each — so a restore replay is 9
    // dispatches, not 9 per frame. Focus semantics are unchanged: a background
    // frame never steals focus from another live tab. See serverFrameBatch.ts.
    const unsubscribe = subscribeToServerFrames(bridge, frames => {
      // This is the subscription callback's first action. It is intentionally
      // after preload receipt and before any reducer projection, so a delivery
      // timeline can distinguish a stalled renderer callback from a stalled
      // store update.
      for (const frame of frames) {
        if (!frame.deliveryTrace) continue
        bridge.deliveryAck(frame.sessionId, frame.deliveryTrace.sequence, frame.deliveryTrace.deliveryAttempt, frame.deliveryTrace.streamEpoch, frame.deliveryTrace.traceId, 'renderer.subscription.received')
      }
      const baseline = !sessionWorkBaselineTakenRef.current
      dispatchSessionWork({
        type: 'frames',
        frames,
        visible: onScreenSessionsRef.current,
        baseline,
      })
      sessionWorkBaselineTakenRef.current = true
      const previewing = new Set<SessionId>()
      for (const sessionId in shellRef.current.previews) {
        previewing.add(sessionId)
      }
      // The claim is read and written synchronously here: React commits
      // `shell.previews` and the preview store a render later, so every batch of
      // a multi-batch restore would otherwise see the same still-previewing
      // session and hand over again. Ordering lives in `applyPreviewHandover`.
      const swapSessions = applyPreviewHandover(
        frames,
        previewing,
        swappedPreviewsRef.current,
        {
          resetLiveSession: sessionId => {
            dispatchSessionEvent({ type: 'preview-live-reset', sessionId })
            dispatchOutputTokens({ type: 'session-reset', sessionId })
          },
          applyFrames: () =>
            applyServerFrameBatch(retainToolText(frames), {
              getRosterById: () => shellRef.current.byId,
              setActiveSessionId: updater => setActiveSessionId(current => {
                const sessionId = updater(current)
                const session = sessionId ? shellRef.current.byId[sessionId] : undefined
                return session && isSessionDismissed(shellRef.current.dismissals ?? [], session)
                  ? current
                  : sessionId
              }),
              dispatchRawLog: dispatch,
              dispatchOutputTokens,
              dispatchPermission,
              dispatchPendingQuestions,
              dispatchConnection,
              dispatchSettings,
              dispatchAgentConfig,
              dispatchGoalMemory,
              dispatchTasks,
              dispatchWorkers,
              dispatchLease,
              dispatchAccounts,
              dispatchWorkspaceTrust,
              dispatchDiagnostics,
              dispatchRunControls,
              dispatchContextBreakdown,
              dispatchSlashCatalog,
              dispatchQueuedPrompts,
              dispatchRemoteSettings,
              dispatchSessionActionRuntime,
              dispatchVerbAckResult,
              dispatchTranscript: dispatchSessionEvent,
            }, baseline),
          carryPreviewImages: sessionId => {
            const previews = previewGeneratedImageFrames(
              previewTranscriptRef.current,
              sessionId,
            )
            if (previews.length > 0) dispatchSessionEvent(batch(previews))
          },
          resetPreview: sessionId =>
            dispatchPreviewTranscript({ type: 'preview-reset', sessionId }),
        },
      )
      for (const sessionId of swapSessions) {
        preloadReservedBytesRef.current.delete(sessionId)
      }
      // D5 — resolve the retained submits against this batch. Each answer names
      // the submit it belongs to (`SubmitOptions.submitId` out,
      // `submit.result` back), so nothing here reads an outcome out of a frame
      // that was not addressed to one: the ordinary traffic a submit waits
      // through (a tool result on a user message, a republished staged snapshot,
      // both turn brackets, an error belonging to some other verb) passes by
      // without touching a retained copy.
      const answers = reduceSubmitAnswers(retainedSubmitsRef.current, frames.filter(frame => {
        if (frame.kind !== 'submit.result' || frame.accepted) return true
        // The routing journal still owns refused input until Send or Cancel.
        // Restoring a second composer copy here would invite duplicate sends.
        const route = projectRoutesRef.current[frame.sessionId]
        return route?.submitId !== frame.submitId
      }))
      retainedSubmitsRef.current = answers.state
      const restoredBySession = new Map<SessionId, RetainedSubmit[]>()
      for (const { sessionId, retained } of answers.restored) {
        const entries = restoredBySession.get(sessionId) ?? []
        entries.push(retained)
        restoredBySession.set(sessionId, entries)
      }
      for (const [sessionId, retained] of restoredBySession) {
        restoreRefusedSubmits(sessionId, retained)
      }
      // D1b — the messages a recall took back, put where the user can edit them,
      // plus the one thing about the outcome the user has to be told. BOTH sit
      // behind the same gate: a requestId THIS page minted. That gate is what
      // makes the result safe to keep in the evictable replay ring, since a
      // reload starts with an empty set, so a replayed recall from before it
      // can neither push text the user has long since resent back into the
      // composer nor re-announce an outcome they already read.
      //
      // A recall gets ONE answer, and then possibly one correction to it: a
      // message it reported as taken back can turn out to have reached the model,
      // and the sidecar says so from the delivery signal. A correction is toasted
      // and restores NOTHING — the text is already in the composer from the first
      // answer, and the corrected message is the one that stayed with the model.
      //
      // An error carrying the same id is the OTHER answer a recall can get: main
      // raises one when it cannot reach the session at all, and the sidecar raises
      // one while parking. It releases the id just the same, so an undeliverable
      // recall is neither silent nor remembered forever.
      for (const frame of frames) {
        if (frame.kind === 'ready' || frame.kind === 'transcript.reset') {
          setHistoryLoadEarlier(prev =>
            reduceHistoryLoadEarlierState(prev, { type: 'attached', sessionId: frame.sessionId }),
          )
        }
        if (frame.kind === 'prompt-recall.result') {
          const descriptor = shellRef.current.byId[frame.sessionId]
          const disposition = classifyRecallAnswer(
            recallRequestsRef.current,
            frame,
            descriptor !== undefined && isSessionDismissed(shellRef.current.dismissals ?? [], descriptor),
          )
          if (disposition === 'ignore') continue
          if (disposition === 'first') {
            restoreRecalledPrompts(frame.sessionId, frame.recalled)
          }
          const outcome = verbAckErrorToast(frame)
          if (outcome) toast(outcome.message, { tone: outcome.tone })
          continue
        }
        // The answer to a read further back. It resolves the control on the
        // boundary row and nothing else: the recovered messages arrived ahead of
        // it as ordinary replay events, and whether the transcript is now whole
        // is read off the row's own presence, not from here. A refusal is shown
        // ON the row rather than toasted — the row is what the user pressed, and
        // it is where they will press again.
        if (frame.kind === 'history.loadEarlier.result') {
          setHistoryLoadEarlier(prev =>
            reduceHistoryLoadEarlierState(prev, { type: 'result', frame }),
          )
          continue
        }
        // A session that lost its engine is not going to answer. Without this
        // the control would stay disabled for the life of the window.
        if (frame.kind === 'lifecycle') {
          setHistoryLoadEarlier(prev =>
            reduceHistoryLoadEarlierState(prev, {
              type: 'engine-gone',
              sessionId: frame.sessionId,
            }),
          )
          continue
        }
        if (frame.kind !== 'error' || frame.requestId === undefined) continue
        const historyRequestId = frame.requestId
        setHistoryLoadEarlier(prev => reduceHistoryLoadEarlierState(prev, {
          type: 'unreachable', sessionId: frame.sessionId, requestId: historyRequestId,
        }))
        if (!takeRecallErrorRequest(recallRequestsRef.current, frame.requestId)) {
          continue
        }
        const notice = recallDeliveryFailureNotice(frame)
        if (notice === null) continue
        setTransportErrors(prev =>
          reduceTransportErrorSet(prev, frame.sessionId, notice),
        )
      }
      for (const frame of frames) {
        if (!frame.deliveryTrace) continue
        bridge.deliveryAck(frame.sessionId, frame.deliveryTrace.sequence, frame.deliveryTrace.deliveryAttempt, frame.deliveryTrace.streamEpoch, frame.deliveryTrace.traceId, 'renderer.state.queued')
        // The post-commit effect below provides applied proof only after React
        // has incorporated the reducer batch; dispatch return proves queuing.
        pendingDeliveryStateAcksRef.current.push({
          sessionId: frame.sessionId,
          sequence: frame.deliveryTrace.sequence,
          deliveryAttempt: frame.deliveryTrace.deliveryAttempt,
          streamEpoch: frame.deliveryTrace.streamEpoch,
          traceId: frame.deliveryTrace.traceId,
        })
        // Streaming frames receive/apply proof but do not create one React-commit
        // IPC per token. Terminal/lifecycle outcomes receive the stronger proof.
        if (frame.kind === 'lifecycle' && ['disconnected', 'failed', 'exited'].includes(frame.status)) {
          pendingDeliveryCommitAcksRef.current.push({
            sessionId: frame.sessionId,
            sequence: frame.deliveryTrace.sequence,
            deliveryAttempt: frame.deliveryTrace.deliveryAttempt,
            streamEpoch: frame.deliveryTrace.streamEpoch,
            traceId: frame.deliveryTrace.traceId,
          })
        }
      }
    })
    bridge.rendererReady()
    return unsubscribe
  }, [])

  const hydrateHostRoster = useCallback(() => {
    const attempt = ++rosterReadAttemptRef.current
    return attemptRosterBootstrap({
      listSessions: () => getBridge().listSessions(),
      onStarted: () => {
        dispatchRosterBootstrap({ type: 'read-started' })
      },
      onSnapshot: sessions => {
        if (attempt !== rosterReadAttemptRef.current) return
        dispatchShell({
          type: 'hydrate',
          sessions,
          removed: removedIdsRef.current,
        })
        dispatchRosterBootstrap({ type: 'read-succeeded' })
      },
      onFailure: () => {
        if (attempt !== rosterReadAttemptRef.current) return
        dispatchRosterBootstrap({ type: 'read-failed' })
      },
    })
  }, [])

  // Host control plane: hydrate the roster once, then stay live off the event
  // stream. Switching tabs never unsubscribes anything (the P2 frame stream and
  // the P3-4 stores are keyed by sessionId and stay resident); this projection
  // is purely additive UI state layered over them.
  //
  // Active-selection follows the roster ONLY on the two events that change which
  // tabs exist, never on the reducer snapshot: this way a frame-driven active
  // session (one whose ready frame led its session-added, or the headless probe
  // that emits no host event) is never clobbered by a stale roster.
  useEffect(() => {
    const bridge = getBridge()
    // Track precedence only while the initial route read is outstanding.
    let routeEventsSeen: Set<SessionId> | null = new Set()
    const publishRoutes = (routes: Record<SessionId, ProjectRouteSnapshot>) => {
      projectRoutesRef.current = routes
      setProjectRoutes(routes)
    }
    let storageHealthEventSeen = false
    let routesDisposed = false
    // Subscribe-before-snapshot (F3): install the live stream FIRST so no
    // session-added/status/removed can slip through the gap between the snapshot
    // read and the subscription. The snapshot is then folded as a BASELINE that
    // never clobbers a newer live event already applied (reduceShell hydrate).
    const unsubscribe = bridge.subscribeHost(event => {
      if (event.type === 'routing-storage-health') {
        storageHealthEventSeen = true
        setRoutingStorageHealth(event.health)
        return
      }
      if (event.type === 'projects') {
        dispatchProjects({ type: 'snapshot', projects: event.projects })
        return
      }
      if (event.type === 'notification-open') {
        const navigation = parseNotificationOpenEvent(event)
        if (!navigation) return
        const sessionId = navigation.appSessionId
        captureBeforePaneSwitch(() => {
          pendingExplicitSessionRef.current = null
          supersedeForegroundSelection(foregroundSelectionClaimRef.current)
          setShownSessionId(sessionId)
          setActiveSessionId(sessionId)
          dispatchTabNavigation({ type: 'select', target: { kind: 'session', sessionId } })
          if (navigation.accounts) dispatchTabNavigation({ type: 'open-page', page: 'accounts' })
        })
        return
      }
      if (event.type === 'project-routing') {
        routeEventsSeen?.add(event.appSessionId)
        const next = { ...projectRoutesRef.current }
        if (event.snapshot) next[event.appSessionId] = event.snapshot
        else delete next[event.appSessionId]
        publishRoutes(next)
        return
      }
      // Catalog owner (decision #4): the global sessions catalog now arrives as a
      // read-only `sessions-catalog` host event (was the per-sidecar
      // `sessions.snapshot` frame). It is NOT a roster row — fold it into the
      // catalog store and return BEFORE the roster logic reads `event.session`.
      if (event.type === 'sessions-catalog') {
        dispatchSessionsCatalog({ type: 'catalog', snapshot: event.catalog })
        return
      }
      // Accounts owner (decisions/ACCOUNTS-OWNERSHIP.md): the global account pool
      // arrives the same way, on main's timer, independent of any session. Also
      // NOT a roster row — fold it and return before the roster logic runs.
      if (event.type === 'accounts-pool') {
        dispatchAccounts({ type: 'pool', pool: event.pool })
        return
      }
      if (event.type === 'account-oauth') {
        setOauthProvider(event.provider)
        setAppOAuthProgress(event.progress)
        return
      }
      // The independent usage worker publishes a session-free dashboard.
      if (event.type === 'usage-dashboard-loading') {
        dispatchUsageDashboard({ type: 'loading' })
        return
      }
      if (event.type === 'usage-dashboard') {
        dispatchUsageDashboard(event.result)
        return
      }
      // A new/restored tab appears in the bar but does NOT steal the pane — a
      // spawning session has nothing to show; it becomes active when it starts
      // streaming (the frame path above), when the user clicks it, or via the
      // "nothing active" fallback below. Focus corrections (moving OFF a
      // now-non-live active tab) run in the post-commit effect below, which
      // reads the RECONCILED roster — reading shellRef here would see the
      // pre-event state (the reducer commits on the next render).
      if (
        event.type !== 'session-removed' &&
        event.session.restorable
      ) {
        const descriptor = event.session
        const sessionId = descriptor.appSessionId
        lazyRestoreClaimsRef.current.delete(sessionId)
        cancelledRestoresRef.current.delete(sessionId)

        // Clean close / parked session (leaves tab membership): release the live
        // projected transcript and raw message log from renderer memory. The durable
        // source of truth is the engine transcript on disk. Releasing it on park
        // prevents closed sessions from retaining memory indefinitely.
        if (descriptor.status !== 'disconnected') {
          dispatch({ type: 'session-removed', sessionId })
          dispatchSessionEvent({ type: 'session-removed', sessionId })
          dispatchOutputTokens({ type: 'session-removed', sessionId })
        } else {
          dispatchOutputTokens({ type: 'session-reset', sessionId })
        }

        // PL-A + PL-B composition: main re-emits a stable session-status after
        // writing a backfilled cache. Admit that cache through the existing
        // previewSession read path, serialized and under the same count/RAM
        // bounds as startup. This adds no IPC method or inbound frame kind.
        if (!hasPreviewTranscript(previewTranscriptRef.current, sessionId)) {
          queueTranscriptPreload([descriptor], { throttleMs: 0, quiet: true })
        }
      }
      if (event.type === 'session-removed') {
        disposeFilePaneSession(event.appSessionId)
        disposeComputerWindowCaptures(event.appSessionId)
        setNotificationRetryLocalBlocks(current => {
          if (!current[event.appSessionId]) return current
          const next = { ...current }
          delete next[event.appSessionId]
          return next
        })
        routeEventsSeen?.add(event.appSessionId)
        publishRoutes(removeSessionKey(projectRoutesRef.current, event.appSessionId))
        dispatch({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchOutputTokens({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchSessionEvent({
          type: 'session-removed',
          sessionId: event.appSessionId,
        })
        dispatchConnection({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchSessionWork({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchTasks({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchLease({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchWorkers({ type: 'session-removed', sessionId: event.appSessionId })
        dispatchSessionActionRuntime({ type: 'session-removed', sessionId: event.appSessionId })
        const removedIds = removedIdsRef.current
        removedIds.set(event.appSessionId, (removedIds.get(event.appSessionId) ?? 0) + 1)
        lazyRestoreClaimsRef.current.delete(event.appSessionId)
        cancelledRestoresRef.current.delete(event.appSessionId)
        swappedPreviewsRef.current.delete(event.appSessionId)
        // A queued prompt must not outlive its session. It is otherwise cleared
        // only by a send or a release, so a row that leaves the roster with one
        // still held would leave the drain acting on a session that is gone.
        releasePendingSubmit(event.appSessionId)
        retireComposer(event.appSessionId)
        // Same rule, two stores the release above does not reach: a submit
        // awaiting its answer holds the user's text and a full base64 image,
        // and the staged rows describe a queue that is going away with the
        // session. Left behind, a later error frame could restore a message
        // from a session the user deleted.
        retainedSubmitsRef.current = reduceRetainedSubmitCleared(
          retainedSubmitsRef.current,
          event.appSessionId,
        )
        refusedSubmitPrefixesRef.current.delete(event.appSessionId)
        forgetRecallRequests(recallRequestsRef.current, event.appSessionId)
        dispatchQueuedPrompts({
          type: 'session-removed',
          sessionId: event.appSessionId,
        })
        dispatchPreviewTranscript({
          type: 'preview-reset',
          sessionId: event.appSessionId,
        })
        // The per-session domain stores keep their last-known values across a
        // LIFECYCLE frame on purpose — the rail must keep reading for a session
        // whose engine is merely gone. A REMOVED row is the other case: there is
        // nothing left to display it for, and the retained run-controls snapshot
        // carries a full model option list, so it is dropped here rather than
        // held until the renderer restarts.
        dispatchRunControls({
          type: 'session-removed',
          sessionId: event.appSessionId,
        })
        dispatchAccounts({ type: 'session-removed', sessionId: event.appSessionId })
        const removed: SessionRemoved = { type: 'session-removed', sessionId: event.appSessionId }
        dispatchSettings(removed)
        dispatchAgentConfig(removed)
        dispatchGoalMemory(removed)
        dispatchWorkspaceTrust(removed)
        dispatchDiagnostics(removed)
        dispatchContextBreakdown(removed)
        dispatchRemoteSettings(removed)
        dispatchSlashCatalog(removed)
        dispatchVerbAckResult(removed)
        dispatchPermission({
          type: 'session-removed',
          sessionId: event.appSessionId,
        })
        dispatchPendingQuestions({ type: 'session-removed', sessionId: event.appSessionId })
        forgetQuestionDrafts(event.appSessionId)
        preloadReservedBytesRef.current.delete(event.appSessionId)
      }
      if (event.type === 'session-added' && event.newPeer && event.session.createdBy &&
        event.session.createdBy === peerCreatorOnScreen.current) {
        pendingPeerTabs.current.set(event.session.appSessionId, event.session.createdBy)
      }
      dispatchShell({ type: 'event', event })
    })
    void bridge.listProjects?.().then(projects => {
      if (!routesDisposed) dispatchProjects({ type: 'baseline', projects })
    }).catch(error => {
      if (!routesDisposed) setShellError(errorMessage(error))
    })
    if (typeof bridge.readRoutingStorageHealth === 'function') {
      void Promise.resolve().then(() => bridge.readRoutingStorageHealth()).then(health => {
        if (!routesDisposed && !storageHealthEventSeen) setRoutingStorageHealth(health)
      }).catch(() => {
        if (!routesDisposed && !storageHealthEventSeen) setRoutingStorageHealth({ status: 'blocked', code: 'routing_storage_unreadable' })
      })
    }
    void bridge.readProjectRoutes().then(snapshots => {
      if (routesDisposed) return
      const next = { ...projectRoutesRef.current }
      for (const snapshot of snapshots) {
        if (!routeEventsSeen?.has(snapshot.appSessionId)) next[snapshot.appSessionId] = snapshot
      }
      publishRoutes(next)
    }).catch(error => {
      if (!routesDisposed) toast(errorMessage(error), { tone: 'warn' })
    }).finally(() => {
      routeEventsSeen = null
    })
    void hydrateHostRoster()
    return () => {
      routesDisposed = true
      rosterReadAttemptRef.current += 1
      preloadCancelledRef.current = true
      unsubscribe()
    }
  }, [hydrateHostRoster, queueTranscriptPreload, retireComposer])

  // The host listener above is installed before activation can publish results.
  useEffect(() => {
    if (activeView !== 'usage' || usageActivatedRef.current) return
    usageActivatedRef.current = true
    getBridge().refreshUsageDashboard()
  }, [activeView])

  // F2 — fold the cold-launch sessions-catalog baseline (the global engine-history
  // enumeration a sidecar last persisted to disk) as the lowest-precedence catalog
  // source, so the Sessions page shows the operator's real terminal history at
  // startup even when every registry row is merely restorable and no live sidecar
  // has emitted a `sessions.snapshot` frame yet. Read-only host-API call, once on
  // mount; a null result (no cache) is a no-op, and any live snapshot supersedes it
  // (reduceSessionsCatalogState keeps the baseline strictly lowest-precedence).
  useEffect(() => {
    let cancelled = false
    void getBridge()
      .readSessionsCatalog()
      .then(snapshot => {
        if (!cancelled && snapshot) {
          dispatchSessionsCatalog({ type: 'baseline', snapshot })
        }
      })
      .catch(() => {
        /* no cache / read failed — the live frame path still delivers */
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Focus correction runs after the roster commits against pane membership:
  // live tabs union cached previews. A preview remains a valid owner until it is
  // closed, reaped, or swapped to the same-id live projection.
  // A frame arriving for any session still wins the pane first (it sets active
  // before this runs). Restorable-only rows still do not auto-focus until their
  // cache has actually opened a preview pane.
  const focusActivePaneAfterRosterChange = useCallback(() => {
    const current = activeSessionIdRef.current
    const currentShell = shellRef.current
    const paneOrder = filterInteractiveSessionDescriptors(
      selectPaneSessions(currentShell),
      selectSessionsCatalog(sessionsCatalogRef.current),
    ).map(descriptor => descriptor.appSessionId)
    const pendingClose =
      current === null
        ? undefined
        : pendingCloseRequestsRef.current.get(current)
    if (pendingClose) return
    const openOrder =
      currentShell.order.filter(
        sessionId =>
          currentShell.tabs[sessionId] === true ||
          currentShell.previews[sessionId] === true ||
          sessionId === current,
      )
    const next =
      current === null
        ? paneOrder[0] ?? null
        : activeAfterPaneChange(current, paneOrder, openOrder)
    if (next === current) return
    setActiveSessionId(next)
  }, [])

  useEffect(() => {
    focusActivePaneAfterRosterChange()
  }, [focusActivePaneAfterRosterChange, shell, sessionsCatalog])

  useEffect(() => {
    for (const sessionId in shell.previews) {
      if (
        shell.tabs[sessionId] &&
        !hasPreviewTranscript(previewTranscriptRef.current, sessionId)
      ) {
        dispatchShell({ type: 'preview-close', sessionId })
        lazyRestoreClaimsRef.current.delete(sessionId)
      }
    }
  }, [previewTranscript, shell])

  const activeConnection = selectConnection(connection, activeSessionId)

  // P4-6a — the freshest sessions catalog. Read BEFORE the tab models because the
  // tab label resolves its title against it too (`withResolvedTitle`), so the tab,
  // the sidebar and the Sessions page all apply one title-precedence rule.
  const sessionCatalogSnapshot = selectSessionsCatalog(sessionsCatalog)
  const shellDescriptors = useMemo(() => selectShellDescriptors(shell), [shell])
  const visibleShellDescriptors = useMemo(
    () =>
      filterInteractiveSessionDescriptors(
        shellDescriptors,
        sessionCatalogSnapshot,
      ),
    [shellDescriptors, sessionCatalogSnapshot],
  )

  // Build one tab model per pane session, fusing the host descriptor with the
  // per-session connection view + pending-permission count (the background
  // attention badge). Every tab is computed from its OWN sessionId slice, so a
  // background tab's status/badge is correct without it being active.
  const tabs: TabModel[] = useMemo(
    () =>
      filterInteractiveSessionDescriptors(
        [
          ...selectPaneSessions(shell),
          ...[...branchSwitchSourcesRef.current.values()].filter(
            descriptor => !isSessionDismissed(shell.dismissals ?? [], descriptor) &&
              !selectPaneSessions(shell).some(row => row.appSessionId === descriptor.appSessionId),
          ),
        ],
        sessionCatalogSnapshot,
      ).map(rawDescriptor => {
        // A terminal `/rename` writes only the engine transcript, so the registry
        // title the descriptor carries can be stale — resolve it the same way the
        // merged sidebar rows do (`sessionsCatalogState.ts` `pickTitle`).
        const descriptor = withResolvedTitle(rawDescriptor, sessionCatalogSnapshot)
        const sessionId = descriptor.appSessionId
        const previewOnly =
          shell.previews[sessionId] === true && shell.tabs[sessionId] !== true
        return {
          descriptor,
          unopened: selectPeerOpenUnseen(shell, sessionId),
          visual: previewOnly
            ? {
                // Label + tone come from the ONE shared vocabulary
                // (`sessionStatusVisual`), never hand-built here; only the two
                // tab-specific booleans are set locally.
                ...sessionStatusVisual('preview', false, true),
                restartable: false,
                needsAttention: false,
              }
            : deriveTabVisualState({
                descriptor,
                connection: selectConnection(connection, sessionId),
                pendingPermissionCount: selectPendingPermissionCount(
                  permissions,
                  sessionId,
                ),
                isActive: isSessionSelected(tabNavigation, sessionId),
              }),
        }
      }),
    [shell, connection, permissions, tabNavigation, sessionCatalogSnapshot, branchSwitchPendingSessions],
  )
  const tabBarEntries: TabBarEntry[] = useMemo(() => {
    const sessionEntries = new Map(
      tabs.map(model => [
        model.descriptor.appSessionId,
        { kind: 'session', model } as const,
      ]),
    )
    const entries: TabBarEntry[] = []
    for (const target of tabNavigation.tabs) {
      if (target.kind === 'page') entries.push({ kind: 'page', page: target.page })
      else {
        const session = sessionEntries.get(target.sessionId)
        if (session) entries.push(session)
      }
    }
    return entries
  }, [tabs, tabNavigation.tabs])
  const openTabSessionIds = useMemo(
    () =>
      new Set(
        tabBarEntries.flatMap(entry =>
          entry.kind === 'session' ? [entry.model.descriptor.appSessionId] : [],
        ),
      ),
    [tabBarEntries],
  )
  const paneSessionIds = useMemo(
    () => tabs.map(tab => tab.descriptor.appSessionId),
    [tabs],
  )
  const paneSessionKey = paneSessionIds.join('\u0000')
  useEffect(() => {
    dispatchTabNavigation({ type: 'reconcile-sessions', sessionIds: paneSessionIds })
  }, [paneSessionKey])

  // Visible selection owns pane focus. Roster repairs may retain another session
  // as project context while a page is selected, but never redirect navigation.
  useEffect(() => {
    if (!selectedNavigationSessionId) return
    setActiveSessionId(selectedNavigationSessionId)
    setShownSessionId(selectedNavigationSessionId)
  }, [selectedNavigationSessionId])

  const tabDescriptorsById = useMemo(
    () =>
      new Map(
        tabs.map(tab => [tab.descriptor.appSessionId, tab.descriptor] as const),
      ),
    [tabs],
  )

  // P4-6a — the merged Sessions catalog: the host registry rows (openable) ∪
  // the sidecar engine-history snapshot (rich metadata), via the shared
  // selector (reused by P4-17 Welcome recents, D5).
  const sessionCatalogRows = useMemo(
    () => selectMergedSessionRows(visibleShellDescriptors, sessionCatalogSnapshot),
    [visibleShellDescriptors, sessionCatalogSnapshot],
  )
  useEffect(() => {
    setArchivedSessions(current =>
      reduceArchivedSessionsReconciled(current, sessionCatalogRows),
    )
  }, [sessionCatalogRows])

  // The active session's merged catalog row — feeds the tab ⋯ actions menu and
  // the MetadataInspector. Matched by `appSessionId` (the live address that equals
  // `activeSessionId`); `row.sessionId` is the engineSessionId once assigned
  // (sessionsCatalogState.ts:143), so matching on it would miss a resumed session.
  const activeSessionRow =
    activeSessionId != null
      ? sessionCatalogRows.find(row => row.appSessionId === activeSessionId) ??
        null
      : null

  // Settings is resolved per active engine session, but its project label must
  // be disambiguated against the whole merged roster (two workspaces can both
  // end in `app`). Keep that binding in its dedicated selector rather than
  // falling back to the cwd basename inside SettingsShell.
  const settingsProjectBinding = useMemo(
    () => selectSettingsProjectBinding(sessionCatalogRows, activeSessionId, projects),
    [activeSessionId, sessionCatalogRows, projects],
  )
  const settingsProjects = useMemo(
    () => groupByWorkspace(sessionCatalogRows, null, projects).filter(group => group.cwd),
    [sessionCatalogRows, projects],
  )
  const workspaceChoices = useMemo(
    () => newChatWorkspaces(settingsProjects, projects),
    [settingsProjects, projects],
  )

  useEffect(() => {
    if (!hostSnapshotReady && paneSessionIds.length === 0) return
    const pendingExplicitSession = pendingExplicitSessionRef.current
    if (
      pendingExplicitSession !== null &&
      paneSessionIds.includes(pendingExplicitSession)
    ) {
      pendingExplicitSessionRef.current = null
    }
    if (
      pendingExplicitSession !== null &&
      pendingExplicitSession === activeSessionId &&
      !paneSessionIds.includes(pendingExplicitSession)
    ) {
      return
    }
    if (
      activeSessionId !== null &&
      pendingCloseRequestsRef.current.has(activeSessionId) &&
      !paneSessionIds.includes(activeSessionId)
    ) {
      return
    }
    setShownSessionId(current =>
      reconcileShownSession(current, paneSessionIds, activeSessionId),
    )
    // paneSessionKey is the stable content signature of live ∪ preview ids; keying
    // the effect on the key (not the array identity, which churns every tabs
    // recompute) is the whole point of computing it.
  }, [activeSessionId, hostSnapshotReady, paneSessionKey])

  // PL-A: roster hydration unlocks a store-only preload after the first paint.
  // A requestAnimationFrame followed by a timer yields one painted renderer
  // frame before sequential cache reads begin. The scheduler independently caps
  // main-thread scans and projected renderer heap, and never opens a pane.
  useEffect(() => {
    if (!hostSnapshotReady || startupPreloadStartedRef.current) return
    let cancelled = false
    let timer: number | null = null
    const frame = window.requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        startupPreloadStartedRef.current = true
        const descriptors = selectShellDescriptors(shellRef.current).filter(
          descriptor => descriptor.restorable,
        )
        if (!cancelled) queueTranscriptPreload(descriptors)
      }, 0)
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [hostSnapshotReady, queueTranscriptPreload])

  const focusCreatedSession = useCallback((sessionId: SessionId, claim: number, peek = false) => {
    captureBeforePaneSwitch(() => applyForegroundSelectionIfCurrent(
      foregroundSelectionClaimRef.current,
      claim,
      () => {
        pendingExplicitSessionRef.current = sessionId
        setComposerFocusRequests(current => ({
          ...current,
          [sessionId]: (current[sessionId] ?? 0) + 1,
        }))
        setShownSessionId(sessionId)
        setActiveSessionId(sessionId)
        supersedeForegroundSelection(foregroundSelectionClaimRef.current)
        dispatchTabNavigation({ type: 'select', target: { kind: 'session', sessionId } })
        if (peek) peekWorkspaceTabs()
      },
    ))
  }, [captureBeforePaneSwitch, peekWorkspaceTabs])

  type FreshSessionOutcome =
    | { status: 'created'; sessionId: SessionId }
    | { status: 'failed' }
  type DesktopCommandOutcome = FreshSessionOutcome | { status: 'already-pending' }
  type FreshSessionTarget =
    | { kind: 'managed' }
    | { kind: 'project'; projectId: string }
    | { kind: 'workspace'; representativeSessionId: SessionId }

  // Host creation has no app-wide guard and never changes pane focus. UI entry
  // points keep their own guards; slash commands use a guard keyed by origin.
  const createFreshSession = useCallback(
    async (target: FreshSessionTarget): Promise<FreshSessionOutcome> => {
      try {
        const bridge = getBridge()
        const result = target.kind === 'managed'
          ? await bridge.createManagedChat()
          : target.kind === 'project'
            ? await bridge.createProjectSession(target.projectId)
            : await bridge.createSessionInWorkspace(target.representativeSessionId)
        if (!result.ok) {
          setShellError(hostErrorMessage(result.error))
          return { status: 'failed' }
        }
        return { status: 'created', sessionId: result.value.appSessionId }
      } catch (error) {
        setShellError(errorMessage(error))
        return { status: 'failed' }
      }
    },
    [],
  )

  const showCreatedSession = useCallback(
    (createdSessionId: SessionId) => {
      captureBeforePaneSwitch(() => {
        pendingExplicitSessionRef.current = createdSessionId
        setShownSessionId(createdSessionId)
        setActiveSessionId(createdSessionId)
        supersedeForegroundSelection(foregroundSelectionClaimRef.current)
        dispatchTabNavigation({ type: 'select', target: { kind: 'session', sessionId: createdSessionId } })
      })
    },
    [captureBeforePaneSwitch],
  )

  const newProjectSession = useCallback(async (projectId: string) => {
    const selectionClaim = claimForegroundSelection(foregroundSelectionClaimRef.current)
    const result = await createFreshSession({ kind: 'project', projectId })
    if (result.status === 'created') focusCreatedSession(result.sessionId, selectionClaim)
  }, [createFreshSession, focusCreatedSession])

  const newManagedChat = useCallback(async (peek = false) => {
    if (newManagedChatInFlightRef.current) return
    newManagedChatInFlightRef.current = true
    const selectionClaim = claimForegroundSelection(foregroundSelectionClaimRef.current)
    try {
      const result = await createFreshSession({ kind: 'managed' })
      if (result.status === 'created') focusCreatedSession(result.sessionId, selectionClaim, peek)
    } catch (error) {
      setShellError(errorMessage(error))
    } finally {
      newManagedChatInFlightRef.current = false
    }
  }, [createFreshSession, focusCreatedSession])

  const newSessionInWorkspace = useCallback(async (repId: SessionId) => {
    const selectionClaim = claimForegroundSelection(foregroundSelectionClaimRef.current)
    try {
      // #15 — the per-workspace "+": the renderer names an EXISTING registry id
      // (a representative session in that workspace), NEVER a path. The host
      // re-derives + re-validates the cwd from its own registry (HC1) and spawns
      // a fresh session — no native picker, no renderer-authored cwd.
      const result = await createFreshSession({
        kind: 'workspace',
        representativeSessionId: repId,
      })
      if (result.status === 'created') focusCreatedSession(result.sessionId, selectionClaim)
    } catch (error) {
      setShellError(errorMessage(error))
    }
  }, [createFreshSession, focusCreatedSession])

  /** Start without a project; workspace selection happens through workspace jump. */
  const newChat = useCallback(async (peek = false) => {
    if (newChatInFlightRef.current) return
    newChatInFlightRef.current = true

    try {
      if (activeSessionIdRef.current) await captureFilePaneScroll(activeSessionIdRef.current)
      await newManagedChat(peek)
    } finally {
      newChatInFlightRef.current = false
    }
  }, [newManagedChat])

  useEffect(() => {
    if (!import.meta.env.DEV) return
    const bridge = getBridge()
    if (!bridge.reportDebugShellState) return
    const timer = window.setTimeout(() => {
      bridge.reportDebugShellState?.(
        buildDebugShellStateSnapshot({
          shell,
          connection,
          permissions,
          activeSessionId,
        }),
      )
    }, 250)
    return () => window.clearTimeout(timer)
  }, [shell, connection, permissions, activeSessionId])

  const selectTab = useCallback((sessionId: SessionId, peek = false) => {
    captureBeforePaneSwitch(() => {
      const descriptor = shellRef.current.byId[sessionId]
      if (descriptor) deliberatelyReopen(descriptor)
      // Pure UI focus — never touches the frame stream or the P3-4 stores, so no
      // in-flight streaming into a background session is lost on switch.
      pendingExplicitSessionRef.current = null
      supersedeForegroundSelection(foregroundSelectionClaimRef.current)
      dispatchTabNavigation({
        type: 'select',
        target: { kind: 'session', sessionId },
      })
      setShownSessionId(sessionId)
      setActiveSessionId(sessionId)
      if (peek) peekWorkspaceTabs()
    })
  }, [deliberatelyReopen, captureBeforePaneSwitch, peekWorkspaceTabs])

  // Accounts page actions always manage defaults, never the focused chat.
  const sendAccountVerb = useCallback(
    (verb: AccountVerbMessage) => {
      if (verb.type === 'account.delete' ||
        (verb.type === 'account.logout' && verb.provider !== 'anthropic')) {
        const request =
          verb.type === 'account.delete'
            ? getBridge().deleteAccount(verb)
            : getBridge().signOutAccount(verb)
        // The host method has no session dependency, so Accounts remains
        // usable while every chat session is closed.
        void request
          .then(frame => {
            dispatchAccounts({ type: 'frame', frame })
          })
          .catch(() => {
            dispatchAccounts({
              type: 'frame',
              frame: {
                kind: 'account.result',
                protocolVersion: PROTOCOL_VERSION,
                sessionId: '',
                requestId: verb.requestId,
                verb: verb.type,
                ok: false,
                message:
                  verb.type === 'account.delete'
                    ? 'Could not delete that account.'
                    : 'Could not confirm account sign-out.',
              },
            })
          })
        return
      }
      if (verb.type === 'account.login') {
        if (chatLoginReconnectRef.current?.loginRequestId !== verb.requestId) {
          chatLoginReconnectRef.current = null
        }
        setAppOAuthProgress(null)
        setOauthProvider(verb.provider ?? 'openai')
        // AccountsPage starts login through this generic verb callback rather
        // than `beginOAuth`. Claim the attempt here so waiting/manual-code/
        // alias/error/retry/success all keep an owning surface. A first-run
        // caller sets its more specific context immediately beforehand, and this
        // functional update preserves it.
        setOauthContext(claimOAuthContextForAccountLogin)
        setOauthStarting(true)
        setOauthCodeStatus({ state: 'idle' })
        setOauthAliasStatus({ state: 'idle' })
      }
      if (verb.type === 'account.oauthCancel') chatLoginReconnectRef.current = null
      void getBridge().manageAccount(verb).then(frame => {
        dispatchAccounts({ type: 'frame', frame })
        if (verb.type === 'account.login' && !frame.ok) {
          setAppOAuthProgress({ state: 'error', message: frame.message })
        }
      }).catch(() => {
        const message = 'Could not complete this account action. Try again.'
        dispatchAccounts({ type: 'frame', frame: {
          kind: 'account.result', protocolVersion: PROTOCOL_VERSION, sessionId: '',
          requestId: verb.requestId, verb: verb.type, ok: false, message,
        } })
        if (verb.type === 'account.login') setAppOAuthProgress({ state: 'error', message })
      })
    },
    [],
  )

  const signInAndReconnectChat = useCallback((sessionId: SessionId, accountId: string) => {
    if (selectConnection(connection, sessionId).status !== 'ready' ||
      selectRunControlsSnapshot(runControls, sessionId)?.model.provider !== 'anthropic' ||
      selectComposerRail({ accounts, runControls, permissions, connectionStatus: 'ready', sessionId })
        .accountsSnapshot?.anthropicActiveAccountId !== accountId) return
    const verb = { ...loginVerb('anthropic'), makeDefault: false }
    chatLoginReconnectRef.current = {
      sessionId, provider: 'anthropic', accountId, loginRequestId: verb.requestId,
    }
    sendAccountVerb(verb)
  }, [accounts, runControls, permissions, connection, sendAccountVerb])

  useEffect(() => {
    const origin = chatLoginReconnectRef.current
    if (!origin || !appOAuthProgress ||
      !['success', 'error'].includes(appOAuthProgress.state)) return
    if (appOAuthProgress.state === 'error' && appOAuthProgress.retrySave) return
    // Consume once, including mismatches. Never retry against a newly active tab.
    chatLoginReconnectRef.current = null
    if (!matchesChatLoginReconnect(origin, oauthProvider, appOAuthProgress)) {
      if (appOAuthProgress.state === 'success') {
        toast('Sign-in finished without reconnecting this chat. Check the account and try again.', { tone: 'warn' })
      }
      return
    }
    const session = shellRef.current.byId[origin.sessionId]
    if (!session || isSessionDismissed(shellRef.current.dismissals ?? [], session) ||
      selectConnection(connection, origin.sessionId).status !== 'ready' ||
      selectRunControlsSnapshot(runControls, origin.sessionId)?.model.provider !== origin.provider ||
      selectActiveAnthropicAccount(selectAccountsSnapshot(accounts, origin.sessionId))?.id !== origin.accountId) {
      toast('Account signed in. Open the original chat to reconnect it.', { tone: 'warn' })
      return
    }
    try {
      getBridge().accountVerb(origin.sessionId, {
        type: 'account.switch', requestId: `reconnect-${origin.loginRequestId}`,
        accountId: origin.accountId, provider: origin.provider,
        expectedLoginGeneration: appOAuthProgress.state === 'success'
          ? appOAuthProgress.receipt!.loginGeneration! : undefined,
      })
    } catch (error) {
      toast(errorMessage(error), { tone: 'warn' })
    }
  }, [appOAuthProgress, oauthProvider, connection, runControls, permissions, accounts, toast])

  // P4-50 (O2a) — account health, pinned above the transcript instead of left to
  // scroll away inside it. Session-free by construction: it reads the global pool
  // view, so it is the same fact whichever tab is in front.
  const accountHealthBanner = selectAccountHealthBanner(
    selectGlobalAccountsSnapshot(accounts),
  )
  const accountHealthBannerId = accountHealthBanner?.id ?? null
  const [dismissedAccountHealthId, setDismissedAccountHealthId] = useState<
    string | null
  >(null)
  // Dismissal lasts exactly as long as the state that raised the bar. Nothing is
  // persisted (#12 deleted those keys and they stay deleted), so it cannot
  // outlive the run; and it is cleared the moment the pool recovers or escalates
  // to the other variant, so a dismissal can never hide a NEW problem. The two
  // failures to choose between were nagware and a silent failure; this drops the
  // first and refuses the second.
  useEffect(() => {
    if (accountHealthBannerId !== dismissedAccountHealthId) {
      setDismissedAccountHealthId(null)
    }
  }, [accountHealthBannerId, dismissedAccountHealthId])
  // The bar says sending will fail, which is untrue of a chat on Claude.
  const activeProvider = activeSessionId
    ? selectRunControlsSnapshot(runControls, activeSessionId)?.model.provider : undefined
  const accountHealthBanners =
    accountHealthBanner && (activeProvider ?? 'openai') === 'openai' &&
      accountHealthBanner.id !== dismissedAccountHealthId
      ? [accountHealthBanner]
      : EMPTY_BANNERS
  const stopNotices = useMemo(
    () => selectStopNotices(shell.stopAttempts ?? NO_STOP_ATTEMPTS, shell.byId, shell.dismissals ?? []),
    [shell.stopAttempts, shell.byId, shell.dismissals],
  )
  const stopBanners = useMemo(
    () => stopNotices.length === 0 ? EMPTY_BANNERS : stopNotices.map(notice => notice.banner),
    [stopNotices],
  )

  // First-run and Accounts share one app-owned OAuth flow across tab changes.
  const beginOAuth = useCallback(
    (
      context: Exclude<OAuthContext, null>,
      provider: 'anthropic' | 'openai' = 'openai',
    ) => {
      setOauthContext(context)
      setOauthStarting(true)
      setOauthProvider(provider)
      setOauthCodeStatus({ state: 'idle' })
      setOauthAliasStatus({ state: 'idle' })
      setAppOAuthProgress(null)
      sendAccountVerb(loginVerb(provider))
    },
    [sendAccountVerb],
  )

  // Clear the surface and cancel the app-owned attempt, including late progress.
  const clearOAuth = useCallback(() => {
    setOauthStarting(false)
    setOauthContext(null)
    setOauthCodeStatus({ state: 'idle' })
    setOauthAliasStatus({ state: 'idle' })
    setAppOAuthProgress(null)
    sendAccountVerb(oauthCancelVerb())
  }, [sendAccountVerb])

  const submitOAuthPasteCode = useCallback(
    (code: string) => {
      const verb = oauthPasteCodeVerb(code)
      setOauthCodeStatus({ state: 'pending', requestId: verb.requestId })
      sendAccountVerb(verb)
    },
    [sendAccountVerb],
  )
  const submitOAuthAlias = useCallback(
    (alias: string) => {
      const verb = oauthAliasVerb(alias)
      setOauthAliasStatus({ state: 'pending', requestId: verb.requestId })
      sendAccountVerb(verb)
    },
    [sendAccountVerb],
  )
  // Both verbs can be refused while the flow stays put (an unparseable code, a
  // taken alias); settle each from its own `account.result` so the surface can
  // say why nothing moved instead of sitting silent.
  const accountsLastResult = accounts.lastResult
  useEffect(() => {
    setOauthCodeStatus(current => settleOAuthSubmitStatus(current, accountsLastResult))
    setOauthAliasStatus(current => settleOAuthSubmitStatus(current, accountsLastResult))
  }, [accountsLastResult])

  // P4-15 — accept trust for the active session's cwd (the trust-gate's primary
  // action). The renderer NAMES no path (HC1): the sidecar persists trust for
  // its OWN spawn cwd via the engine's `saveCurrentProjectConfig` and
  // re-broadcasts `workspace-trust.snapshot`, which clears the gate. Decline is
  // NOT a verb — it closes the tab (Q1 TUI parity: no read-only).
  const sendWorkspaceTrust = useCallback(() => {
    if (!activeSessionId) return
    getBridge().workspaceTrustVerb(activeSessionId, {
      type: 'workspace.trust',
      requestId: crypto.randomUUID(),
    })
  }, [activeSessionId])

  // P4-8b — stop/kill a running task in the active session (the deferred worker
  // Stop/kill action for a running `local_agent` worker. The
  // renderer NAMES only the target taskId; the sidecar re-resolves it against the
  // live store and dispatches the engine's own `stopTask`. The kill's store
  // mutation drives the `tasks.snapshot` re-broadcast, which re-renders the row as
  // stopped; the `task-control.result` frame is the (redacted) ack.
  const sendStopTask = useCallback(
    (taskId: string) => {
      if (!activeSessionId) return
      getBridge().taskControlVerb(activeSessionId, {
        type: 'task.stop',
        requestId: crypto.randomUUID(),
        taskId,
      })
    },
    [activeSessionId],
  )

  // Retire a FINISHED worker row the engine's grace deadline will never retire on
  // its own (a blocked handoff carries no `evictAfter`). Same trust shape as the
  // stop above: the renderer names only the taskId, and the sidecar runs the
  // engine's own dismiss + eviction. The row's disappearance rides the resulting
  // `workers.snapshot` re-broadcast, not this call.
  const sendDismissTask = useCallback(
    (taskId: string) => {
      if (!activeSessionId) return
      getBridge().taskControlVerb(activeSessionId, {
        type: 'task.dismiss',
        requestId: crypto.randomUUID(),
        taskId,
      })
    },
    [activeSessionId],
  )

  // P4-13 — dispatch a RemoteSettings verb (bridge toggle / direct-connect) to
  // the active session's sidecar. The outcome returns as a
  // `remoteSettings.result` frame (→ remoteSettings.lastResult).
  const sendRemoteSettingsVerb = useCallback(
    (verb: RemoteVerbMessage) => {
      if (!activeSessionId) throw new Error('No active session')
      dispatchRemoteSettings({ type: 'request', sessionId: activeSessionId, verb })
      getBridge().remoteSettingsVerb(activeSessionId, verb)
    },
    [activeSessionId],
  )

  // P4-6b — dispatch a session-action WRITE verb (rename / export / branch) to the
  // TARGET session's sidecar. The renderer names only intent (a session id + a
  // rename title); the sidecar re-validates and runs the engine's own machinery.
  // The outcome returns as a `session-action.result` frame (→ the toast effect).
  const sendSessionActionVerb = useCallback(
    (sessionId: SessionId, verb: SessionActionVerbMessage) => {
      try {
        getBridge().sessionActionVerb(sessionId, verb)
      } catch (error) {
        if (verb.type === 'session.export') {
          const refused = isDefiniteLocalSendRefusal(error)
          dispatchSessionActionRuntime({ type: 'local-send-outcome', outcome: {
            sessionId, requestId: verb.requestId, status: refused ? 'refused' : 'unknown',
            message: refused ? 'Could not send the export request. Try again.' : 'Export delivery is unknown. Check the session before requesting another export.',
          } })
        } else toast(isDefiniteLocalSendRefusal(error) ? 'Could not send the change. Try again.' : 'Delivery is unknown. Check the session status before making another change.', { tone: 'danger' })
      }
    },
    [],
  )

  const restorePromptIntoComposer = useCallback(
    (sessionId: SessionId, selectedPrompt: unknown): boolean => {
      const restored = restoreSelectedPrompt(selectedPrompt)
      if (!restored) return false
      updatePromptDrafts(current =>
        reducePromptDrafts(current, sessionId, restoreDraftWithPending(
          selectRecoveryDraft(current, sessionId),
          restored.text,
        )),
      )
      setHistoryNavigation(current => ({ ...current, [sessionId]: EMPTY_HISTORY_NAV }))
      // A reply can arrive after the user has typed or attached more context.
      // Restore alongside that draft rather than replacing its text or files.
      setImageAttachmentState(current =>
        restored.images.reduce((next, image) => reduceImageAttachmentAdded(next, sessionId, image), current),
      )
      setComposerFocusRequests(current => ({
        ...current,
        [sessionId]: (current[sessionId] ?? 0) + 1,
      }))
      return true
    },
    [selectRecoveryDraft],
  )

  // P4-35 (operator ruling 2026-07-30) — the app's only file write, reached the
  // one legal way: hand main the engine-rendered text plus a name SUGGESTION and
  // let it ask the user where the file goes (HC1 — the renderer names no path, and
  // learns none back). A dismissed dialog says nothing; a real failure carries
  // main's own message, never a guess.
  const saveTranscript = useCallback(
    async (text: string, suggestedName: string, savedMessage: string) => {
      try {
        const outcome = describeSaveOutcome(
          await getBridge().saveTextToFile({ text, suggestedName }),
          savedMessage,
        )
        if (outcome) toast(outcome.message, { tone: outcome.tone })
      } catch {
        // The preload's local bound, or a dead IPC channel. Either way the user
        // pressed a button and nothing happened, so say so.
        toast('The transcript could not be saved.', { tone: 'warn' })
      }
    },
    [toast],
  )

  // P4-6b — surface the sidecar's real outcome (never an optimistic guess): toast
  // the redacted `message`. Deduped by `requestId` so a re-render never
  // re-toasts. (rename's live relabel rides the existing `session-title` outbound
  // frame — no extra renderer work.)
  // Deduped by requestId across ALL sessions (a globally-unique id toasts once,
  // ever) so switching back to a tab that already ran an action never re-surfaces
  // its stale outcome.
  //
  // P4-30 — an export result belonging to an OPEN ExportDialog is that dialog's
  // to render, so this effect stays silent for it (and marks it seen, so closing
  // the dialog can never make a stale outcome pop as a toast later). Read through
  // a ref, not a dep: the effect must fire on the RESULT, not on the dialog
  // opening or closing.
  const openExportRequestIdRef = useRef<string | null>(null)
  openExportRequestIdRef.current = exportDialog?.requestId ?? null
  const toastedActionRequestsRef = useRef<Set<string>>(new Set())
  const handleMessageAction = useCallback<MessageActionHandler>(
    (sessionId, action, userMessageId) => {
      if (pendingMessageActionsRef.current.has(sessionId)) return
      const requestId = newRequestId()
      pendingMessageActionsRef.current.set(sessionId, {
        requestId,
        action,
        awaitingReconnect: false,
      })
      // Claim before the generic result effects can observe this id. Targeted
      // success is silent; its result drives composer restoration below.
      rememberToastedActionRequest(toastedActionRequestsRef.current, requestId)
      try {
        getBridge().sessionActionVerb(sessionId, {
          type:
            action === 'edit'
              ? 'session.editFromMessage'
              : 'session.branchFromMessage',
          requestId,
          userMessageId,
        })
      } catch (error) {
        pendingMessageActionsRef.current.delete(sessionId)
        toast(errorMessage(error), { tone: 'danger' })
      }
    },
    [toast],
  )
  const forkSession = (sessionId: SessionId) => {
    if (pendingMessageActionsRef.current.has(sessionId)) return
    const requestId = newRequestId()
    pendingMessageActionsRef.current.set(sessionId, {
      requestId, action: 'fork', awaitingReconnect: false,
    })
    rememberToastedActionRequest(toastedActionRequestsRef.current, requestId)
    try {
      sendSessionActionVerb(sessionId, { type: 'session.branch', requestId })
    } catch (error) {
      pendingMessageActionsRef.current.delete(sessionId)
      toast(errorMessage(error), { tone: 'danger' })
    }
  }

  // P4-29 — tag results, which the effect below cannot handle: a Sessions-page
  // tag targets any LIVE row, not necessarily the active tab, so its result never
  // lands in `selectLatestSessionActionResult(…, activeSessionId)`. This scans
  // every session's latest result for the ids THIS renderer minted, toasts the
  // sidecar's own message, and — only on `ok` — echoes the write to the Sessions
  // page so the row does not visibly revert until the catalog re-enumerates
  // (up to `SESSIONS_CATALOG_REFRESH_INTERVAL_MS`). It runs BEFORE the general
  // effect and claims the requestId, so a tag on the active tab toasts once.
  const pendingTagWritesRef = useRef<
    Map<string, { sessionIds: readonly string[]; tag: string | null }>
  >(new Map())
  useEffect(() => {
    // A bulk tag writes one verb per row, so a single pass can settle SEVERAL
    // results at once. Collect them and set the echo ONCE: calling the setter per
    // result would keep only the last, while every result was already marked
    // consumed, so the other rows would show no tag until the next refresh.
    const entries: { sessionIds: readonly string[]; tag: string | null }[] = []
    for (const result of Object.values(sessionActionRuntime.lastBySession)) {
      if (!result || result.verb !== 'tag') continue
      if (toastedActionRequestsRef.current.has(result.requestId)) continue
      const pending = pendingTagWritesRef.current.get(result.requestId)
      if (!pending) continue
      rememberToastedActionRequest(
        toastedActionRequestsRef.current,
        result.requestId,
      )
      pendingTagWritesRef.current.delete(result.requestId)
      if (result.ok) entries.push(pending)
      toast(result.message, { tone: result.ok ? 'success' : 'danger' })
    }
    for (const error of Object.values(sessionActionRuntime.errorBySession)) {
      if (!error || toastedActionRequestsRef.current.has(error.requestId)) continue
      if (!pendingTagWritesRef.current.has(error.requestId)) continue
      rememberToastedActionRequest(
        toastedActionRequestsRef.current,
        error.requestId,
      )
      pendingTagWritesRef.current.delete(error.requestId)
      toast(error.message, { tone: 'danger' })
    }
    if (entries.length > 0) setSessionsTagEcho({ entries })
  }, [sessionActionRuntime, toast])

  // P4-35 — bulk export: one real `session.export` verb per live row (each runs
  // inside its OWN engine, N-process), folded into ONE file once every leg has
  // settled. The legs are claimed as toasted AT DISPATCH, so the general effect
  // below never pops a per-session outcome for a batch that reports itself once.
  //
  // Declared BEFORE that effect for the same reason the tag effect is: effects run
  // in declaration order, so this must have the ids first.
  const pendingBulkExportRef = useRef<BulkExportRequest[] | null>(null)
  const [bulkExportUnknown, setBulkExportUnknown] = useState(false)
  useEffect(() => {
    const requests = pendingBulkExportRef.current
    if (!requests) return
    const engineBySession = Object.fromEntries(
      requests.map(request => [
        request.sessionId,
        connectionHasEngine(selectConnection(connection, request.sessionId).status),
      ]),
    )
    const outcome = selectBulkExportOutcome(
      requests,
      Object.fromEntries(requests.map(request => [
        request.sessionId,
        sessionActionRuntime.targetedByRequestId[request.requestId] ?? sessionActionRuntime.lastBySession[request.sessionId],
      ])),
      sessionActionRuntime.errorBySession,
      engineBySession,
      sessionActionRuntime.localByRequestId,
    )
    if (outcome.status === 'waiting') {
      setBulkExportUnknown(requests.some(request => {
        const local = sessionActionRuntime.localByRequestId[request.requestId]
        const result = sessionActionRuntime.targetedByRequestId[request.requestId]
        return local?.sessionId === request.sessionId && local.status === 'unknown' &&
          selectExportPreview(result ?? null, request.requestId).status === 'pending'
      }))
      return
    }
    setBulkExportUnknown(false)
    pendingBulkExportRef.current = null
    for (const request of requests) {
      dispatchSessionActionRuntime({ type: 'discard-result', sessionId: request.sessionId as SessionId, requestId: request.requestId })
    }
    if (outcome.sections.length === 0) {
      toast('None of those sessions could be read.', { tone: 'warn' })
      return
    }
    void saveTranscript(
      buildBulkExportDocument(outcome.sections),
      exportFileName(`${outcome.sections.length} sessions`),
      bulkExportSavedMessage(outcome.sections.length, outcome.failed),
    )
  }, [connection, sessionActionRuntime, saveTranscript, toast])

  // P4-29 — DISARM both Sessions-page one-shots when the page goes away.
  //
  // `sessionsRenameRequest` and `sessionsTagEcho` are COMMANDS, delivered once.
  // The page de-dupes them by object identity in a ref, and that ref dies with
  // the page, which unmounts whenever the user leaves this view. A command left
  // set is therefore re-delivered on the next visit: dismiss a rename with
  // Escape, open a session, come back, and the editor reopens by itself; a tag
  // echo likewise re-applies a value the catalog may since have changed. The
  // guard has to outlive the consumer, so it lives here.
  useEffect(() => {
    if (activeView === 'sessions') return
    setSessionsRenameRequest(null)
    setSessionsTagEcho(null)
    // P4-35 — and drop an unfinished bulk export with them. A leg whose session
    // dies before its very first result leaves no reset to observe, so the batch
    // can wait indefinitely; leaving the page is the point past which a save
    // dialog appearing would be a surprise rather than an answer.
    pendingBulkExportRef.current = null
    setBulkExportUnknown(false)
  }, [activeView])

  const latestSessionActionResult = selectLatestSessionActionResult(
    sessionActionRuntime,
    activeSessionId,
  )
  useEffect(() => {
    const result = latestSessionActionResult
    if (!result) return
    if (toastedActionRequestsRef.current.has(result.requestId)) return
    rememberToastedActionRequest(
      toastedActionRequestsRef.current,
      result.requestId,
    )
    if (result.requestId === openExportRequestIdRef.current) return
    toast(result.message, { tone: result.ok ? 'success' : 'danger' })
  }, [latestSessionActionResult, toast])

  const latestSessionActionError = selectLatestSessionActionError(
    sessionActionRuntime,
    activeSessionId,
  )
  useEffect(() => {
    const error = latestSessionActionError
    if (!error || toastedActionRequestsRef.current.has(error.requestId)) return
    if (error.requestId === openExportRequestIdRef.current) return
    rememberToastedActionRequest(
      toastedActionRequestsRef.current,
      error.requestId,
    )
    toast(error.message, { tone: 'danger' })
  }, [latestSessionActionError, toast])

  // P4-30 — latch the open Export dialog's OWN result the first time it lands.
  // It reads the target session's latest result rather than the active session's,
  // because the dialog can target any row the menu was opened for. A pending
  // projection never overwrites a latched one, which is what keeps a later
  // unrelated result from blanking the rendered transcript.
  useEffect(() => {
    if (!exportDialog) return
    const projected = selectExportPreview(
      sessionActionRuntime.targetedByRequestId[exportDialog.requestId] ?? selectLatestSessionActionResult(
        sessionActionRuntime,
        exportDialog.sessionId,
      ),
      exportDialog.requestId,
    )
    const error = selectLatestSessionActionError(
      sessionActionRuntime,
      exportDialog.sessionId,
    )
    const local = sessionActionRuntime.localByRequestId[exportDialog.requestId]
    if (projected.status === 'pending' && local?.sessionId === exportDialog.sessionId) {
      setLatchedExport(current => current?.requestId === exportDialog.requestId && !current.provisional ? current : {
        requestId: exportDialog.requestId,
        state: { status: 'failed', message: local.message },
        provisional: local.status === 'unknown',
      })
      return
    }
    if (projected.status === 'pending' && error?.requestId === exportDialog.requestId) {
      setLatchedExport(current =>
        current?.requestId === exportDialog.requestId
          ? current
          : {
              requestId: exportDialog.requestId,
              state: { status: 'failed', message: error.message },
            },
      )
      dispatchSessionActionRuntime({
        type: 'discard-result',
        sessionId: exportDialog.sessionId,
        requestId: exportDialog.requestId,
      })
      return
    }
    if (projected.status === 'pending') {
      if (!connectionHasEngine(selectConnection(connection, exportDialog.sessionId).status)) {
        setLatchedExport(current => current?.requestId === exportDialog.requestId ? current : {
          requestId: exportDialog.requestId,
          state: { status: 'failed', message: 'The session ended before its transcript could be exported.' },
        })
      }
      return
    }
    setLatchedExport(current =>
      current?.requestId === exportDialog.requestId && !current.provisional
        ? current
        : { requestId: exportDialog.requestId, state: projected },
    )
    dispatchSessionActionRuntime({
      type: 'discard-result',
      sessionId: exportDialog.sessionId,
      requestId: exportDialog.requestId,
    })
  }, [exportDialog, sessionActionRuntime, connection])

  // Decision #5 (audit §I.4) — surface a FAILED verb ack that would otherwise be
  // silent (a success re-broadcasts a snapshot and the UI already updates; a
  // failure mutates nothing). Same dedup-by-requestId discipline as the
  // session-action toast above: a re-render or tab-switch never re-toasts a stale
  // outcome. The message is the sidecar's real, redacted reason — never invented.
  const toastedVerbAckRequestsRef = useRef<Set<string>>(new Set())
  const latestVerbAckResult = selectLatestVerbAckResult(
    verbAckResult,
    activeSessionId,
  )
  useEffect(() => {
    const result = latestVerbAckResult
    if (!result) return
    // D1b — a recall is announced from the frame gate that owns its minted
    // request id, never from here. This dedupe is per page load, so a replayed
    // result would re-announce an outcome the user read before the reload.
    if (result.kind === 'prompt-recall.result') return
    if (toastedVerbAckRequestsRef.current.has(result.requestId)) return
    toastedVerbAckRequestsRef.current.add(result.requestId)
    const errorToast = verbAckErrorToast(result)
    if (errorToast) toast(errorToast.message, { tone: errorToast.tone })
  }, [latestVerbAckResult, toast])

  // Selects a session whose pane is already on screen, e.g. from a pane control.
  const selectShownSession = useCallback((sessionId: SessionId) => {
    captureBeforePaneSwitch(() => {
      setActiveSessionId(sessionId)
      supersedeForegroundSelection(foregroundSelectionClaimRef.current)
      dispatchTabNavigation({
        type: 'select',
        target: { kind: 'session', sessionId },
      })
    })
  }, [captureBeforePaneSwitch])

  // CC-16 — hand a parked prompt back to the composer. Called on every terminal
  // outcome of the spawn the user's keystroke started (a rejected/thrown
  // restore here, a terminal connection status in the drain effect below), so a
  // failed reconnect surfaces the text plus an error instead of eating it.
  const releasePendingSubmit = useCallback((sessionId: SessionId) => {
    const pending = selectPendingSubmit(pendingSubmitsRef.current, sessionId)
    if (pending === null) return
    setPendingSubmits(prev => reducePendingSubmitCleared(prev, sessionId))
    updatePromptDrafts(drafts =>
      reducePromptDrafts(
        drafts,
        sessionId,
        restoreDraftWithPending(
          selectRecoveryDraft(drafts, sessionId),
          pending.text,
        ),
      ),
    )
    setHistoryNavigation(current => ({ ...current, [sessionId]: EMPTY_HISTORY_NAV }))
    setImageAttachmentState(state =>
      reduceSessionImagesRestored(state, sessionId, pending.images ?? []),
    )
    setFileAttachmentState(state =>
      reduceSessionFileAttachmentRestored(state, sessionId, pending.file),
    )
    setTransportErrors(prev =>
      reduceTransportErrorSet(prev, sessionId, PENDING_SUBMIT_RELEASED_MESSAGE),
    )
  }, [selectRecoveryDraft])

  // D5 — the composer half of a refused submit. No notice of its own: the
  // sidecar's typed error is already rendered directly above the composer and
  // says why the message bounced, and the message reappearing in the composer
  // is the rest of the story. A second red line restating it would be noise.
  //
  // Attachments restore in submission order, so the newest refused attachment
  // wins just as attaching them one after another would. Text is merged once,
  // so the original submit order stays ahead of a draft typed during the round
  // trip. Empty attachment lists leave the current draft's attachment alone.
  const restoreRefusedSubmits = useCallback((
    sessionId: SessionId,
    retained: readonly RetainedSubmit[],
  ) => {
    const restored = applyRefusedSubmitRestoration(
      reducePromptDrafts(promptDraftsRef.current, sessionId, selectRecoveryDraft(promptDraftsRef.current, sessionId)),
      refusedSubmitPrefixesRef.current,
      sessionId,
      retained,
    )
    refusedSubmitPrefixesRef.current = restored.recovery
    updatePromptDrafts(() => restored.drafts)
    setHistoryNavigation(current => ({ ...current, [sessionId]: EMPTY_HISTORY_NAV }))
    if (restored.images !== null) {
      setImageAttachmentState(state =>
        reduceSessionImagesRestored(state, sessionId, restored.images ?? []),
      )
    }
    if (restored.file !== null) {
      setFileAttachmentState(state =>
        reduceSessionFileAttachmentRestored(state, sessionId, restored.file),
      )
    }
  }, [selectRecoveryDraft])

  // D1b — the composer half of a recall, and deliberately the SAME shape as the
  // refused-submit restore above: text merges under whatever is being typed,
  // attachments replace (guarded the same way, via `reduceSessionImagesRestored`).
  // A recalled message is one the user is taking back to edit, so it must not
  // overwrite a draft they started while it waited.
  const restoreRecalledPrompts = useCallback(
    (sessionId: SessionId, prompts: readonly RecalledPrompt[]) => {
      const { text, images } = foldRecalledPrompts(prompts)
      if (text.length === 0 && images.length === 0) return
      updatePromptDrafts(drafts =>
        reducePromptDrafts(
          drafts,
          sessionId,
          restoreDraftWithPending(selectRecoveryDraft(drafts, sessionId), text),
        ),
      )
      setHistoryNavigation(current => ({ ...current, [sessionId]: EMPTY_HISTORY_NAV }))
      setImageAttachmentState(state =>
        reduceSessionImagesRestored(state, sessionId, images),
      )
    },
    [selectRecoveryDraft],
  )

  // D1b — ask for every message still waiting on this session's running
  // response. Nothing is removed here: the sidecar owns the engine's queue and
  // answers with what it actually managed to take back, which is what the
  // restore above then applies.
  const recallQueuedPrompts = useCallback((sessionId: SessionId, recoveredPromptId?: string, discard = false) => {
    const requestId = newRequestId()
    trackRecallRequest(recallRequestsRef.current, requestId, sessionId)
    try {
      getBridge().recallPrompts(sessionId, {
        type: 'prompt.recall', requestId,
        ...(recoveredPromptId ? { recoveredPromptId } : {}),
        ...(discard ? { discard: true as const } : {}),
      })
    } catch (error) {
      releaseRecallRequest(recallRequestsRef.current, requestId)
      setTransportErrors(prev =>
        reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
      )
    }
  }, [])

  const navigateAfterClosedSession = useCallback(
    (sessionId: SessionId, openedOrder: readonly SessionId[]) => {
      pendingCloseRequestsRef.current.delete(sessionId)
      if (pendingExplicitSessionRef.current === sessionId) {
        pendingExplicitSessionRef.current = null
      }
      dispatchTabNavigation({ type: 'close', target: { kind: 'session', sessionId } })
      if (activeSessionIdRef.current !== sessionId) return

      const currentPaneOrder = filterInteractiveSessionDescriptors(
        selectPaneSessions(shellRef.current),
        selectSessionsCatalog(sessionsCatalogRef.current),
      ).map(descriptor => descriptor.appSessionId)
      const paneOrder = currentPaneOrder.filter(
        candidate => candidate !== sessionId,
      )
      const openOrder = [
        ...openedOrder,
        ...currentPaneOrder.filter(candidate => !openedOrder.includes(candidate)),
      ]
      const next = activeAfterPaneChange(sessionId, paneOrder, openOrder)
      setShownSessionId(next)
      setActiveSessionId(next)
    },
    [],
  )

  const closeTab = useCallback(async (sessionId: SessionId, peek = false) => {
    const selectedTarget = tabNavigationRef.current.selected
    if (selectedTarget?.kind === 'session' && selectedTarget.sessionId === sessionId) {
      supersedeForegroundSelection(foregroundSelectionClaimRef.current)
    }
    const shell = shellRef.current
    const openOrder = filterInteractiveSessionDescriptors(
      selectPaneSessions(shell),
      selectSessionsCatalog(sessionsCatalogRef.current),
    ).map(descriptor => descriptor.appSessionId)
    if (openOrder.includes(sessionId)) {
      pendingCloseRequestsRef.current.set(sessionId, {
        openOrder,
      })
    }
    return dismissSessionAndRequestStop(shell.dismissals ?? [], shell.byId[sessionId], updateDismissals, async () => {
      if (lazyRestoreClaimsRef.current.has(sessionId)) cancelledRestoresRef.current.add(sessionId)
      if (getFilePaneSession(sessionId).open) await captureFilePaneScroll(sessionId)
      navigateAfterClosedSession(sessionId, openOrder)
      if (peek) peekWorkspaceTabs()
      // Unsent queued input returns to the session's draft for deliberate review.
      releasePendingSubmit(sessionId)
      // Sent input is not unsent by closing. Late answers must not recreate it.
      retainedSubmitsRef.current = reduceRetainedSubmitCleared(
        retainedSubmitsRef.current,
        sessionId,
      )
      refusedSubmitPrefixesRef.current.delete(sessionId)
      forgetRecallRequests(recallRequestsRef.current, sessionId)
      if (shell.previews[sessionId]) {
        dispatchPreviewTranscript({ type: 'preview-reset', sessionId })
      }
      // Saved conversations become restore offers; unused rows are removed.
      // Neither path deletes files. Dismissal is independent of stop completion.
      // The stop's outcome is reported by its own warning (`stopAttempts.ts`),
      // never the shell error line, which holds one unrelated error at a time.
      const bridge = getBridge()
      const attempt = requestStopAttempt(sessionId)
      try {
        const result = await bridge.closeSession(sessionId)
        settleStopAttempt(sessionId, attempt, classifyStopResult(result))
        if (!result.ok) {
          pendingCloseRequestsRef.current.delete(sessionId)
          return false
        }
        disposeFilePaneSession(sessionId)
        return true
      } catch (error) {
        pendingCloseRequestsRef.current.delete(sessionId)
        // The request may or may not have reached the host.
        console.warn('Stop request could not be delivered', error)
        settleStopAttempt(sessionId, attempt, { kind: 'unconfirmed' })
        return false
      }
    })
  }, [navigateAfterClosedSession, releasePendingSubmit, updateDismissals, requestStopAttempt, settleStopAttempt, peekWorkspaceTabs])

  const archiveSession = (row: MergedSessionRow) => {
    const archivedAt = Date.now()
    // Archive changes sidebar visibility, not the session lifecycle.
    setArchivedSessions(current => reduceSessionArchived(current, row, archivedAt))
  }

  const switchBranchForSession = useCallback(async (
    sessionId: SessionId,
    branch: string,
  ): Promise<string | null> => {
    const selectionClaim = claimForegroundSelection(foregroundSelectionClaimRef.current)
    if (selectPendingSubmit(pendingSubmitsRef.current, sessionId) !== null) {
      return 'This chat has a pending prompt. Start a new chat to choose another branch.'
    }
    if (branchSwitchSourcesRef.current.has(sessionId)) return null
    const source = shellRef.current.byId[sessionId]
    if (!source) return 'This chat is no longer available.'
    const draft = selectPromptDraft(promptDraftsRef.current, sessionId)
    const pastes = selectSessionPasteState(pasteStateRef.current, sessionId)
    const images = selectImageAttachments(imageAttachmentState, sessionId)
    const file = selectFileAttachment(fileAttachmentState, sessionId)
    const priorRemovals = removedIdsRef.current.get(sessionId)
    branchSwitchSourcesRef.current.set(sessionId, source)
    setBranchSwitchTargets(current => ({ ...current, [sessionId]: branch }))
    setBranchSwitchPendingSessions(current => new Set(current).add(sessionId))
    try {
      const result = await getBridge().switchWorkspaceBranch(sessionId, branch)
      if (!result.ok) {
        if ('branchChanged' in result) {
          setShellError(result.error.message)
          return null
        }
        return result.error.message
      }
      // Main closes the old sidecar before this result is returned. The new
      // session has a fresh engine snapshot for the selected branch.
      const replacementId = result.value.appSessionId
      if (replacementId !== sessionId) disposeFilePaneSession(sessionId)
      if (isSessionDismissed(shellRef.current.dismissals ?? [], source)) {
        updateDismissals(dismissSession(shellRef.current.dismissals ?? [], result.value))
        dispatchShell({ type: 'event', event: { type: 'session-added', session: result.value } })
        void closeTab(replacementId)
        return null
      }
      dispatchShell({ type: 'event', event: { type: 'session-added', session: result.value } })
      updatePromptDrafts(current =>
        reducePromptDrafts(reducePromptDrafts(current, sessionId, ''), replacementId, draft),
      )
      setPasteState(current => ({
        ...reduceSessionPastesCleared(current, sessionId), [replacementId]: pastes,
      }))
      setImageAttachmentState(current =>
        reduceSessionImagesReplaced(reduceSessionImagesReplaced(current, sessionId, []), replacementId, images),
      )
      setFileAttachmentState(current =>
        reduceSessionFileAttachmentRestored(reduceFileAttachmentRemoved(current, sessionId), replacementId, file),
      )
      setBranchSeeds(current => ({ ...current, [replacementId]: branch }))
      setShownSessionId(current => current === sessionId ? replacementId : current)
      dispatchTabNavigation({ type: 'replace-session', sessionId, replacementId })
      applyForegroundSelectionIfCurrent(foregroundSelectionClaimRef.current, selectionClaim, () => {
        pendingExplicitSessionRef.current = replacementId
        setActiveSessionId(replacementId)
      })
      return null
    } catch (error) {
      return errorMessage(error)
    } finally {
      branchSwitchSourcesRef.current.delete(sessionId)
      if (removedIdsRef.current.get(sessionId) !== priorRemovals) retireComposer(sessionId)
      setBranchSwitchTargets(current => {
        const next = { ...current }
        delete next[sessionId]
        return next
      })
      setBranchSwitchPendingSessions(current => {
        const next = new Set(current)
        next.delete(sessionId)
        return next
      })
    }
  }, [imageAttachmentState, fileAttachmentState, closeTab, updateDismissals, retireComposer])

  const setPeerWakeBlocked = useCallback(
    async (sessionId: SessionId, blocked: boolean) => {
      // PEER-SESSIONS §6 — the user's one control over the ruling that a peer
      // message may wake a closed session. Durable host state, so nothing is
      // written locally: the row re-renders from the host update that follows,
      // which is the only copy that survives a relaunch. A typed refusal is
      // surfaced instead of being swallowed, because a toggle that silently
      // fails would leave the menu showing a decision that was never saved.
      try {
        const result = await getBridge().setPeerWakeBlocked(sessionId, blocked)
        if (!result.ok) setShellError(hostErrorMessage(result.error))
      } catch (error) {
        setShellError(errorMessage(error))
      }
    },
    [],
  )

  const restartTab = useCallback(async (sessionId: SessionId) => {
    // The fixed control-plane response carries a typed refusal instead of relying
    // on a later lifecycle event that may never arrive.
    try {
      const result = await getBridge().restart(sessionId)
      if (!result.ok) setShellError(hostErrorMessage(result.error))
    } catch (error) {
      setShellError(errorMessage(error))
    }
  }, [])

  const restoreLiveSession = useCallback(
    async (sessionId: SessionId, options: { focus?: boolean; selectionClaim?: number } = {}) => {
      const bridge = getBridge()
      const selectionClaim = options.selectionClaim ?? (options.focus === false
        ? null
        : claimForegroundSelection(foregroundSelectionClaimRef.current))
      try {
        const result = await bridge.restoreSession(sessionId)
        if (result.ok) {
          if (cancelledRestoresRef.current.delete(sessionId) ||
              isSessionDismissed(shellRef.current.dismissals ?? [], result.value)) {
            lazyRestoreClaimsRef.current.delete(sessionId)
            releasePendingSubmit(sessionId)
            // The restore spawned a chat the user had already closed. Its stop
            // reports through the same per-attempt warning as any other close.
            const attempt = requestStopAttempt(sessionId)
            const closeResult = await bridge.closeSession(sessionId).catch((error: unknown) => {
              console.warn('Stop request could not be delivered', error)
              return null
            })
            settleStopAttempt(sessionId, attempt, closeResult ? classifyStopResult(closeResult) : { kind: 'unconfirmed' })
            if (closeResult?.ok) disposeFilePaneSession(sessionId)
            return
          }
          // `focus: false` is the idle-park drain: the user typed into a pane
          // they were already reading, and by the time a ~seconds-long engine
          // boot finishes they may have moved on. Every OTHER caller is a click
          // on the session, where taking focus is the point.
          if (options.focus !== false && selectionClaim !== null) {
            const completeFocus = () => {
              setActiveSessionId(result.value.appSessionId)
              supersedeForegroundSelection(foregroundSelectionClaimRef.current)
              dispatchTabNavigation({
                type: 'select',
                target: { kind: 'session', sessionId: result.value.appSessionId },
              })
            }
            captureBeforePaneSwitch(() => applyForegroundSelectionIfCurrent(
              foregroundSelectionClaimRef.current,
              selectionClaim,
              completeFocus,
            ))
          }
        } else {
          lazyRestoreClaimsRef.current.delete(sessionId)
          cancelledRestoresRef.current.delete(sessionId)
          releasePendingSubmit(sessionId)
          setShellError(hostErrorMessage(result.error))
        }
      } catch (error) {
        lazyRestoreClaimsRef.current.delete(sessionId)
        cancelledRestoresRef.current.delete(sessionId)
        releasePendingSubmit(sessionId)
        setShellError(errorMessage(error))
      }
    },
    [releasePendingSubmit, captureBeforePaneSwitch, requestStopAttempt, settleStopAttempt],
  )

  const engagePreview = useCallback(
    (sessionId: SessionId) => {
      if (!claimLazyRestore(lazyRestoreClaimsRef.current, sessionId)) return
      void restoreLiveSession(sessionId, {
        selectionClaim: claimForegroundSelection(foregroundSelectionClaimRef.current),
      })
    },
    [restoreLiveSession],
  )

  // IDLE-PARK — bring back the engine behind a parked session so its held prompt
  // can drain. Deliberately DELEGATES to `restoreLiveSession` rather than making
  // the same host call itself: the first version did, and immediately drifted
  // from its sibling, losing both the `cancelledRestoresRef` handshake (closing a
  // pane mid-restore could no longer cancel it) and the release-on-failure paths.
  // The only difference this path is entitled to is not stealing focus.
  //
  // The pane guard is the other half of the fix. A queued prompt outlives the
  // session it was typed into — nothing clears `pendingSubmits` on close — and a
  // parked session never receives a lifecycle frame when it is closed (the host
  // deregisters the record before the child dies, so the exit is dropped). So the
  // connection snapshot stays `'parked'` for a session that no longer has a pane,
  // the drain keeps answering `'restore'`, and without this the app would re-spawn
  // a real engine for a tab the user closed and send the message into it. Before
  // park existed the same stale entry was harmless: `'exited'` is terminal, so the
  // drain released it on the first pass.
  const restoreParkedSession = useCallback(
    (sessionId: SessionId) => {
      const shell = shellRef.current
      if (shell.tabs[sessionId] !== true && shell.previews[sessionId] !== true) {
        releasePendingSubmit(sessionId)
        return
      }
      if (!claimLazyRestore(lazyRestoreClaimsRef.current, sessionId)) return
      void restoreLiveSession(sessionId, { focus: false })
    },
    [releasePendingSubmit, restoreLiveSession],
  )

  const openPreviewPane = useCallback((sessionId: SessionId, selectionClaim: number) => {
    const descriptor = shellRef.current.byId[sessionId]
    if (!descriptor || isSessionDismissed(shellRef.current.dismissals ?? [], descriptor)) return
    swappedPreviewsRef.current.delete(sessionId)
    dispatchShell({ type: 'preview-open', sessionId })
    captureBeforePaneSwitch(() => {
      if (!isForegroundSelectionCurrent(foregroundSelectionClaimRef.current, selectionClaim)) return
      setShownSessionId(sessionId)
      setActiveSessionId(sessionId)
      supersedeForegroundSelection(foregroundSelectionClaimRef.current)
      dispatchTabNavigation({
        type: 'select',
        target: { kind: 'session', sessionId },
      })
    })
  }, [captureBeforePaneSwitch])

  // PL-A store-first path: a startup-preloaded transcript opens synchronously
  // with zero click-time IPC. A not-preloaded/cache-miss row retains IS-B's
  // existing fetch then eager-restore fallback.
  const performRestore = useCallback(
    (sessionId: SessionId, requestedClaim = claimForegroundSelection(foregroundSelectionClaimRef.current)) => {
      const selectionClaim = requestedClaim
      const descriptor = shellRef.current.byId[sessionId]
      if (removedIdsRef.current.has(sessionId) || !descriptor?.restorable) return
      deliberatelyReopen(descriptor)
      if (
        openPreloadedPreview(
          previewTranscriptRef.current,
          sessionId,
          () => openPreviewPane(sessionId, selectionClaim),
        )
      ) {
        return
      }

      const bridge = getBridge()
      void (async () => {
        try {
          const cache = await bridge.previewSession(sessionId)
          const currentDescriptor = shellRef.current.byId[sessionId]
          if (
            removedIdsRef.current.has(sessionId) ||
            !currentDescriptor?.restorable
          ) {
            return
          }
          if (cache) {
            dispatchPreviewTranscript({ type: 'preview-load', cache })
            openPreviewPane(sessionId, selectionClaim)
            return
          }
          if (claimLazyRestore(lazyRestoreClaimsRef.current, sessionId)) {
            await restoreLiveSession(sessionId, { focus: true, selectionClaim })
          }
        } catch (error) {
          setShellError(errorMessage(error))
        }
      })()
    },
    [openPreviewPane, restoreLiveSession, deliberatelyReopen],
  )

  // SESSIONS-UNIFICATION (operator ruling 2026-07-20) — open a terminal-created
  // session (a history row with no desktop registry row) as a real desktop
  // session, by its ENGINE session id. HC1: the renderer authors NO cwd — it
  // passes only the engine id; main resolves the workspace from the engine-written
  // baseline cache and spawns a resume through the same machinery as restore.
  //
  // Main dedups: if the id is ALREADY a desktop registry row (a stale-snapshot
  // race — a genuine history row is by definition not in the registry), the
  // returned descriptor is that existing row. Route it like a row click: a
  // restorable existing row goes through `performRestore` (spawn), not a bare
  // focus of an empty pane; a live/fresh-spawned one is focused directly. An
  // unresolvable id returns a typed error rendered honestly.
  const openHistorySession = useCallback(
    async (engineSessionId: string): Promise<SessionDescriptor | null> => {
      const selectionClaim = claimForegroundSelection(foregroundSelectionClaimRef.current)
      const bridge = getBridge()
      try {
        const result = await bridge.openHistorySession(engineSessionId)
        if (!result.ok) {
          setShellError(hostErrorMessage(result.error))
          return null
        }
        const descriptor = result.value
        if (!isForegroundSelectionCurrent(foregroundSelectionClaimRef.current, selectionClaim)) return descriptor
        deliberatelyReopen(descriptor)
        if (descriptor.restorable) {
          void performRestore(descriptor.appSessionId, selectionClaim)
          return descriptor
        }
        captureBeforePaneSwitch(() => {
          if (!isForegroundSelectionCurrent(foregroundSelectionClaimRef.current, selectionClaim)) return
          setActiveSessionId(descriptor.appSessionId)
          supersedeForegroundSelection(foregroundSelectionClaimRef.current)
          dispatchTabNavigation({
            type: 'select',
            target: { kind: 'session', sessionId: descriptor.appSessionId },
          })
        })
        return descriptor
      } catch (error) {
        setShellError(errorMessage(error))
        return null
      }
    },
    [performRestore, deliberatelyReopen, captureBeforePaneSwitch],
  )

  useEffect(() => {
    for (const [sessionId, pending] of pendingMessageActionsRef.current) {
      const error = sessionActionRuntime.errorBySession[sessionId]
      if (error?.requestId === pending.requestId) {
        pendingMessageActionsRef.current.delete(sessionId)
        dispatchSessionActionRuntime({
          type: 'discard-result',
          sessionId,
          requestId: pending.requestId,
        })
        toast(error.message, { tone: 'danger' })
        continue
      }
      const result =
        sessionActionRuntime.targetedByRequestId[pending.requestId]
      if (!result) {
        const hasEngine = connectionHasEngine(
          selectConnection(connection, sessionId).status,
        )
        if (!hasEngine) {
          pending.awaitingReconnect = true
        } else if (pending.awaitingReconnect) {
          pendingMessageActionsRef.current.delete(sessionId)
        }
        continue
      }
      const expectedVerb =
        pending.action === 'edit'
          ? 'editFromMessage'
          : pending.action === 'fork' ? 'branch' : 'branchFromMessage'
      if (
        result.sessionId !== sessionId ||
        result.verb !== expectedVerb
      ) {
        continue
      }
      pendingMessageActionsRef.current.delete(sessionId)
      dispatchSessionActionRuntime({
        type: 'discard-result',
        sessionId,
        requestId: pending.requestId,
      })
      if (!result.ok) {
        toast(result.message, { tone: 'danger' })
        continue
      }
      if (pending.action === 'fork') {
        if (result.branchEngineSessionId) {
          void openHistorySession(result.branchEngineSessionId)
        } else {
          toast('Could not open the forked session.', { tone: 'danger' })
        }
        continue
      }
      if (pending.action === 'edit') {
        if (!restorePromptIntoComposer(sessionId, result.selectedPrompt)) {
          toast('That message could not be restored.', { tone: 'danger' })
        }
        continue
      }
      if (
        !result.branchEngineSessionId ||
        result.selectedPrompt === undefined
      ) {
        toast('That message could not be restored.', { tone: 'danger' })
        continue
      }
      void openHistorySession(result.branchEngineSessionId).then(descriptor => {
        if (
          descriptor &&
          !restorePromptIntoComposer(
            descriptor.appSessionId,
            result.selectedPrompt,
          )
        ) {
          toast('That message could not be restored.', { tone: 'danger' })
        }
      })
    }
  }, [
    connection,
    openHistorySession,
    restorePromptIntoComposer,
    sessionActionRuntime,
    toast,
  ])

  // P4-29 — the ONE way a catalog row is opened, shared by the Sessions-page row
  // click and the ⋯ menu's Open/Restore verb. Those two had each re-derived the
  // routing, and the menu's copy was wrong: it ran a bare `selectTab` for a
  // restorable row, so a row whose own menu said "Restore" only re-focused a dead
  // pane. `resolveSessionOpenRoute` is now the single decision
  // (`sessionsCatalogState.ts`), so a new caller cannot reintroduce the split.
  const applyOpenRoute = useCallback(
    (route: SessionOpenRoute) => {
      if (route.kind === 'focus') selectTab(route.appSessionId)
      else if (route.kind === 'restore') void performRestore(route.appSessionId)
      else if (route.kind === 'history') void openHistorySession(route.engineSessionId)
    },
    [selectTab, performRestore, openHistorySession],
  )

  const openCatalogRow = useCallback(
    (row: MergedSessionRow) => {
      applyOpenRoute(resolveSessionOpenRoute(row))
    },
    [applyOpenRoute],
  )

  const createdPeerNavigation = useMemo(
    () => ({
      availabilityFor(appSessionId: SessionId) {
        const route = resolveCreatedPeerSessionRoute(
          sessionCatalogRows,
          appSessionId,
        )
        if (route === null) {
          return hostSnapshotReady ? ('unavailable' as const) : ('unknown' as const)
        }
        return route.kind === 'none'
          ? ('unavailable' as const)
          : ('available' as const)
      },
      open(appSessionId: SessionId) {
        const route = resolveCreatedPeerSessionRoute(
          sessionCatalogRows,
          appSessionId,
        )
        if (route === null || route.kind === 'none') {
          toast('This session is no longer available.', { tone: 'danger' })
          return
        }
        applyOpenRoute(route)
      },
      isNameAvailable(name: string) {
        const route = resolvePeerNameSessionRoute(sessionCatalogRows, name)
        return route !== null && route.kind !== 'none'
      },
      openByName(name: string) {
        const route = resolvePeerNameSessionRoute(sessionCatalogRows, name)
        if (route === null || route.kind === 'none') {
          toast('This session is no longer available.', { tone: 'danger' })
          return
        }
        applyOpenRoute(route)
      },
    }),
    [applyOpenRoute, hostSnapshotReady, sessionCatalogRows, toast],
  )

  async function executeDesktopNewChat(
    originSessionId: SessionId,
  ): Promise<DesktopCommandOutcome> {
    const descriptor = shellRef.current.byId[originSessionId]
    if (!descriptor) {
      setShellError('This chat is no longer available.')
      return { status: 'failed' }
    }
    if (desktopCommandPendingRef.current.has(originSessionId)) {
      return { status: 'already-pending' }
    }
    const allowed = canExecuteDesktopNewChat({
      hasOrigin: true,
      hasQueuedPrompt:
        selectPendingSubmit(pendingSubmitsRef.current, originSessionId) !== null ||
        selectQueuedPrompts(queuedPrompts, originSessionId).length > 0,
      hasProjectRoute: projectRoutesRef.current[originSessionId] !== undefined,
      workspaceBusy:
        descriptor.moving === true || descriptor.workspaceMove?.phase === 'moving',
      preparingAttachment: false,
      managedFolderUnavailable: false,
      creationPending: false,
    })
    if (!allowed) return { status: 'failed' }

    desktopCommandPendingRef.current = new Set([
      ...desktopCommandPendingRef.current,
      originSessionId,
    ])
    setDesktopCommandPending(new Set(desktopCommandPendingRef.current))
    const target: FreshSessionTarget = descriptor.binding?.kind === 'managed'
      ? { kind: 'managed' }
      : { kind: 'workspace', representativeSessionId: originSessionId }
    try {
      return await createFreshSession(target)
    } finally {
      const next = new Set(desktopCommandPendingRef.current)
      next.delete(originSessionId)
      desktopCommandPendingRef.current = next
      setDesktopCommandPending(next)
    }
  }

  function submitSession(
    sessionId: SessionId,
    event: FormEvent<HTMLFormElement> | null,
  ): void {
    event?.preventDefault()
    const submittedDraft = selectPromptDraft(promptDraftsRef.current, sessionId)
    if (isDesktopNewChatCommand(submittedDraft)) {
      void executeDesktopNewChat(sessionId).then(result => {
        if (result.status === 'created') {
          if (selectPromptDraft(promptDraftsRef.current, sessionId) === submittedDraft) {
            updatePromptDrafts(drafts => reducePromptDrafts(drafts, sessionId, ''))
            setHistoryNavigation(current => ({ ...current, [sessionId]: EMPTY_HISTORY_NAV }))
          }
          showCreatedSession(result.sessionId)
        }
      })
      return
    }
    if (projectRoutesRef.current[sessionId]) {
      toast('Finish the pending message first.', { tone: 'info' })
      return
    }
    const sessionLog = selectRawMessageLog(logRef.current, sessionId)
    const preview = hasPreviewTranscript(previewTranscriptRef.current, sessionId)
    const sessionConnection = selectConnection(connection, sessionId)
    const images = selectImageAttachments(imageAttachmentState, sessionId)
    const file = selectFileAttachment(fileAttachmentState, sessionId)
    // Collapsed-paste tokens are expanded back to their full text before submit
    // — the engine receives plain prompt text, never a `[Pasted text #N]` ref
    // (parity `expandPastedTextRefs`, src/history.ts:81 / handlePromptSubmit.ts:216).
    // CC-16 — a submit with no engine attached YET is parked, never dropped
    // (`connectPending`: a preview pane, an in-flight spawn, an idle park). A
    // mid-turn submit is NOT parked: it goes out and the engine queues it into
    // the running turn. Only a terminal session refuses outright.
    const action = planSessionSubmit({
      draft: selectPromptDraft(promptDrafts, sessionId),
      pasteEntries: selectSessionPasteState(pasteState, sessionId).entries,
      hasImages: images.length > 0 || file !== null,
      preview,
      connectionStatus: sessionConnection.status,
      connectionInputEnabled: sessionConnection.inputEnabled,
      logInputEnabled: sessionLog.inputEnabled,
      alreadyParked: selectPendingSubmit(pendingSubmits, sessionId) !== null,
    })
    if (action.type === 'ignore') {
      // The one `ignore` the user can act on: they typed something and pressed
      // Enter, and it stayed put because a prompt is already waiting on the
      // spawn. The arrow greys out to say so, but Enter bypasses the arrow, so
      // without this the keystroke reads as swallowed.
      if (
        selectPendingSubmit(pendingSubmits, sessionId) !== null &&
        selectPromptDraft(promptDrafts, sessionId).trim().length > 0
      ) {
        toast('Only one message can be queued at a time.', { tone: 'info' })
      }
      return
    }
    const text = action.text
    const observedProposal = preview ? null
      : selectObservedProposal(sessionLog.messages, selectTranscriptRows(transcriptRef.current, sessionId))
    const submitPrompt = buildSubmitPrompt(text, images)
    // Both paths retire the draft the same way: the prompt has left the
    // composer, so the pastes it expanded are spent and it joins ↑/↓ history.
    // A parked prompt that is later released comes back as its expanded text
    // (`restoreDraftWithPending`) — the pills are gone, the content is not.
    const retireDraft = (): void => {
      setHistoryNavigation(current => ({ ...current, [sessionId]: EMPTY_HISTORY_NAV }))
      updatePromptDrafts(drafts => reducePromptDrafts(drafts, sessionId, ''))
      setPasteState(prev => reduceSessionPastesCleared(prev, sessionId))
      setImageAttachmentState(prev =>
        reduceSessionImagesReplaced(prev, sessionId, []),
      )
      setFileAttachmentState(prev => reduceFileAttachmentRemoved(prev, sessionId))
      setHistoryState(prev => reduceHistoryPushed(prev, sessionId, text))
    }
    if (action.type === 'hold') {
      setPendingSubmits(prev =>
        reducePendingSubmitHeld(prev, sessionId, {
          text,
          images,
          file,
          showQueuedRow: action.showQueuedRow,
          observedProposal,
        }),
      )
      retireDraft()
      setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
      return
    }

    // This is the existing transport-agnostic app.submit path. Do not send a
    // goalSnapshot unless the renderer actually owns one; if added later, the
    // sidecar's T4 parseThreadGoal validation remains the trust boundary.
    // D5 — the correlation id for THIS submit. Minted here, before the send, and
    // carried back on the one answer this submit gets, which is what lets the
    // retained copy below be paired exactly rather than by position.
    const submitId = newRequestId()
    const instantQueue = isTurnRunning(sessionConnection)
    if (instantQueue) dispatchQueuedPrompts({ type: 'submitted', sessionId, submitId, text })
    try {
      getBridge().submit(sessionId, submitPrompt, {
        submitId,
        composer: true,
        observedProposal,
        ...(file ? { fileAttachmentToken: file.token } : {}),
      })
      // D5 — the clear below is OPTIMISTIC: the sidecar can still refuse this
      // (the mid-turn depth cap), and its answer arrives long after. Retain the
      // exact message, images included, until that answer says which way it went.
      // `↑` history keeps only the text, so without this the attachments are
      // unrecoverable in principle, not just in practice.
      retainedSubmitsRef.current = reduceRetainedSubmitHeld(
        retainedSubmitsRef.current,
        sessionId,
        { submitId, text, images: [...images], file },
      )
      retireDraft()
      setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
    } catch (error) {
      if (instantQueue) dispatchQueuedPrompts({ type: 'submit-failed', sessionId, submitId })
      setTransportErrors(prev =>
        reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
      )
    }
  }

  // CC-16 drain — the parked prompt rides the SAME `app.submit` the moment an
  // engine is attached, which is the end of the ~0.6 s spawn. It does NOT wait
  // for a turn boundary: a spawn that lands on a session already mid-turn still
  // flushes, because the sidecar queues a mid-turn prompt into the engine.
  // A terminal status releases it back into the composer instead: a queued
  // prompt must never disappear on a spawn that never finishes.
  //
  // IDLE-PARK adds the `restore` arm: an idle-parked session has no spawn coming
  // and no turn to end, so the drain ASKS for the engine back and keeps holding.
  // That is what makes a reclaimed engine invisible — the user's Enter restores
  // and sends, and no Restart button is involved.
  useEffect(() => {
    for (const sessionId of Object.keys(pendingSubmits)) {
      const pending = pendingSubmits[sessionId]
      if (pending === undefined) continue
      const outcome = resolveDismissiblePendingSubmit(
        selectConnection(connection, sessionId),
        sessionId,
        shellRef.current.byId[sessionId],
        shellRef.current.dismissals ?? [],
      )
      if (outcome === 'wait') continue
      if (outcome === 'restore') {
        restoreParkedSession(sessionId)
        continue
      }
      if (outcome === 'release') {
        releasePendingSubmit(sessionId)
        continue
      }
      const submitId = newRequestId()
      try {
        getBridge().submit(
          sessionId,
          buildSubmitPrompt(pending.text, pending.images ?? []),
          {
            submitId,
            composer: true,
            observedProposal: pending.observedProposal ?? null,
            ...(pending.file
              ? { fileAttachmentToken: pending.file.token }
              : {}),
          },
        )
        // D5 — the drain hands over the SAME `app.submit`, so it can be refused
        // the same way; clearing the park below is as optimistic as the
        // composer clear in `submitSession`.
        retainedSubmitsRef.current = reduceRetainedSubmitHeld(
          retainedSubmitsRef.current,
          sessionId,
          {
            submitId,
            text: pending.text,
            images: [...(pending.images ?? [])],
            file: pending.file ?? null,
          },
        )
        setPendingSubmits(prev => reducePendingSubmitCleared(prev, sessionId))
        setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
      } catch (error) {
        releasePendingSubmit(sessionId)
        setTransportErrors(prev =>
          reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
        )
      }
    }
  }, [connection, pendingSubmits, releasePendingSubmit, restoreParkedSession])

  const notificationRetryBlockedIds = useMemo(() => new Set(
    selectShellDescriptors(shell).filter(descriptor => {
      const id = descriptor.appSessionId
      const local = notificationRetryLocalBlocks[id]
      return connectionHasEngine(selectConnection(connection, id).status) && retryComposerBlocked({
        draft: selectPromptDraft(promptDrafts, id),
        imageCount: selectImageAttachments(imageAttachmentState, id).length,
        hasFile: selectFileAttachment(fileAttachmentState, id) !== null,
        attachmentPending: (local?.attachments ?? 0) > 0,
        workspaceBusy: descriptor.moving === true || branchSwitchPendingSessions.has(id),
        folderUnavailable: local?.folder === true,
        hasProjectRoute: !!projectRoutes[id],
      })
    }).map(descriptor => descriptor.appSessionId),
  ), [shell, connection, promptDrafts, imageAttachmentState, fileAttachmentState, branchSwitchPendingSessions, projectRoutes, notificationRetryLocalBlocks])
  const reportedNotificationRetryRef = useRef<string | null>(null)
  useEffect(() => {
    const ids = [...notificationRetryBlockedIds].sort()
    const key = ids.join(' ')
    if (reportedNotificationRetryRef.current === key) return
    try {
      getBridge().reportNotificationRetryBlocked?.(ids)
      reportedNotificationRetryRef.current = key
    } catch (error) {
      console.warn('Notification retry state could not be delivered', error)
    }
  }, [notificationRetryBlockedIds])
  // Only chat panes count finished turns and peer-opened sessions as seen.
  // Include the active session while the shown pane catches up to a focus change.
  const onScreenSessions = useMemo(() => {
    const visible = new Set<SessionId>()
    if (activeView === 'chat') {
      if (shownSessionId) visible.add(shownSessionId)
      if (activeSessionId) visible.add(activeSessionId)
    }
    return visible
  }, [activeView, shownSessionId, activeSessionId])
  useEffect(() => {
    onScreenSessionsRef.current = onScreenSessions
    dispatchSessionWork({ type: 'seen', sessionIds: [...onScreenSessions] })
  }, [onScreenSessions])
  // `shell.byId` too: a peer can wake the session already on screen.
  useEffect(() => {
    dispatchShell({ type: 'peer-opens-seen', sessionIds: [...onScreenSessions] })
  }, [onScreenSessions, shell.byId])

  // The work mark each sidebar row and tab shows, for every session any store knows about.
  const sessionWorkMarks = useMemo(() => {
    const marks = new Map<SessionId, SessionWorkMark>()
    const ids = new Set<SessionId>([
      ...(Object.keys(connection.sessions) as SessionId[]),
      ...(Object.keys(sessionWork.sessions) as SessionId[]),
      ...(Object.keys(workersState.bySession) as SessionId[]),
    ])
    for (const sessionId of ids) {
      const mark = selectSessionWorkMark({
        connection: connection.sessions[sessionId],
        pendingPermissionCount: selectPendingPermissionCount(permissions, sessionId),
        work: sessionWork.sessions[sessionId],
        workers: selectLiveWorkersSnapshot(workersState, sessionId),
      })
      if (mark) marks.set(sessionId, mark)
    }
    return marks
  }, [connection, permissions, sessionWork, workersState])

  const setSessionPrompt = useCallback(
    (
      sessionId: SessionId,
      value: string,
      reason: DraftWriteReason = 'edit',
      restoredPastes?: readonly PasteEntry[],
    ) => {
      if (branchSwitchSourcesRef.current.has(sessionId)) return
      if (reason === 'edit') clearOlderDraftNotice(sessionId)
      updatePromptDrafts(drafts => reducePromptDrafts(drafts, sessionId, value), reason === 'history-nav')
      // Prune only on a genuine edit; a transient ↑/↓ history-nav write must NOT
      // drop a live, uncommitted paste that ↓ is about to restore.
      setPasteState(prev =>
        reducePasteStateForDraftWrite(
          restoredPastes ? reduceSessionPastesRestored(prev, sessionId, restoredPastes) : prev,
          sessionId, value, reason,
        ),
      )
    },
    [],
  )

  const addSessionPaste = useCallback(
    (
      sessionId: SessionId,
      currentDraft: string,
      content: string,
      // P4-24: splice the `[Pasted text #N]` token in at the CARET (the textarea
      // selection the paste replaced), not blindly at the end of the draft (the
      // old single-line adaptation's §0 flag). Absent selection → append.
      selectionStart?: number,
      selectionEnd?: number,
    ): void => {
      const { state: nextPasteState, token } = reducePasteAdded(
        pasteState,
        sessionId,
        content,
      )
      setPasteState(nextPasteState)
      const start = selectionStart ?? currentDraft.length
      const end = selectionEnd ?? currentDraft.length
      setSessionPrompt(
        sessionId,
        currentDraft.slice(0, start) + token + currentDraft.slice(end),
      )
    },
    [pasteState, setSessionPrompt],
  )

  const removeSessionPaste = useCallback(
    (
      sessionId: SessionId,
      currentDraft: string,
      entry: PasteEntry,
      at: number,
    ): void => {
      const token = formatPasteRef(entry.id, entry.numLines)
      // Cut the clicked occurrence only, and let the ordinary 'edit' prune
      // decide the stored text's fate: it drops the entry when no reference is
      // left, and keeps it while a duplicate token still stands. Dropping the
      // entry here outright would strand that surviving pill with nothing
      // behind it, so it would submit as the literal token.
      setSessionPrompt(
        sessionId,
        removePasteOccurrence(currentDraft, token, at),
      )
    },
    [setSessionPrompt],
  )

  // The card the keyboard shortcuts act on: first un-answered, un-snoozed.
  const pendingPermission =
    activeConnection.status === 'ready'
      ? selectVisiblePermission(permissions, activeSessionId)
      : null

  const respondToPermission = useCallback(
    (
      sessionId: SessionId,
      requestId: string,
      response: PermissionResponseInput,
    ) => {
      // One answer per request. A second response for the same id is rejected by
      // the sidecar as unknown, and that rejection un-marks the card as answered,
      // re-enabling Allow/Deny on a request that is already decided.
      const answered = selectPermissionQueue(permissions, sessionId).some(
        item => item.request.requestId === requestId && item.submitted,
      )
      if (answered) return
      dispatchPermission({ type: 'submitted', sessionId, requestId })
      const error = sendPermissionResponse(
        getBridge(),
        sessionId,
        requestId,
        response,
      )
      if (error) {
        dispatchPermission({ type: 'submissionFailed', sessionId, requestId })
        setTransportErrors(prev => reduceTransportErrorSet(prev, sessionId, error))
      } else {
        setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
      }
    },
    [permissions],
  )

  // A request with its OWN dedicated renderer owns the keyboard while it is up:
  // AskQuestionFlow registers a `window` keydown listener (`AskQuestionFlow.tsx`),
  // and PlanPanel registers a `document` one through `useModalFocus`
  // (`overlayFocus.ts:345`). Either way, a permission card live alongside one of
  // them would let a single Enter resolve two unrelated requests — answering a
  // question would also allow a parallel Bash call. Nulling the target below is
  // what prevents it: the card never registers a listener at all.
  const dedicatedFlowOwnsKeyboard =
    selectAskQuestion(permissions, activeSessionId) !== null ||
    selectPlanReview(permissions, activeSessionId) !== null

  // The card that takes focus and advertises the keys, kept in lockstep with the
  // listener below so a card can never claim keys the listener does not deliver:
  // exactly the request the handler answers, and nothing while a dedicated flow
  // holds the keyboard.
  const permissionKeyTargetRequestId =
    pendingPermission && !dedicatedFlowOwnsKeyboard
      ? pendingPermission.requestId
      : null

  // The select list's cursor and its keyboard both live on the card that owns
  // them (`PermissionPrompt.tsx`), not here. They were App state + an App
  // `document` listener, which meant moving a highlight one row re-rendered the
  // whole shell. `permissionKeyTargetRequestId` above is the entire contract
  // between the two: exactly one card is ever handed it, so exactly one
  // listener exists, and it is never registered beside a dedicated flow's.

  // Shell keyboard: keyboard-first mixed-tab switching + create/close (⌘T new,
  // ⌘W close selected tab, ⌘1..9 by visible strip order). Only fires on a
  // meta/ctrl chord, and the permission card's own list claims Ctrl for exactly
  // ⌃P/⌃N (`permissionKeyIntent`), which this handler does not use — so the two
  // key maps stay disjoint even where both accept Ctrl.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      if (event.shiftKey && (event.key === 'b' || event.key === 'B')) {
        if (!activeSessionId) return
        event.preventDefault()
        const paneTranscript = selectPaneTranscript({ previewState: previewTranscriptRef.current, sessionId: activeSessionId,
          previewOpen: shellRef.current.previews[activeSessionId] === true, liveTranscript: transcriptRef.current }).transcript
        const rows = selectNestedTranscriptRows(paneTranscript, activeSessionId, true)
        const order = selectTranscriptRows(paneTranscript, activeSessionId, true).map(row => row.id)
        const candidate = newestPaneFilePath(rows, order, shellRef.current.byId[activeSessionId]?.contextTransitions)
        const hasFile = getFilePaneSession(activeSessionId).lastPath ?? candidate
        void toggleFilePane(activeSessionId, candidate).then(result => {
          if (!result.ok) toast(result.message, { tone: 'warn' })
        }).catch(() => { if (hasFile) toast(normalizeLocalhostPreviewUrl(hasFile) ? 'Could not open this page' : 'Could not open this file', { tone: 'warn' }) })
        return
      }
      if (event.key === 'k' || event.key === 'K') {
        // Settings owns this chord for its search field. An already-open
        // palette still owns the chord that closes it.
        if (activeView === 'settings' && !paletteOpen) return
        // ⌘K toggles the command palette. Palette-internal keys (↑↓/↵/Esc) are
        // handled on its own focused input, so this only owns the open chord.
        event.preventDefault()
        setPaletteOpen(open => !open)
        return
      }
      if (event.key === 't' || event.key === 'T') {
        // New tabs share the project-aware action with the sidebar and palette.
        event.preventDefault()
        void newChat(true)
        return
      }
      if (event.key === 'w' || event.key === 'W') {
        const selected = tabNavigationRef.current.selected
        if (!selected) return
        event.preventDefault()
        if (selected.kind === 'session') void closeTab(selected.sessionId, true)
        else {
          closePage(selected.page)
          peekWorkspaceTabs()
        }
        return
      }
      if (event.key >= '1' && event.key <= '9') {
        const target = tabBarEntries[Number(event.key) - 1]
        if (!target) return
        event.preventDefault()
        if (target.kind === 'session') selectTab(target.model.descriptor.appSessionId, true)
        else openPage(target.page)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [newChat, closeTab, closePage, openPage, selectTab, tabBarEntries, activeView, paletteOpen, activeSessionId, transcriptRef, toast, peekWorkspaceTabs])

  function copyForLlm(sessionId: SessionId): void {
    const text = buildDebugExport(
      selectTranscriptRows(transcriptRef.current, sessionId),
      selectRawMessageLog(logRef.current, sessionId),
    )
    void navigator.clipboard.writeText(text)
  }

  /**
   * The ⋯ menu's `copy-ids` verb: the two ids that address one session, in the
   * `app … / engine …` labelling the deleted composer debug line used, so a
   * paste into a log search or a `--resume` still reads the same. Missing id →
   * `none`, which is the honest answer and what that line printed too.
   */
  function copySessionIds(row: MergedSessionRow): void {
    const text =
      `app ${row.appSessionId ?? 'none'}\n` +
      `engine ${selectRowEngineSessionId(row) ?? 'none'}`
    void navigator.clipboard
      .writeText(text)
      .then(() => toast('Session ids copied to clipboard', { tone: 'success' }))
      .catch(() =>
        toast('Could not write to the clipboard', { tone: 'warn' }),
      )
  }
  function copySessionId(row: MergedSessionRow): void {
    const engineSessionId = selectRowEngineSessionId(row)
    if (!engineSessionId) return
    void navigator.clipboard.writeText(engineSessionId)
      .then(() => toast('Session ID copied to clipboard', { tone: 'success' }))
      .catch(() => toast('Could not write to the clipboard', { tone: 'warn' }))
  }

  const shownPane = shownSessionId && tabDescriptorsById.has(shownSessionId)
    ? renderSessionPane(shownSessionId, selectRawMessageLog(state, shownSessionId), transcript, previewTranscript)
    : null

  function renderSessionPane(
    sessionId: SessionId,
    sessionLog: RawMessageSessionLog,
    liveTranscript: TranscriptState,
    previewState: PreviewTranscriptState,
  ) {
	      const sessionConnection = selectConnection(connection, sessionId)
	      const priorRemovals = removedIdsRef.current.get(sessionId)
	      const sessionPermissionQueue =
	        sessionConnection.status === 'ready'
	          ? selectPermissionQueue(permissions, sessionId)
	          : []
	      // P4-11: PlanBar/PlanPanel own the ExitPlanMode request exclusively
	      // (TUI parity — it has its own dedicated renderer, not the generic
	      // per-tool card); the generic queue below is shown minus that request.
	      const sessionPlanReview =
	        sessionConnection.status === 'ready'
	          ? selectPlanReview(permissions, sessionId)
	          : null
	      // P4-20: AskQuestionFlow owns the AskUserQuestion request exclusively,
	      // the same way (its own dedicated renderer + keyboard handler).
	      const sessionAskQuestion =
	        sessionConnection.status === 'ready'
	          ? selectAskQuestion(permissions, sessionId)
	          : null
	      // What the question card's kicker counts. NOT the generic queue plus
	      // one: that queue drops the plan review and every ask request, so a
	      // queued ExitPlanMode went uncounted while already-submitted rows were
	      // counted — the exact mistake `PermissionQueue`'s `awaitingAnswer`
	      // exists to avoid. This selector is the session-wide "still needs an
	      // answer" count, which is what the kicker means.
	      const sessionAskPendingCount = selectPendingPermissionCount(
	        permissions,
	        sessionId,
	      )
	      // The generic per-tool card queue = the pending queue minus both
	      // dedicated-renderer families (plan + ask).
	      const sessionDisplayQueue =
	        sessionConnection.status === 'ready'
	          ? selectGenericPermissionQueue(
	              selectNonPlanPermissionQueue(permissions, sessionId),
	            )
	          : []
	      const descriptor = tabDescriptorsById.get(sessionId)
          // Background cache admission must not replace a tab's fuller live
          // projection when its engine parks. Only an explicitly opened preview
          // pane reads the bounded cache and its related metadata.
          const panelTranscript = selectPaneTranscript({
            previewState,
            sessionId,
            previewOpen: shell.previews[sessionId] === true,
            liveTranscript,
          })
	      // The whole composer rail's display-vs-capability split, derived in one
	      // testable place (`composerRailModel.ts`) rather than as a dozen
	      // expressions here. It owns which values outlive the session's engine
	      // and which controls stay armed.
	      const rail = selectComposerRail({
	        runControls,
	        permissions,
	        accounts,
	        connectionStatus: sessionConnection.status,
	        sessionId,
	      })
		      // In-session empty-state Welcome context (read-only): the pool view for
		      // THIS pane, freshest-first (see `railAccounts` for why a pane with no
		      // engine reads the polled global feed rather than its own frozen copy).
	      const panelAccounts = rail.accountsSnapshot
		      const panelWorkersSnapshot = selectLiveWorkersSnapshot(workersState, sessionId)
		      const panelWorkers = panelWorkersSnapshot?.workers ?? EMPTY_WORKERS
          const panelTasks = selectTasksSnapshot(tasks, sessionId)
	      // Read-only git branch for the empty-state meta strip. The SESSION's own
	      // snapshot leads: the catalog's `gitBranch` is only written when a
	      // message is persisted (`src/utils/sessionStorage.ts:1464`), so it is
	      // always absent in the one state this strip renders in — the empty
	      // transcript — and the column read "none" in every repo. The catalog
	      // stays as the fallback for a session whose sidecar snapshot has not
	      // landed yet (or a restored row with no live process). Matched on
	      // `appSessionId` for the same reason `activeSessionRow` is (:911):
	      // `row.sessionId` holds the engineSessionId once one is assigned, so
	      // matching on it misses every session that has reached ready.
	      const panelDiagnostics = selectDiagnosticsSnapshot(diagnostics, sessionId)
	      const panelBranch =
	        panelDiagnostics?.gitBranch ??
	        branchSeeds[sessionId] ??
	        sessionCatalogRows.find(r => r.appSessionId === sessionId)?.gitBranch ??
	        null
	      // Where this session's tools actually run. "Locally" is not a constant:
	      // a sandboxed session does not run in the checkout the same way.
	      const panelSandboxed = panelDiagnostics?.sandboxEnabled
	      // P4-24c — the LIVE composer run-controls seam (Model/effort/fast + the
	      // real picker options), re-broadcast on every change so the faces reflect
	      // this session's current state with no respawn. Supersedes the P4-24 read
	      // from the spawn-frozen diagnostics snapshot for the composer faces.
	      // LIVE, so it disarms with the process; the values the faces DISPLAY come
	      // off `rail`, which does not.
	      const panelRunControls = rail.liveRunControls
	      // Per-category context occupancy for the donut popover; null until the
	      // sidecar has produced one for this session.
	      const panelContextBreakdown = selectContextBreakdown(
	        contextBreakdown,
	        sessionId,
	      )
	      const panelProvider = rail.provider
	      const panelLeases = selectLeaseSnapshot(leases, sessionId)
	      const panelLastMainFailoverAccountId = selectLastMainFailoverAccountId(
	        leases,
	        sessionId,
	      )
	      // The face names the account this session ROUTES through, which is its
	      // main lease, not the pool's persisted active row. See
	      // `selectSessionCodexAccount` for why the two drift.
	      const panelActiveCodexAccount =
	        panelProvider === 'openai'
	          ? selectSessionCodexAccount({
	              roster: panelAccounts,
	              leases: panelLeases,
	              lastMainFailoverAccountId: panelLastMainFailoverAccountId,
	              accounts,
	              sessionId,
	            })
	          : null
	      const panelActiveAnthropicAccount =
	        shouldShowAnthropicPoolAccount(panelProvider, panelAccounts)
	          ? selectActiveAnthropicAccount(panelAccounts)
	          : null
      // The composer slash picker's rich catalog (name + arg-hint + description)
      // for THIS pane's session, from the `slash-catalog.snapshot` read seam.
      const panelSlashCatalog = selectSlashCatalog(slashCatalog, sessionId)
	      return {
	        sessionId,
	        descriptor,
	        connection: sessionConnection,
	        content: (
          <FilePaneFilesContext.Provider value={{ transcript: panelTranscript.transcript, cwd: descriptor?.cwd ?? null, contextTransitions: descriptor?.contextTransitions }}>
	          <SessionPane
	            projects={projects}
            newChatWorkspaces={workspaceChoices}
            onSelectNewChatWorkspace={workspace => {
              if (descriptor?.binding?.kind !== 'managed' || descriptor.moving) return
              void getBridge().moveSession(sessionId, workspace.target).then(result => {
                if (!result.ok) toast(result.error.message, { tone: 'warn' })
              }).catch(() => toast('Could not move this Chat.', { tone: 'warn' }))
            }}
	            /* P4-32b read seam, reused: the agent card names the Codex account
	             * its worker holds. This pane's own session, not the active one. */
	            leases={panelLeases}
	            accountsSnapshot={panelAccounts}
	            accountsUsagePending={accountsUsagePending}
	            activeAccount={panelActiveCodexAccount}
	            activeAnthropicAccount={panelActiveAnthropicAccount}
	            accountsLastResult={accounts.lastResult}
            turnStartedAt={turnStarts.get(sessionId)?.at ?? null}
            onSwitchAccount={rail.canSwitchAccount ? verb => {
              // The composer profile popover's switch — the engine's own
              // `account.switch` verb to THIS pane's sidecar (its sessionId, not
              // the globally-active one), mirroring the run-control verbs. The
              // renderer only NAMES the id; the sidecar re-resolves it (T6).
              // The verb (with its correlation requestId) is minted by
              // SessionPane itself (ACCT-5) so it can track the same id it
              // dispatches here against `accounts.lastResult`.
              try {
                getBridge().accountVerb(sessionId, verb)
                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
              } catch (error) {
                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
              }
            } : undefined}
            onManageAccounts={() => openPage('accounts')}
            onSignInAndReconnect={accountId => signInAndReconnectChat(sessionId, accountId)}
            onOpenAccountSwitcher={() => getBridge().refreshAccountsPool()}
	            activeConnection={sessionConnection}
	            activeDescriptor={descriptor}
	            activeLog={sessionLog}
                onDismissLogNotice={notice => dispatch({
                  type: 'notice-dismissed', sessionId, notice,
                })}
	            outputTokens={selectOutputTokens(outputTokens, sessionId)}
	            activeSessionId={sessionId}
	            createdPeerNavigation={createdPeerNavigation}
	            toolCardExpansionStore={toolCardExpansionStoreRef.current}
                isActivePane={sessionId === activeSessionId}
                composerFocusRequest={composerFocusRequests[sessionId]}
                preview={panelTranscript.preview}
                onMessageAction={
                  !panelTranscript.preview &&
                  descriptor?.moving !== true &&
                  connectionHasEngine(sessionConnection.status)
                    ? handleMessageAction
                    : undefined
                }
                onPreviewEngage={() => engagePreview(sessionId)}
                previewRunFacts={panelTranscript.runFacts}
	            branch={panelBranch}
	            branchSwitchPending={branchSwitchPendingSessions.has(sessionId)}
	            branchSwitchTarget={branchSwitchTargets[sessionId] ?? (panelDiagnostics ? null : branchSeeds[sessionId] ?? null)}
	            onFocusBranchChat={selectTab}
	            onSwitchBranch={descriptor?.status === 'ready' ? branch => switchBranchForSession(sessionId, branch) : undefined}
	            sandboxed={panelSandboxed}
	            model={rail.model}
	            modelLabel={rail.modelLabel}
	            reasoningEffort={rail.reasoningEffort}
	            fastMode={rail.fastMode}
	            contextWindow={rail.contextWindow}
	            lastPermissionMode={rail.lastPermissionMode}
	            runControls={panelRunControls}
	            readOnlyRunControls={rail.readOnlyRunControls}
	            contextBreakdown={panelContextBreakdown}
	            // Only a pane with an engine behind it can be asked. The donut is
	            // the one composer face that renders without one: it reads cached
	            // run facts on a preview, where every sibling face is blank because
	            // its live seam is null. So it is the only face that could send a
	            // verb to a session the supervisor does not have, and that reply is
	            // a `session_not_found` error frame, which the connection reducer
	            // maps to `dead`. Opening the popover on a previewed or finished
	            // session therefore raised "This session is no longer available"
	            // over a good cached transcript and released any parked prompt. The
	            // percentage still shows; only the recompute is withheld.
	            //
	            // The gate asks `connectionHasEngine`, not "is it terminal": an
	            // idle-PARKED session is deliberately non-terminal and still has no
	            // process, so the terminal test alone would have re-opened this exact
	            // bug on the one state that most looks fine.
	            onRequestContextBreakdown={
		              panelTranscript.preview ||
		              !connectionHasEngine(sessionConnection.status)
	                ? undefined
	                : () => {
	                    // Best-effort: the analysis is expensive and its absence
	                    // degrades to the aggregate row, so a transport failure
	                    // must not raise a transport-error banner the way a
	                    // user-initiated WRITE verb does.
	                    try {
	                      getBridge().contextBreakdownVerb(sessionId, {
	                        type: 'context-breakdown.request',
	                        requestId: newRequestId(),
	                      })
	                    } catch {
	                      // no-op: the popover keeps the snapshot it already has
	                    }
	                  }
	            }
            // The donut's Compact row. `/compact` is an ordinary slash submit:
            // the sidecar loads the real command catalog and the engine parses
            // and runs it (`sessionController.ts:306`), and the composer's own
            // picker only ever fills draft TEXT (`pickSlashCommand`), so this
            // string is byte-identical to a typed one.
            //
            // It deliberately does NOT go through the composer draft.
            // `submitSession` sends whatever the draft holds and then retires it
            // — clearing the text, DROPPING that session's collapsed-paste
            // entries, and pushing the sent string into ↑/↓ history. Routing a
            // button through it would destroy a half-typed prompt and its
            // attachments to send a word the user never typed. Appending is not
            // an option either: `parseSlashDraft` matches a whole-draft `/token`
            // only, so `text /compact` would reach the model as prose.
            //
            // Unconditional here: the pane gates it on the same `composerGate`
            // the send arrow reads, which is strictly tighter than the
            // preview/has-engine test its sibling `onRequestContextBreakdown`
            // needs (that one is reachable on a preview pane; this is not).
            onCompact={() => {
              try {
                getBridge().submit(sessionId, '/compact')
                setTransportErrors(prev =>
                  reduceTransportErrorCleared(prev, sessionId),
                )
              } catch (error) {
                // User-initiated, so a failure surfaces the way a failed send
                // does rather than vanishing.
                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
              }
            }}
            slashCatalog={panelSlashCatalog}
	            onSetModel={model => {
	              try {
	                getBridge().runControlVerb(sessionId, {
	                  type: 'model.set',
	                  requestId: newRequestId(),
	                  model,
	                })
	                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
	              } catch (error) {
	                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
	              }
	            }}
	            onSetEffort={effort => {
	              try {
	                getBridge().runControlVerb(sessionId, {
	                  type: 'effort.set',
	                  requestId: newRequestId(),
	                  effort,
	                })
	                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
	              } catch (error) {
	                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
	              }
	            }}
                onSetPersistent={active => {
                  try {
                    getBridge().runControlVerb(sessionId, {
                      type: 'persistent.set',
                      requestId: newRequestId(),
                      active,
                    })
                    setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
                  } catch (error) {
                    setTransportErrors(prev =>
                      reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                    )
                  }
                }}
	            onSetFast={active => {
	              try {
	                getBridge().runControlVerb(sessionId, {
	                  type: 'fast.set',
	                  requestId: newRequestId(),
	                  active,
	                })
	                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
	              } catch (error) {
	                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
	              }
	            }}
			            workers={panelWorkers}
		            tasksSnapshot={panelTasks}
		            onBackgroundSubagent={toolUseId => {
		              try {
		                getBridge().taskControlVerb(sessionId, {
		                  type: 'task.background.one',
		                  requestId: newRequestId(),
		                  toolUseId,
		                })
		                setTransportErrors(prev =>
		                  reduceTransportErrorCleared(prev, sessionId),
		                )
		              } catch (error) {
		                setTransportErrors(prev =>
		                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
		                )
		              }
		            }}
	            onOpenTasks={(agentId, workersTab) => {
              selectShownSession(sessionId)
              openTasksDialog(agentId, workersTab)
            }}
	            allowPermission={(requestId, applySuggestions = []) => {
	              const item = sessionPermissionQueue.find(
	                candidate => candidate.request.requestId === requestId,
	              )
	              if (!item) return
	              respondToPermission(
	                sessionId,
	                requestId,
	                buildAllowResponse(item.request, applySuggestions),
	              )
	            }}
	            copyForLlm={() => copyForLlm(sessionId)}
	            denyPermission={(requestId, message) =>
	              respondToPermission(
	                sessionId,
	                requestId,
	                buildDenyResponse(message),
	              )
	            }
	            onApprovePlan={mode => {
	              if (!sessionPlanReview || sessionPlanReview.submitted) return
	              const requestId = sessionPlanReview.request.requestId
	              const optionIndex = PLAN_APPROVE_OPTIONS.findIndex(option => option.mode === mode)
	              if (optionIndex < 0) return
	              dispatchPermission({ type: 'submitted', sessionId, requestId })
	              try {
	                getBridge().approvePlan(sessionId, requestId, optionIndex)
	                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
	              } catch (error) {
	                dispatchPermission({ type: 'submissionFailed', sessionId, requestId })
	                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
	              }
	            }}
	            onRevisePlan={message => {
	              if (!sessionPlanReview || sessionPlanReview.submitted) return
	              respondToPermission(
	                sessionId,
	                sessionPlanReview.request.requestId,
	                buildDenyResponse(message),
	              )
	              toast('Sent. The agent will revise the plan.', { tone: 'info' })
	            }}
	            askQuestion={sessionAskQuestion}
                pendingQuestions={pendingQuestions.sessions[sessionId]}
                pendingQuestionsSuspended={sessionConnection.status !== 'ready'}
                onReplyPendingQuestions={batch => sendQuestionVerb(getBridge(), sessionId, { type: 'askUserQuestion.reply', ...batch })}
                onDismissPendingQuestion={request => sendQuestionVerb(getBridge(), sessionId, { type: 'askUserQuestion.dismiss', ...request })}
                askDraft={sessionAskQuestion ? questionDrafts[sessionId]?.[sessionAskQuestion.request.requestId] : undefined}
                onAskDraftChange={draft => {
                  if (!sessionAskQuestion) return
                  const requestId = sessionAskQuestion.request.requestId
                  setQuestionDrafts(current => ({ ...current, [sessionId]: { ...current[sessionId], [requestId]: draft } }))
                }}
	            askPendingCount={sessionAskPendingCount}
	            onAnswerQuestions={answers => {
	              // P4-20 — the answer round-trips via the dedicated
	              // `answerQuestions` verb (NOT respondPermission): the renderer
	              // sends option indices + freeform; the sidecar re-attaches the
	              // engine's own labels and resolves the pending request as an allow
	              // (decisions/ASK-USER-QUESTION-ANSWER.md). Track submit like a
	              // permission response so the flow can show its in-flight state.
	              if (!sessionAskQuestion) return
	              const requestId = sessionAskQuestion.request.requestId
	              dispatchPermission({ type: 'submitted', sessionId, requestId })
	              try {
	                getBridge().answerQuestions(sessionId, requestId, answers)
	                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
	              } catch (error) {
	                dispatchPermission({
	                  type: 'submissionFailed',
	                  sessionId,
	                  requestId,
	                })
	                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
	              }
	            }}
	            onCancelQuestions={() => {
	              // Decline reuses the existing permission deny path (there is no
	              // cancel verb — ASK-USER-QUESTION-ANSWER.md §2).
	              if (!sessionAskQuestion) return
	              respondToPermission(
	                sessionId,
	                sessionAskQuestion.request.requestId,
	                buildDenyResponse('User declined to answer questions'),
	              )
	            }}
	            onChatQuestions={message => {
	              if (!sessionAskQuestion || sessionAskQuestion.submitted) return
	              respondToPermission(
	                sessionId,
	                sessionAskQuestion.request.requestId,
	                buildDenyResponse(message),
	              )
	            }}
	            permissionContext={selectPermissionContext(permissions, sessionId)}
	            permissionKeyTargetRequestId={
	              sessionId === activeSessionId
	                ? permissionKeyTargetRequestId
	                : null
	            }
	            permissionQueue={sessionDisplayQueue}
	            snoozePermission={requestId => {
	              dispatchPermission({
	                type: 'dismissed',
	                sessionId,
	                requestId,
	              })
	            }}
	            planReview={sessionPlanReview}
	            prompt={selectPromptDraft(promptDrafts, sessionId)}
	            olderDraftRestored={Boolean(olderRestoredDrafts[sessionId])}
	            restorePermission={requestId => {
	              dispatchPermission({
	                type: 'restored',
	                sessionId,
	                requestId,
	              })
	            }}
	            revealHidden={revealHiddenSessions[sessionId] === true}
	            scrollAnchor={selectTranscriptScrollAnchor(
	              transcriptScrollMemoryRef.current,
	              sessionId,
	            )}
	            onScrollAnchorChange={anchor =>
	              rememberTranscriptScroll(sessionId, anchor)
	            }
	            historyLoadEarlierAttempted={historyLoadEarlier.bySession[sessionId] !== undefined}
	            historyLoadEarlierUnavailable={selectHistoryLoadEarlierUnavailable(historyLoadEarlier, sessionId)}
	            historyLoadEarlierPending={selectHistoryLoadEarlierPending(
	              historyLoadEarlier,
	              sessionId,
	            )}
	            historyLoadEarlierFailure={selectHistoryLoadEarlierFailure(
	              historyLoadEarlier,
	              sessionId,
	            )}
	            // The same gate its sibling `onRequestContextBreakdown` uses, and
	            // for the same reason: only a pane with a process behind it can be
	            // asked anything. A cached preview and a parked or dead session
	            // both keep the truncation row — the row states a fact about the
	            // transcript — and neither gets the control, because there is
	            // nobody to send the ask to. Engaging with the session is what
	            // gains it (decisions/HISTORY-LOAD-EARLIER.md).
	            onLoadEarlierHistory={
	              panelTranscript.preview ||
	              !connectionHasEngine(sessionConnection.status)
	                ? undefined
	                : () => {
	                    const requestId = newRequestId()
	                    setHistoryLoadEarlier(prev =>
	                      reduceHistoryLoadEarlierState(prev, {
	                        type: 'requested',
	                        sessionId,
	                        requestId,
	                      }),
	                    )
	                    try {
	                      getBridge().loadEarlierHistory(sessionId, {
	                        type: 'history.loadEarlier',
	                        requestId,
	                      })
	                    } catch {
	                      // User-initiated, so it says so where it was pressed
	                      // instead of leaving the control spinning forever. No
	                      // retry from here: pressing again is the retry.
	                      setHistoryLoadEarlier(prev =>
	                        reduceHistoryLoadEarlierState(prev, {
	                          type: 'unreachable',
	                          sessionId,
	                          requestId,
	                        }),
	                      )
	                    }
	                  }
	            }
	            setPermissionMode={mode => {
	              try {
	                getBridge().setPermissionMode(sessionId, mode)
	                setTransportErrors(prev => reduceTransportErrorCleared(prev, sessionId))
	              } catch (error) {
	                setTransportErrors(prev =>
                  reduceTransportErrorSet(prev, sessionId, errorMessage(error)),
                )
	              }
	            }}
	            setPrompt={(value, reason, restoredPastes) =>
	              setSessionPrompt(sessionId, value, reason, restoredPastes)
	            }
	            submit={event => submitSession(sessionId, event)}
	            retryTurn={notificationRetryBlockedIds.has(sessionId) ? undefined : async (_text, resultId) => {
              const draft = selectPromptDraft(promptDraftsRef.current, sessionId)
              if (notificationRetryBlockedIds.has(sessionId) || draft.trim() || selectImageAttachments(imageAttachmentState, sessionId).length || selectFileAttachment(fileAttachmentState, sessionId) || retrySendBlocked(selectConnection(connection, sessionId), sessionLog.inputEnabled)) {
                toast('Finish the current message before retrying.', { tone: 'danger' })
                return { status: 'refused' as const, reason: 'blocked' as const }
              }
              try {
                const result = await getBridge().retryTurn(sessionId, resultId)
                if (result.status === 'refused') toast('The retry was not sent. Check the session and try again.', { tone: 'danger' })
                if (result.status === 'unknown') toast('Retry delivery is unknown. Wait for the session to reconnect before trying again.', { tone: 'warn' })
                return result
              } catch {
                toast('Retry delivery is unknown. Wait for the session to reconnect before trying again.', { tone: 'warn' })
                return { status: 'unknown' as const }
              }
            }}
                onRetryBlockChange={changeNotificationRetryBlock}
	            mentionItems={selectAgentMentionItems(
	              selectAgentConfigSnapshot(agentConfig, sessionId),
	            )}
	            pastes={selectSessionPasteList(pasteState, sessionId)}
	            images={selectImageAttachments(imageAttachmentState, sessionId)}
            fileAttachment={selectFileAttachment(fileAttachmentState, sessionId)}
	            pendingSubmit={selectPendingSubmit(pendingSubmits, sessionId)}
	            desktopCommandPending={desktopCommandPending.has(sessionId)}
	            projectRoute={projectRoutes[sessionId] ?? null}
	            onProjectRouteChoice={choice => {
	              const route = projectRoutesRef.current[sessionId]
	              if (!route) return
	              void getBridge().resolveProjectRoute({
	                appSessionId: sessionId,
	                submitId: route.submitId,
	                choice,
	              }).then(result => {
	                if (!result.ok) toast(result.error.message, { tone: 'warn' })
	              }).catch(error => toast(errorMessage(error), { tone: 'warn' }))
	            }}
	            queuedPrompts={selectQueuedPrompts(queuedPrompts, sessionId, transcriptMode === 'focused')}
	            recoveredPrompts={selectRecoveredPrompts(queuedPrompts, sessionId)}
	            recoveredPromptCount={selectRecoveredPromptCount(queuedPrompts, sessionId)}
	            onReviewRecoveredPrompt={id => recallQueuedPrompts(sessionId, id)}
	            onRemoveRecoveredPrompt={id => recallQueuedPrompts(sessionId, id, true)}
	            onRecallQueuedPrompts={() => recallQueuedPrompts(sessionId)}
	            history={selectHistory(historyState, sessionId)}
                historyNav={historyNavigation[sessionId] ?? EMPTY_HISTORY_NAV}
                onHistoryNavChange={nav => setHistoryNavigation(current => ({ ...current, [sessionId]: nav }))}
	            onPaste={(content, selectionStart, selectionEnd) =>
	              addSessionPaste(
	                sessionId,
	                selectPromptDraft(promptDrafts, sessionId),
	                content,
	                selectionStart,
	                selectionEnd,
	              )
	            }
	            onRemovePaste={(entry, at) =>
	              removeSessionPaste(
	                sessionId,
	                selectPromptDraft(promptDrafts, sessionId),
	                entry,
	                at,
	              )
	            }
	            onAttachImage={attachment => {
	              if (removedIdsRef.current.get(sessionId) !== priorRemovals) return
	              setImageAttachmentState(prev =>
	                reduceImageAttachmentAdded(prev, sessionId, attachment),
	              )
	            }}
	            onRemoveImage={id =>
	              setImageAttachmentState(prev =>
	                reduceImageAttachmentRemoved(prev, sessionId, id),
	              )
	            }
            onAttachFile={attachment => {
              if (removedIdsRef.current.get(sessionId) !== priorRemovals) return
              setFileAttachmentState(prev =>
                reduceFileAttachmentSelected(prev, sessionId, attachment),
              )
            }}
            onRemoveFile={() =>
              setFileAttachmentState(prev =>
                reduceFileAttachmentRemoved(prev, sessionId),
              )
            }
		            transcript={panelTranscript.transcript}
	            transportError={selectTransportError(transportErrors, sessionId)}
	            releasePendingSubmit={() => releasePendingSubmit(sessionId)}
	          />
          </FilePaneFilesContext.Provider>
	        ),
	      }
  }

  // The ⌘K palette inventory — every entry is a real action wired to an existing
  // App handler (no mocked rows). Actions needing an active session / open panel
  // are omitted when unavailable, and the session rows ARE the search corpus
  // (the same live ∪ restorable roster the Sidebar renders). Built only while the
  // palette is open: the palette owns its own query state, so App re-renders come
  // only from streaming frames / composer keystrokes — rebuilding the inventory
  // (and its closures) on those while the palette is closed is pure waste.
  const [, updatePaletteFileAvailability] = useState(0)
  useEffect(() => paletteOpen ? subscribeWorkspaceFileAvailability(() => updatePaletteFileAvailability(value => value + 1)) : undefined, [paletteOpen])
  const paletteTranscript = paletteOpen && activeSessionId ? selectPaneTranscript({ previewState: previewTranscript, sessionId: activeSessionId,
    previewOpen: shell.previews[activeSessionId] === true, liveTranscript: transcript }).transcript : null
  const scriptInspectorChat = activeView === 'chat' && activeSessionId === selectedNavigationSessionId ? activeSessionId : null
  const scriptInspectorTranscript = scriptInspectorChat && scriptInspectorSessionId === scriptInspectorChat
    ? selectPaneTranscript({ previewState: previewTranscript, sessionId: scriptInspectorChat,
      previewOpen: shell.previews[scriptInspectorChat] === true, liveTranscript: transcript }).transcript
    : null
  useEffect(() => {
    if (scriptInspectorSessionId && scriptInspectorSessionId !== scriptInspectorChat) setScriptInspectorSessionId(null)
  }, [scriptInspectorSessionId, scriptInspectorChat])
  const paletteFiles = paletteTranscript && activeSessionId ? paneFileIndex({
    rows: selectNestedTranscriptRows(paletteTranscript, activeSessionId, true),
    order: selectTranscriptRows(paletteTranscript, activeSessionId, true).map(row => row.id),
    cwd: shell.byId[activeSessionId]?.cwd ?? null, transitions: shell.byId[activeSessionId]?.contextTransitions,
    opened: getFilePaneSession(activeSessionId).opened, available: path => peekWorkspaceFileAvailability(activeSessionId, path), includeUnconfirmed: true,
  }) : []
  const paletteWeakPaths = JSON.stringify(paletteFiles.filter(file => file.weak && file.availabilityPath && activeSessionId && peekWorkspaceFileAvailability(activeSessionId, file.availabilityPath) === undefined).map(file => file.availabilityPath!))
  useEffect(() => {
    if (!paletteOpen || !activeSessionId) return
    let active = true
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const check = (path: string) => {
      void requestWorkspaceFileAvailability(activeSessionId, path).then(value => {
        if (active && value === null) {
          const timer = setTimeout(() => { timers.delete(timer); check(path) }, 500)
          timers.add(timer)
        }
      })
    }
    for (const path of JSON.parse(paletteWeakPaths) as string[]) check(path)
    return () => { active = false; for (const timer of timers) clearTimeout(timer) }
  }, [paletteOpen, activeSessionId, paletteWeakPaths])
  const paletteItems = paletteOpen
    ? buildPaletteItems({
        rows: visibleShellDescriptors,
        activeSessionId: selectedNavigationSessionId,
        slashCatalog: selectSlashCatalog(slashCatalog, activeSessionId) ?? [],
        recentItemIds: recentPaletteItemIds,
        files: paletteFiles.filter(file => !file.weak || file.availabilityPath && activeSessionId && peekWorkspaceFileAvailability(activeSessionId, file.availabilityPath) === true),
        handlers: {
          openFile: (path, external) => {
            if (!activeSessionId) return
            const opening = external ? window.catcode.openWorkspaceFile(activeSessionId, path).then(ok => ok ? { ok: true as const } : { ok: false as const, message: 'Could not open this file' })
              : requestOpenFile(activeSessionId, path, { focus: 'viewer' })
            void opening.then(result => { if (!result.ok) toast(result.message, { tone: 'warn' }) })
          },
          // Labelled ⌘T in the palette, so it must match the chord exactly.
          newSession: () => void newChat(),
          closeActiveSession: () => {
            if (selectedNavigationSessionId) void closeTab(selectedNavigationSessionId)
          },
          restartActiveSession: () => {
            if (selectedNavigationSessionId) restartTab(selectedNavigationSessionId)
          },
          copyActiveTranscript: () => {
            if (selectedNavigationSessionId) copyForLlm(selectedNavigationSessionId)
          },
          inspectScripts: scriptInspectorChat ? () => setScriptInspectorSessionId(scriptInspectorChat) : undefined,
          selectLiveSession: selectTab,
          restoreSession: sessionId => void performRestore(sessionId),
          openTasks: () => openTasksDialog(),
          navigatePage: page => {
            if (page === 'chat') {
              if (activeSessionId) selectTab(activeSessionId)
            } else openPage(page)
          },
        },
      })
    : EMPTY_PALETTE_ITEMS

  // Chat startup checks its workspace trust before global account availability.
  // App destinations remain accessible while those chat gates are showing.
  const activeTrustSnapshot = selectWorkspaceTrustSnapshot(
    workspaceTrust,
    activeSessionId,
  )
  const showTrustGate =
    activeView === 'chat' && !!activeSessionId && activeTrustSnapshot?.trusted === false
  const firstRunAuthRequired = shouldShowFirstRunOAuth(
    // Login writes the global pool, including before a chat exists.
    selectGlobalAccountsSnapshot(accounts),
    false,
  )
  const showFirstRunOAuth = activeView === 'chat' && !showTrustGate && firstRunAuthRequired

  useEffect(() => {
    if (paneSessionIds.length > 0) {
      emptyChatAttemptedRef.current = false
      return
    }
    if (!hostSnapshotReady || activeView !== 'chat' || firstRunAuthRequired || emptyChatAttemptedRef.current) return
    // Wait for the roster so a restored pane wins. Attempt once per empty
    // shell; creation failures stay actionable without a retry loop.
    emptyChatAttemptedRef.current = true
    void newChat()
  }, [hostSnapshotReady, activeView, firstRunAuthRequired, paneSessionKey, newChat])

  // First-run and the Accounts overlay render the same app-owned attempt.
  const oauthProgress = appOAuthProgress
  const firstRunOAuthView: StartupOAuthView = oauthProgress
    ? oauthProgress.state === 'waiting_for_login'
      ? { phase: 'waiting', url: oauthProgress.url }
      : oauthProgress.state === 'waiting_for_alias'
        ? { phase: 'alias' }
        : oauthProgress.state === 'success'
          ? { phase: 'success' }
          : oauthProgress.state === 'error'
            ? { phase: 'error', message: oauthProgress.message, retrySave: oauthProgress.retrySave }
            : { phase: 'waiting', url: null } // 'starting' — url not minted yet
    : oauthStarting
      ? { phase: 'waiting', url: null }
      : { phase: 'ready' }

  // Keep the first-run surface mounted through its `success` dwell even once the
  // account has landed (pool no longer empty), so the "Signed in" beat is seen.
  const showFirstRunOAuthSurface =
    activeView === 'chat' && (
      (showFirstRunOAuth && oauthContext !== 'add-account') ||
      (oauthContext === 'first-run' && oauthProgress?.state === 'success')
    )

  // An OAuth flow with NO owning context, on a non-empty pool, was started by the
  // Accounts page. Adopt it into the SAME shared OAuth
  // surface (as a top-level overlay) so its sub-states — crucially the alias step
  // a new account needs — are reachable, rather than stranding the flow with no
  // UI. Reuses `account.login`'s back-channel; no second login path.
  const adoptOrphanOAuth =
    !showTrustGate &&
    !showFirstRunOAuthSurface &&
    oauthContext === null &&
    oauthProgress != null &&
    oauthProgress.state !== 'success'

  const showAddAccountOAuthSurface =
    !showTrustGate &&
    !showFirstRunOAuthSurface &&
    oauthContext === 'add-account' &&
    (oauthStarting || oauthProgress != null)

  // Use the committed pane, not the requested tab: shownSession can lag while
  // the selected session loads. Startup gates replace or cover that transcript.
  const visibleSessionId = activeView === 'chat' && activeSessionId && shownPane &&
    !showTrustGate && !showFirstRunOAuthSurface && !adoptOrphanOAuth && !showAddAccountOAuthSurface
    ? shownPane.sessionId : null
  useNotificationVisibility(visibleSessionId)

  const peerPeekCreator = hostSnapshotReady && visibleSessionId === selectedNavigationSessionId
    ? visibleSessionId : null
  useLayoutEffect(() => {
    peerCreatorOnScreen.current = peerPeekCreator
    const pending = pendingPeerTabs.current
    if (pending.size === 0) return
    let newestPeer: SessionId | undefined
    for (const [peerId, creator] of pending) {
      if (creator !== peerPeekCreator || !paneSessionIds.includes(peerId)) {
        pending.delete(peerId)
        continue
      }
      // Wait for navigation to add the whole batch, even if an earlier peer
      // already has a tab from a status event.
      if (!openTabSessionIds.has(peerId)) return
      newestPeer = peerId
    }
    pending.clear()
    if (newestPeer !== undefined) peekWorkspaceTabs(newestPeer)
  }, [peerPeekCreator, paneSessionIds, openTabSessionIds, peekWorkspaceTabs])

  // Reset flow-local framing once the first-run surface should no longer show and
  // its progress has cleared (e.g. an account was added out of band), so a later
  // re-entry starts at the sign-in CTA rather than a stranded spinner.
  useEffect(() => {
    if (
      !showFirstRunOAuthSurface &&
      oauthContext === 'first-run' &&
      oauthProgress == null
    ) {
      setOauthStarting(false)
      setOauthContext(null)
    }
  }, [showFirstRunOAuthSurface, oauthContext, oauthProgress])

  // Wait for the independent pool read before clearing first-run completion;
  // otherwise a slow read would show the sign-in choices again after success.
  useEffect(() => {
    if (oauthContext !== 'first-run' || oauthProgress?.state !== 'success' || firstRunAuthRequired) return
    const timer = window.setTimeout(() => {
      setOauthStarting(false)
      setOauthContext(null)
      setAppOAuthProgress(null)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [oauthContext, oauthProgress, firstRunAuthRequired])

  // Add-account `success`: keep the shared surface mounted long enough to
  // acknowledge completion, then clear its app-owned progress. Unlike the
  // old orphan adoption path, retry retains the add-account owner throughout.
  useEffect(() => {
    if (oauthContext !== 'add-account' || oauthProgress?.state !== 'success') {
      return
    }
    const timer = window.setTimeout(() => {
      setOauthStarting(false)
      setOauthContext(null)
      setAppOAuthProgress(null)
    }, 900)
    return () => window.clearTimeout(timer)
  }, [oauthContext, oauthProgress])

  // Keep shell callbacks stable across transcript-only updates. Dependencies are
  // deliberately complete: navigation changes must install fresh closures.
  const tabBarActions = useMemo(() => ({
    onSelectTarget: (target: Parameters<NonNullable<ComponentProps<typeof TabBar>['onSelectTarget']>>[0]) => {
      if (target.kind === 'session') selectTab(target.sessionId)
      else openPage(target.page)
    },
    onClose: (sessionId: SessionId) => { void closeTab(sessionId) },
    onNewTab: () => { void newChat() },
    onCloseTarget: (target: Parameters<NonNullable<ComponentProps<typeof TabBar>['onCloseTarget']>>[0]) => {
      if (target.kind === 'session') void closeTab(target.sessionId)
      else closePage(target.page)
    },
    onOpenActions: (sessionId: SessionId, anchor: SessionActionsAnchor) =>
      setSessionActionsTarget({ sessionId, anchor, origin: 'tab' }),
  }), [selectTab, openPage, closeTab, closePage, newChat])
  const sidebarActions = useMemo(() => ({
    onUnarchiveSession: (row: MergedSessionRow) =>
      setArchivedSessions(current => reduceSessionUnarchived(current, row)),
    onSelectView: (view: ComponentProps<typeof Sidebar>['activeView']) => {
      if (view === 'chat') {
        if (activeSessionId) selectTab(activeSessionId)
      } else openPage(view)
    },
    onRestore: (sessionId: SessionId) => { void performRestore(sessionId) },
    onOpenHistory: (engineSessionId: string) => { void openHistorySession(engineSessionId) },
    onOpenRowActions: (sessionId: SessionId, anchor: SessionActionsAnchor) =>
      setSessionActionsTarget({ sessionId, anchor, origin: 'sidebar' }),
    onNewSessionInWorkspace: (repId: SessionId) => { void newSessionInWorkspace(repId) },
    onNewProjectSession: (projectId: string) => { void newProjectSession(projectId) },
    onNewChat: () => { void newChat() },
    onNewManagedChat: () => { void newManagedChat() },
    onAddProject: () => setCreateProjectOpen(true),
  }), [activeSessionId, selectTab, openPage, performRestore, openHistorySession,
    newSessionInWorkspace, newProjectSession, newChat, newManagedChat])

  return (
    <LidClosedProvider>
    <AgentFaceRegistryStoreContext.Provider value={faceRegistries}>
    <AgentFaceRegistryContext.Provider value={faceRegistry}>
      {/* `data-window-ground`: this frame repeats the ground that `html` and
       * `body` already paint, in the chrome colour the tab bar and rail share.
       * Harmless while they are opaque, and marked so glass mode can stop the
       * three from compounding (`theme.css`). */}
      <SidePaneShell>
        <ExternalLinkRecovery />
        {activeView === 'sessions' && bulkExportUnknown ? <p role="status" aria-label="Bulk export status" className="border border-warning/40 bg-shell-hover p-3">
          Export delivery is unknown for one or more sessions. Wait for the session results before exporting again. Completed transcripts are being kept.
        </p> : null}
        <RoutingStorageRecovery health={routingStorageHealth}
          draftIdentity={activeSessionId}
          draft={activeSessionId ? restoreDraftWithPending(
            expandPasteRefs(selectRecoveryDraft(promptDrafts, activeSessionId), selectSessionPasteState(pasteState, activeSessionId).entries),
            selectPendingSubmit(pendingSubmits, activeSessionId)?.text ?? '',
          ) : ''}
          onRevalidate={async () => {
            const health = await getBridge().revalidateRoutingStorage()
            setRoutingStorageHealth(health)
            return health
          }}
          onInspect={async () => {
            const result = await getBridge().inspectRoutingStorage()
            if (!result.ok) throw new Error('Could not show the saved message file')
          }}
        />
        {createProjectOpen ? (
          <CreateProjectDialog
            bridge={getBridge()}
            onClose={() => setCreateProjectOpen(false)}
            onCreated={(project, warning) => {
              dispatchProjects({ type: 'created', project })
              setCreateProjectOpen(false)
              if (warning) toast(warning, { tone: 'warn', duration: 10000 })
            }}
          />
        ) : null}
        {/* Keep the tabs in the main column so the side pane keeps its own header. */}
        <SessionWorkMarksContext.Provider value={sessionWorkMarks}>
        <TabBar
          tabs={tabs}
          navigationTabs={tabBarEntries}
          selectedTarget={tabNavigation.selected}
          rosterReady={hostSnapshotReady}
          onSelect={selectTab}
          {...tabBarActions}
          actionsOpen={sessionActionsTarget?.origin === 'tab'}
          peek={tabPeek !== null}
          peerPeekSessionId={typeof tabPeek === 'string' ? tabPeek : undefined}
          overlay={activeView === 'chat' && !!shownPane && !showTrustGate && !showFirstRunOAuthSurface}
          onRestart={restartTab}
        />
        </SessionWorkMarksContext.Provider>

        <div className="relative flex min-h-0 flex-1">
        {/* Sidebar rail (P3-5b): the full roster (live ∪ restorable) + the
         * restore-offer, alongside the TabBar's live ∪ preview view. */}
        <SessionWorkMarksContext.Provider value={sessionWorkMarks}>
        <OpenTabSessionsContext.Provider value={openTabSessionIds}>
        <Sidebar
          rows={sessionCatalogRows}
          projects={projects}
          archivedSessions={archivedSessions}
          {...sidebarActions}
          activeSessionId={activeSessionId}
          activeView={activeView}
          onSelectLive={selectTab}
          /* P4-33 (Sidebar.jsx:80) — the row's ⋮ menu and rename editor are
           * App-level `fixed` overlays, so they float OUTSIDE the rail's hover box:
           * moving the pointer toward one fires onMouseLeave and collapses the
           * sidebar out from under a menu still anchored to a now-hidden row. Hold
           * it open while a SIDEBAR-anchored overlay is up. */
          menuActive={
            sessionActionsTarget?.origin === 'sidebar' ||
            renamingSession?.origin === 'sidebar'
          }
          accountAlias={
            selectActiveAccount(selectGlobalAccountsSnapshot(accounts))?.alias ??
            null
          }
          /* The passive half of the account-health treatment. The pinned bar
           * above the transcript stays reserved for a pool with nothing left to
           * fail over to (STARTUP-GATES #12); one dead account among healthy ones
           * is marked here instead, where acting on it is one click away. */
          accountsNeedingSignIn={selectAccountsNeedingSignIn(
            selectGlobalAccountsSnapshot(accounts),
          )}
        />
        </OpenTabSessionsContext.Provider>
        </SessionWorkMarksContext.Provider>

        {/* `shell-frame` insets the panel from the window's right and bottom
         * edges; `shell-panel` is the surface every page and session renders in
         * (`theme.css`). */}
        <div className="lid-frame shell-frame flex min-h-0 min-w-0 flex-1" data-window-frame>
        <div className="lid-content shell-panel relative flex min-h-0 min-w-0 flex-1 flex-col" data-window-panel>
          <LidClosedNotice />
          {/* Startup overlays must not cover machine-wide recovery actions. */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* P4-6b — the tab ⋯ actions overflow + its MetadataInspector drawer +
           * inline rename editor. The menu resolves and acts against the row it was
           * OPENED for (`sessionActionsTarget.sessionId`), never the active tab.
           * rename/export dispatch the real WRITE verbs to that session's
           * sidecar; metadata + copy + open read state the renderer already holds. */}
          {sessionActionsTarget
            ? ((liveTranscript: TranscriptState, previewState: PreviewTranscriptState) => {
                const targetRow = sessionCatalogRows.find(
                  row => row.appSessionId === sessionActionsTarget.sessionId ||
                    row.sessionId === sessionActionsTarget.sessionId,
                )
                if (!targetRow) return null
                const targetId = targetRow.appSessionId ?? targetRow.sessionId
                const menuTranscript = selectPaneTranscript({ previewState, sessionId: targetId,
                  previewOpen: shell.previews[targetId] === true, liveTranscript }).transcript
                const fileRows = selectNestedTranscriptRows(menuTranscript, targetId, true)
                const fileOrder = selectTranscriptRows(menuTranscript, targetId, true).map(row => row.id)
                const showFilePath = fileMenuPane.lastPath ?? newestPaneFilePath(fileRows, fileOrder, shell.byId[targetId]?.contextTransitions)
                return (
                  <SessionActionsMenu
                    items={(() => {
                      const items = resolveSessionActions(targetRow, {
                        isActiveOpen: targetId === activeSessionId,
                        hasEngine: connectionHasEngine(
                          selectConnection(connection, targetId).status,
                        ),
                        hasActiveTurn:
                          selectConnection(connection, targetId).status === 'ready' &&
                          !selectConnection(connection, targetId).inputEnabled,
                        // P4-36 — read the tier straight off the transcript slice, so
                        // the row appears only for a session that really has hidden
                        // messages (and only while the menu is open, which is the
                        // only time this is computed).
                        hasHiddenRows: selectHasHiddenRows(liveTranscript, targetId),
                        hiddenRevealed: revealHiddenSessions[targetId] === true,
                      })
                      const archived =
                        selectArchivedSidebarRows([targetRow], archivedSessions).archived.length > 0
                      return sessionActionsTarget.fromSessionsPage
                        ? selectSessionsPageActions(items)
                        : selectSessionMenuActions(items, targetRow, archived, sessionActionsTarget.origin === 'tab' && !fileMenuPane.open && showFilePath ? paneTargetLabel(showFilePath) : null)
                    })()}
                    anchor={sessionActionsTarget.anchor}
                    onAction={kind => {
                      if (kind === 'show-file' && showFilePath) {
                        void requestOpenFile(targetId, showFilePath).then(result => {
                          if (!result.ok) toast(result.message, { tone: 'warn' })
                        }).catch(() => toast(normalizeLocalhostPreviewUrl(showFilePath) ? 'Could not open this page' : 'Could not open this file', { tone: 'warn' }))
                      }
                      else if (kind === 'metadata') setMetadataOpen(true)
                      else if (kind === 'copy-text') copyForLlm(targetId)
                      // Reads the catalog row only, so it answers for ANY row —
                      // including a closed or history one the renderer holds no
                      // transcript for.
                      else if (kind === 'copy-ids') copySessionIds(targetRow)
                      else if (kind === 'copy-session-id') copySessionId(targetRow)
                      else if (kind === 'close') void closeTab(targetId)
                      else if (kind === 'fork') forkSession(targetId)
                      else if (kind === 'archive') void archiveSession(targetRow)
                      else if (kind === 'unarchive')
                        setArchivedSessions(current => reduceSessionUnarchived(current, targetRow))
                      // P4-36 — transcript mode for THIS session. Purely a read
                      // preference; nothing is sent to the engine.
                      else if (kind === 'reveal-hidden')
                        setRevealHiddenSessions(current => ({
                          ...current,
                          [targetId]: true,
                        }))
                      else if (kind === 'hide-hidden')
                        setRevealHiddenSessions(current => {
                          const next = { ...current }
                          delete next[targetId]
                          return next
                        })
                      // PEER-SESSIONS §6 — the user's standing decision about
                      // whether a peer may reopen this session. Sends the id and
                      // the OPPOSITE of the state the row is showing, and nothing
                      // else; the new state comes back on the row's own host
                      // update, so there is no optimistic local write to disagree
                      // with what was actually persisted.
                      else if (kind === 'peer-wake-blocked')
                        void setPeerWakeBlocked(
                          targetId,
                          targetRow.peerWakeBlocked !== true,
                        )
                      else if (kind === 'move-to-project' || kind === 'move-back') {
                        void (async () => {
                          try {
                            const result = await requestSessionMove(getBridge(), targetId, kind)
                            if (result === null) return
                            if (!result.ok) toast(result.error.message, { tone: 'warn' })
                          } catch { toast('Could not move this Chat.', { tone: 'warn' }) }
                        })()
                      }
                      else if (kind === 'open-chat-folder') {
                        void getBridge().openSessionFolder(targetId).then(result => {
                          if (!result.ok) toast(hostErrorMessage(result.error), { tone: 'warn' })
                        }).catch(() => toast('Could not open this chat folder.', { tone: 'warn' }))
                      } else if (kind === 'copy-chat-folder-path') {
                        void getBridge().copySessionFolderPath(targetId).then(result => {
                          if (!result.ok) {
                            toast(hostErrorMessage(result.error), { tone: 'warn' })
                            return
                          }
                          toast('Chat folder path copied to clipboard', { tone: 'success' })
                        }).catch(() => toast('Could not copy this chat folder path.', { tone: 'warn' }))
                      }
                      // P4-29 — was a bare `selectTab`, which merely re-focused a
                      // stale pane for the very rows whose menu says "Restore".
                      else if (kind === 'open') openCatalogRow(targetRow)
                      else if (kind === 'rename')
                        sessionActionsTarget.fromSessionsPage
                          ? setSessionsRenameRequest({
                              sessionId: targetRow.sessionId,
                            })
                          : setRenamingSession({
                              sessionId: targetId,
                              anchor: sessionActionsTarget.anchor,
                              initial: targetRow.title ?? '',
                              // P4-33 — the rename editor replaces the menu in
                              // place, so it inherits whichever surface anchored it.
                              origin: sessionActionsTarget.origin,
                            })
                      else if (kind === 'export') {
                        // P4-30 — dispatch AND open: the dialog exists to show the
                        // transcript the sidecar renders, so it opens pending and
                        // fills in when its own result arrives.
                        const requestId = newRequestId()
                        setExportDialog({
                          sessionId: targetId,
                          requestId,
                          title: targetRow.title ?? null,
                        })
                        sendSessionActionVerb(targetId, {
                          type: 'session.export',
                          requestId,
                        })
                      }
                    }}
                    onClose={() => setSessionActionsTarget(null)}
                  />
                )
              })(transcript, previewTranscript)
            : null}

          {renamingSession ? (
            <SessionRenamePopover
              anchor={renamingSession.anchor}
              initial={renamingSession.initial}
              onCancel={() => setRenamingSession(null)}
              onCommit={title => {
                const trimmed = title.trim()
                if (trimmed && trimmed !== renamingSession.initial) {
                  sendSessionActionVerb(renamingSession.sessionId, {
                    type: 'session.rename',
                    requestId: newRequestId(),
                    title: trimmed,
                  })
                }
                setRenamingSession(null)
              }}
            />
          ) : null}

          {exportDialog
            ? (() => {
                const preview = selectLatchedExportPreview(
                  latchedExport,
                  exportDialog.requestId,
                )
                return (
                  <ExportDialog
                    title={exportDialog.title}
                    fileName={exportFileName(exportDialog.title)}
                    preview={preview}
                    {...(preview.status === 'ready'
                      ? {
                          onCopy: () => {
                            void navigator.clipboard
                              .writeText(preview.text)
                              .then(() =>
                                toast('Transcript copied to clipboard', {
                                  tone: 'success',
                                }),
                              )
                              .catch(() =>
                                toast('Could not write to the clipboard', {
                                  tone: 'warn',
                                }),
                              )
                          },
                          // P4-35 — the file sink. The renderer hands over the
                          // engine-rendered text plus the derived name as a
                          // SUGGESTION; main asks the user where it goes (HC1).
                          onDownload: () => {
                            void saveTranscript(
                              preview.text,
                              exportFileName(exportDialog.title),
                              'Transcript saved',
                            ).finally(() =>
                              dispatchSessionActionRuntime({
                                type: 'discard-result',
                                sessionId: exportDialog.sessionId,
                                requestId: exportDialog.requestId,
                              }),
                            )
                          },
                        }
                      : {})}
                    onClose={() => {
                      dispatchSessionActionRuntime({
                        type: 'discard-result',
                        sessionId: exportDialog.sessionId,
                        requestId: exportDialog.requestId,
                      })
                      setLatchedExport(null)
                      setExportDialog(null)
                    }}
                  />
                )
              })()
            : null}

          {metadataOpen && activeSessionId ? (
            <MetadataInspector
              session={buildSessionMetadataView({
                sessionId: activeSessionId,
                row: activeSessionRow,
                permissionMode:
                  selectPermissionContext(permissions, activeSessionId)?.mode ??
                  null,
                threadGoal: selectThreadGoalSnapshot(goalMemory, activeSessionId),
              })}
              sessionState={buildSessionInspectorState({
                cwd: tabDescriptorsById.get(activeSessionId)?.cwd ?? null,
                settings: selectSettingsSnapshot(settings, activeSessionId),
                permissionContext: selectPermissionContext(
                  permissions,
                  activeSessionId,
                ),
                workspaceTrust: selectWorkspaceTrustSnapshot(
                  workspaceTrust,
                  activeSessionId,
                ),
                diagnostics: selectDiagnosticsSnapshot(diagnostics, activeSessionId),
                runControls: selectRunControlsSnapshot(
                  runControls,
                  activeSessionId,
                ),
              })}
              log={selectRawMessageLog(state, activeSessionId)}
              tasks={selectTasksSnapshot(tasks, activeSessionId)}
              onClose={() => setMetadataOpen(false)}
            />
          ) : null}

          {/* App bars (WARNINGS.md): a closed chat whose stop was refused or
           * could not be confirmed. Each bar belongs to one stop attempt. */}
          <BannerStack
            banners={stopBanners}
            onAction={(banner, action) => {
              const notice = stopNotices.find(entry => entry.banner.id === banner.id)
              if (!notice) return
              if (action.key === 'retry') void closeTab(notice.sessionId)
              else selectTab(notice.sessionId)
            }}
            onDismiss={banner => {
              const notice = stopNotices.find(entry => entry.banner.id === banner.id)
              if (notice) dispatchShell({ type: 'stop-notice-dismissed', sessionId: notice.sessionId, attempt: notice.attempt })
            }}
          />
          {dismissalPreferenceError ? (
            <div data-window-chrome role="alert" className="border-b border-shell-seam bg-shell-chrome px-6 py-1.5 text-xs text-tone-danger">
              {dismissalPreferenceError}
            </div>
          ) : null}
          {shellError ? (
            <div data-window-chrome className="flex items-center gap-3 border-b border-shell-seam bg-shell-chrome px-6 py-1.5 text-xs text-tone-danger">
              <span className="min-w-0 flex-1">{shellError}</span>
              <button
                type="button"
                onClick={() => setShellError(null)}
                title="Dismiss"
                aria-label="Dismiss shell error"
                className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-sm leading-none text-text-subtle transition-colors hover:text-text-primary"
              >
                ×
              </button>
            </div>
          ) : null}

          {/* The all-dead wall, per-account reauth banners, and the collapsed chip
           * were REMOVED entirely (#12, 2026-07-20 —
           * `docs/migration/decisions/STARTUP-GATES.md`): zero-healthy no longer
           * renders a surface or blocks submit; the pool error surfaces inline at
           * request time. P4-34 removed the last remnant, a floating
           * `ReauthOAuthProgress` card: with the banner gone, the only thing that
           * could put the OAuth flow into a `'reauth'` context was that card's own
           * Retry button, so nothing could ever open it. Re-authentication now runs
           * through the same `StartupOAuth`/add-account surfaces as any other
           * sign-in. */}

          {/* P4-15 — an Accounts-page OAuth flow started with no owning
           * surface: adopt it into the shared OAuth surface as a modal
           * overlay so it can complete (incl. the alias step), regardless of the
           * active view. First-run owns its own surface above. */}
          {adoptOrphanOAuth || showAddAccountOAuthSurface ? (
            <div className="absolute inset-0 z-50">
              <StartupOAuth
                view={firstRunOAuthView}
                provider={oauthProvider}
                presentation="modal"
                codeStatus={oauthCodeStatus}
                aliasStatus={oauthAliasStatus}
                onBegin={provider => beginOAuth('add-account', provider)}
                onCancel={clearOAuth}
                onPasteCode={submitOAuthPasteCode}
                onSubmitAlias={submitOAuthAlias}
                onRetry={() => beginOAuth('add-account', oauthProvider)}
              />
            </div>
          ) : null}

          {/* Settings reads durable configuration through the host inventory;
           * session views below continue reading their own session slices. */}
          {activeView === 'scheduled' ? (
            <ScheduledTasksPage
              // A run's chat is an ordinary registry session: focus, restore, or report it gone.
              onOpenChat={createdPeerNavigation.open}
            />
          ) : activeView === 'settings' ? (
            <SettingsShell
              cwd={activeSessionId ? tabDescriptorsById.get(activeSessionId)?.cwd ?? null : null}
              onRemoteVerb={sendRemoteSettingsVerb}
              onOpenLogs={() => getBridge().openLogsFolder()}
              onSaveDiagnostics={() => void requestDiagnosticsSave(toast)}
              remoteLastResult={remoteSettings.lastResult?.sessionId === activeSessionId ? remoteSettings.lastResult : null}
              remoteOutcomesByRequestId={remoteSettings.outcomesByRequestId}
              remoteSnapshot={selectRemoteSettingsSnapshot(remoteSettings, activeSessionId)}
              projectBinding={settingsProjectBinding}
              projects={settingsProjects}
              unusableProviders={selectUnusableProviders(selectGlobalAccountsSnapshot(accounts))}
            />
          ) : activeView === 'usage' ? (
            <UsagePage state={usageDashboard} selection={usageSelection} onSelectionChange={setUsageSelection} sessionRows={sessionCatalogRows} onOpenSession={openCatalogRow} onRefresh={() => getBridge().refreshUsageDashboard()} />
          ) : activeView === 'accounts' ? (
            <AccountsPage
              snapshot={selectGlobalAccountsSnapshot(accounts)}
              lastResult={accounts.lastResult}
              signOutOverlays={accounts.signOutOverlays}
              onVerb={sendAccountVerb}
            />
          ) : activeView === 'sessions' ? (
            <SessionsPage
              rows={sessionCatalogRows}
              projects={projects}
              activeCwd={
                activeSessionId
                  ? tabDescriptorsById.get(activeSessionId)?.cwd ?? null
                  : null
              }
              truncated={sessionCatalogSnapshot?.truncated ?? false}
              catalogLoaded={sessionCatalogSnapshot !== null}
              onOpenRow={openCatalogRow}
              onNewSession={() => void newChat()}
              // The row `⋯` menu gates Rename/Export on this same frame-plane
              // check (`App.tsx` `hasEngine:` above, `sessionActions.ts`
              // `resolveSessionActions`); the page's own write boundary
              // (`isWritableSessionRow`) needs it too, so a row the host still
              // calls live but whose socket has gone `disconnected` is not
              // offered a write the supervisor will refuse.
              hasEngine={appSessionId =>
                connectionHasEngine(selectConnection(connection, appSessionId).status)
              }
              onOpenRowActions={(row, anchor) => {
                if (row.appSessionId == null) return
                setSessionActionsTarget({
                  sessionId: row.appSessionId,
                  anchor,
                  fromSessionsPage: true,
                  origin: 'sessions-page',
                })
              }}
              onRenameRow={(row, title) => {
                if (row.appSessionId == null) return
                sendSessionActionVerb(row.appSessionId, {
                  type: 'session.rename',
                  requestId: newRequestId(),
                  title,
                })
              }}
              onTagRows={(targets, tag) => {
                // One verb per row: each write runs inside that session's OWN
                // engine (N-process, LOCKED). The ids are remembered so the
                // confirmed result can be echoed back to the page.
                for (const row of targets) {
                  if (!isWritableSessionRow(row)) continue
                  const requestId = newRequestId()
                  pendingTagWritesRef.current.set(requestId, {
                    sessionIds: [row.sessionId],
                    tag,
                  })
                  sendSessionActionVerb(row.appSessionId, {
                    type: 'session.tag',
                    requestId,
                    tag: tag ?? '',
                  })
                }
              }}
              onExportRows={targets => {
                if (pendingBulkExportRef.current) return
                setBulkExportUnknown(false)
                // P4-35 — one verb per LIVE row, which is what the bar's own
                // disabled reason already tells the user. Each export is rendered by
                // that session's OWN engine (N-process, LOCKED); the results are
                // folded into one file by the effect above.
                const requests: BulkExportRequest[] = []
                for (const row of targets) {
                  if (!isWritableSessionRow(row)) continue
                  const requestId = newRequestId()
                  requests.push({
                    sessionId: row.appSessionId,
                    requestId,
                    title: row.title ?? null,
                  })
                  // Claimed here so the general result effect stays silent: this
                  // batch reports itself ONCE, when the file is written.
                  rememberToastedActionRequest(
                    toastedActionRequestsRef.current,
                    requestId,
                  )
                  sendSessionActionVerb(row.appSessionId, {
                    type: 'session.export',
                    requestId,
                  })
                }
                // Bounded by MAX_LIVE_SESSIONS (32) live engines, comfortably under
                // the inbound rate cap, so a select-all cannot trip T7.
                pendingBulkExportRef.current = requests.length > 0 ? requests : null
                if (requests.length === 0) {
                  toast('Open or restore a session to export it.', { tone: 'warn' })
                }
              }}
              renameRequest={sessionsRenameRequest}
              tagEcho={sessionsTagEcho}
            />
          ) : showTrustGate && activeSessionId ? (
            // Per-session-create trust gate (D4 §1.1): this session's cwd is
            // untrusted. Trust persists via the engine's own store + re-broadcast;
            // decline closes the tab (Q1 TUI parity — no read-only mode).
            <div className="relative flex min-h-0 flex-1">
              <WorkspaceTrustGate
                cwd={tabDescriptorsById.get(activeSessionId)?.cwd ?? activeSessionId}
                // The scope the accept actually writes at (git root, not the cwd) —
                // straight off the engine snapshot so the prompt names what it does.
                trustRoot={activeTrustSnapshot?.trustRoot ?? null}
                onTrust={sendWorkspaceTrust}
                onDecline={() => closeTab(activeSessionId)}
                errorMessage={selectWorkspaceTrustError(workspaceTrust, activeSessionId)}
              />
            </div>
          ) : showFirstRunOAuthSurface ? (
            // First-run: no credentialed Codex account exists. Surface the OAuth
            // flow — its sub-states (waiting/paste-code/alias/success/error) are
            // driven by the host-owned account-control worker; the engine owns
            // the token. Unmounts after success once the global pool gains it.
            <div className="relative flex min-h-0 flex-1">
              <StartupOAuth
                view={firstRunOAuthView}
                provider={oauthProvider}
                codeStatus={oauthCodeStatus}
                aliasStatus={oauthAliasStatus}
                onBegin={provider => beginOAuth('first-run', provider)}
                onCancel={clearOAuth}
                onPasteCode={submitOAuthPasteCode}
                onSubmitAlias={submitOAuthAlias}
                onRetry={() => beginOAuth('first-run', oauthProvider)}
              />
            </div>
          ) : !shownPane || !activeSessionId ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3">
              {rosterBootstrap.status === 'failure' ? (
                <>
                  <p className="text-sm text-text-muted">Chats could not load.</p>
                  <button
                    type="button"
                    className="text-sm text-accent disabled:opacity-50"
                    disabled={rosterBootstrap.retrying}
                    onClick={() => void hydrateHostRoster()}
                  >
                    Retry
                  </button>
                </>
              ) : hostSnapshotReady && shellError ? (
                <button type="button" className="text-sm text-accent" onClick={() => void newChat()}>
                  New chat
                </button>
              ) : null}
            </div>
          ) : (
            /* P4-50 (O2a) — the account-health bar is pinned HERE, above the
             * transcript, rather than left to scroll away inside it. It sits in
             * the chat branch alone, so it never doubles the Accounts page's own
             * cap row, and OUTSIDE the session pane. It is a sibling of the transcript and
             * never of the composer: nothing here can gate a send. Shell lifecycle
             * errors keep their own surface (`shellError` above) and are not
             * routed into this plane. */
            <div className="flex min-h-0 flex-1 flex-col">
              <BannerStack
                banners={accountHealthBanners}
                onAction={() => openPage('accounts')}
                onDismiss={banner => setDismissedAccountHealthId(banner.id)}
              />
              {/* Repeats the page ground `html` already paints, so glass mode
               * has to clear it (`theme.css`). Without this the shell was
               * frosted until the first session opened and then went solid,
               * because this section covers the whole content area. */}
              {/* Keyed by session: a switch remounts the pane, which its
               * bind-time reads (transcript scroll restore) rely on. */}
              <section
                key={shownPane.sessionId}
                className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-app-bg"
                data-window-ground
              >
                {/* Must be a flex column: SessionPane's <main> relies on
                 * `flex-1 min-h-0` to get a bounded height. In a block parent
                 * those are inert, <main> grows to content height and the
                 * transcript scroller can never overflow. */}
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {shownPane.content}
                </div>
              </section>
            </div>
          )}
          </div>
        </div>
        </div>
        </div>

        {/* ⌘K command palette (P3-7): a fixed overlay above the whole shell. */}
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onRunItem={itemId =>
            setRecentPaletteItemIds(previous => [
              itemId,
              ...previous.filter(id => id !== itemId),
            ].slice(0, 5))
          }
          items={paletteItems}
        />
        {scriptInspectorTranscript && scriptInspectorChat ? (
          <ScriptInspector
            key={scriptInspectorChat}
            rows={selectNestedTranscriptRows(scriptInspectorTranscript, scriptInspectorChat)}
            onClose={closeScriptInspector}
          />
        ) : null}

        {/* Background tasks dialog (P4-9): ⌘K → "Background tasks" or a pane dock. */}
        <TasksDialog
          open={tasksOpen}
          onClose={closeTasksDialog}
          snapshot={selectTasksSnapshot(tasks, activeSessionId)}
          hasActiveSession={activeSessionId !== null}
          onStopTask={activeSessionId ? sendStopTask : undefined}
          onDismissTask={activeSessionId ? sendDismissTask : undefined}
          /* P4-32b — the Workers + Leases tabs of the same dialog: the read-only
           * worker drilldown (inspection ruling D1) and the session-scoped Codex
           * lease roster (L1). Both are read seams; no verb rides them. */
          workers={selectLiveWorkersSnapshot(workersState, activeSessionId)}
          leases={selectLeaseSnapshot(leases, activeSessionId)}
          /* A dock fallback may name a worker for the dialog detail view. */
          focusAgentId={tasksFocusAgentId}
          initialTab={tasksInitialTab}
        />
      </SidePaneShell>
    </AgentFaceRegistryContext.Provider>
    </AgentFaceRegistryStoreContext.Provider>
    </LidClosedProvider>
  )
}

/** Stable empty inventory for the closed palette — a fresh `[]` each render would
 * bust the palette's `useMemo(filter)` identity check for no reason. */
const EMPTY_PALETTE_ITEMS: PaletteItem[] = []

/**
 * Local reducer that folds the two shell inputs — the one-shot `listSessions()`
 * hydrate and the live `HostEvent` stream — into the roster projection. Keeping
 * the pure roster fold (`reduceShellState`) separate lets the state module stay
 * event-only and unit-testable without React.
 */
type ShellAction =
  | {
      type: 'hydrate'
      sessions: readonly SessionDescriptor[]
      /** Ids a live `session-removed` already dropped — never resurrect them. */
      removed: ReadonlyMap<SessionId, number>
    }
  | { type: 'event'; event: HostEvent }
  | { type: 'preview-open'; sessionId: SessionId }
  | { type: 'preview-close'; sessionId: SessionId }
  | { type: 'session-dismissals'; dismissals: SessionDismissals }
  | { type: 'peer-opens-seen'; sessionIds: readonly SessionId[] }
  | StopAttemptAction

function reduceShell(state: ShellState, action: ShellAction): ShellState {
  if (action.type === 'hydrate') {
    // The snapshot is a BASELINE, folded AFTER the live subscription is already
    // installed (F3 subscribe-before-snapshot). It fills gaps only and never
    // clobbers a fresher live event that already landed:
    //  - an id a live `session-removed` already dropped is skipped (no
    //    resurrection from the stale snapshot);
    //  - an id already present keeps whichever descriptor is NEWER by
    //    `lastAttachedAt` (a live status that superseded the snapshot wins; a
    //    snapshot row never rolls a live update backwards);
    //  - a genuinely new id (only in the snapshot) is added.
    return withReloadedStopAttempts(mergeRosterSnapshot(state, action.sessions, action.removed))
  }
  if (action.type === 'event') return reduceShellState(state, action.event)
  return reduceShellState(state, action)
}
