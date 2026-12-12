import type { PersistentTurnStatus } from '../utils/persistentMode.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type { InlineCommandRun } from '../../app/shared/inlineCommand.js'
import type { InlineCommandOperation } from './inlineCommand.js'
import type { ConversationRewindResult } from '../QueryEngine.js'
import type { ConversationForkResult } from '../commands/branch/branch.js'
import type { MessageOrigin } from '../types/message.js'
import type { UserMessage } from '../types/message.js'
import type { Message, PriorAssistantContext } from '../types/message.js'
import type { ResumeCheckpoint } from '../../app/shared/workspaceHandoff.js'
import type { HandoffTerminalOutcome, HandoffTurnLifecycleOptions } from './handoff.js'
import {
  AppSessionController,
  type AppSessionAbortIntent,
  type AppSessionPrompt,
  type AppSessionControllerAdapter,
  type AppSessionSubmitOptions,
} from './AppSessionController.js'
import type { AppPermissionRequestHandler } from './appRuntimeCanUseTool.js'

export type QueryEngineSessionOptions = HandoffTurnLifecycleOptions & {
  /** Minted only inside the fresh execution claim, never by app input. */
  freshHandoffAdmission?: import('../../app/shared/workspaceHandoff.js').WorkspaceHandoffIdentity
  priorAssistantContext?: PriorAssistantContext | null
  composer?: boolean
  onPersistentStatus?: (status: PersistentTurnStatus) => void
  uuid?: string
  isMeta?: boolean
  origin?: MessageOrigin
  onInputPersisted?: () => void | Promise<void>
  additionalQueuedInputs?: AppSessionSubmitOptions['additionalQueuedInputs']
  inlineCommand?: InlineCommandOperation
  handoffContinuation?: { operationId: string }
  /** Internal controller admission requirement, never renderer input. */
  handoffReconciliationAdmission?: true
  onPermissionRequest?: AppPermissionRequestHandler
}

export type QueryEngineSessionLike = {
  setBackgroundPermissionHandler?: (handler: QueryEngineSessionOptions['onPermissionRequest']) => void
  getQuestionRegistry?: () => import('../utils/pendingQuestions.js').PendingQuestionRegistry | undefined
  initializeQuestions?: () => Promise<void>
  deliverQuestionReplies?: () => void
  getMessages?: () => readonly Message[]
  executeInlineCommand?: (operation: InlineCommandOperation, options?: Pick<QueryEngineSessionOptions, 'onPermissionRequest'>) => AsyncIterable<SDKMessage>
  getInlineCommandRuns?: () => InlineCommandRun[]
  submitMessage(
    prompt: AppSessionPrompt,
    options?: QueryEngineSessionOptions,
  ): AsyncIterable<SDKMessage>
  interrupt?: (intent?: AppSessionAbortIntent) => void
  refreshAbortController?: (newTurn?: boolean) => AbortController
  continueHandoff?: (operationId: string, options?: { uuid?: string; onInputPersisted?: () => void | Promise<void>; freshHandoffAdmission?: QueryEngineSessionOptions['freshHandoffAdmission'] } & HandoffTurnLifecycleOptions) => AsyncIterable<SDKMessage>
  readHandoffOutcome?: (operationId: string) => Promise<HandoffTerminalOutcome | null>
  recoverHandoffReconciliation?: (notice: { displayUuid: string; contextUuid: string }) => Promise<{
    inputUuid: string; contextUuid: string; checkpoint: ResumeCheckpoint
  } | null>
  verifyWorkspaceRecoveryArchive?: () => Promise<void>
  sealResumeCheckpoint?: () => Promise<ResumeCheckpoint>
  requiresRecoveryReview?: () => boolean
  hasUnresolvedToolEffects?: () => boolean
  retryInterruptedToolReceipts?: () => void
  dispose?: () => void
  verifyResumeCheckpoint?: (checkpoint: ResumeCheckpoint) => Promise<void>
  persistHandoffOutcome?: (operationId: string, outcome: HandoffTerminalOutcome) => Promise<SDKMessage[]>
  selectUserMessage?: (targetUuid: string) => UserMessage
  rewindBeforeUserMessage?: (
    targetUuid: string,
  ) => Promise<ConversationRewindResult>
  forkBeforeUserMessage?: (
    targetUuid: string,
    customTitle?: string,
  ) => Promise<ConversationForkResult>
}

export function createQueryEngineSessionAdapter(
  session: QueryEngineSessionLike,
): AppSessionControllerAdapter {
  return {
    getQuestionRegistry: session.getQuestionRegistry ? () => session.getQuestionRegistry!() : undefined,
    initializeQuestions: session.initializeQuestions ? () => session.initializeQuestions!() : undefined,
    deliverQuestionReplies: session.deliverQuestionReplies ? () => session.deliverQuestionReplies!() : undefined,
    getMessages: session.getMessages ? () => session.getMessages!() : undefined,
    runInlineCommand: session.executeInlineCommand
      ? ({ operation, onPermissionRequest }) => session.executeInlineCommand!(operation, { onPermissionRequest })
      : undefined,
    runTurn({ prompt, options, onPermissionRequest }) {
      return session.submitMessage(prompt, {
        ...options,
        onPermissionRequest,
      })
    },
    getInlineCommandRuns: session.getInlineCommandRuns ? () => session.getInlineCommandRuns!() : undefined,
    readHandoffOutcome: session.readHandoffOutcome ? operationId => session.readHandoffOutcome!(operationId) : undefined,
    recoverHandoffReconciliation: session.recoverHandoffReconciliation ? notice => session.recoverHandoffReconciliation!(notice) : undefined,
    verifyWorkspaceRecoveryArchive: session.verifyWorkspaceRecoveryArchive ? () => session.verifyWorkspaceRecoveryArchive!() : undefined,
    sealResumeCheckpoint: session.sealResumeCheckpoint ? () => session.sealResumeCheckpoint!() : undefined,
    requiresRecoveryReview: session.requiresRecoveryReview ? () => session.requiresRecoveryReview!() : undefined,
    hasUnresolvedToolEffects: session.hasUnresolvedToolEffects ? () => session.hasUnresolvedToolEffects!() : undefined,
    retryInterruptedToolReceipts: session.retryInterruptedToolReceipts ? () => session.retryInterruptedToolReceipts!() : undefined,
    dispose: session.dispose ? () => session.dispose!() : undefined,
    verifyResumeCheckpoint: session.verifyResumeCheckpoint ? checkpoint => session.verifyResumeCheckpoint!(checkpoint) : undefined,
    persistHandoffOutcome: session.persistHandoffOutcome
      ? (operationId, outcome) => session.persistHandoffOutcome!(operationId, outcome)
      : undefined,
    abort(intent) {
      if (intent === undefined) {
        session.interrupt?.()
      } else {
        session.interrupt?.(intent)
      }
    },
    selectUserMessage: session.selectUserMessage
      ? targetUuid => session.selectUserMessage!(targetUuid)
      : undefined,
    rewindBeforeUserMessage: session.rewindBeforeUserMessage
      ? targetUuid => session.rewindBeforeUserMessage!(targetUuid)
      : undefined,
    forkBeforeUserMessage: session.forkBeforeUserMessage
      ? (targetUuid, customTitle) =>
          session.forkBeforeUserMessage!(targetUuid, customTitle)
      : undefined,
  }
}

export function createQueryEngineSessionController(
  session: QueryEngineSessionLike,
): AppSessionController {
  const controller = new AppSessionController(createQueryEngineSessionAdapter(session))
  session.setBackgroundPermissionHandler?.((request, signal, backgroundScript) => signal
    ? controller.requestOwnedPermission(request, signal, backgroundScript)
    : Promise.resolve({ behavior: 'deny', message: 'Background approval requires a live execution owner.' }))
  return controller
}
