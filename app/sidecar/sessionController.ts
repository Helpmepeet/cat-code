import { createWorkspaceJumpTools } from './workspaceJumpTools.js'
import { applyNewChatFallback, modelMemory, type ModelMemory } from './modelMemory.js'
import { parseUnusableProviders } from '../shared/newChatFallback.js'
import { getInitialSettings, getSettingsForSource } from '../../src/utils/settings/settings.js'
import { createBrowserTools } from './browserTools.js'
import { createWorkspaceJumpTiming, type WorkspaceJumpTimingIdentity, type WorkspaceJumpTimingSink } from '../shared/workspaceJumpTiming.js'
import { feature } from 'bun:bundle'
import { installLidWorkRuntime, type LidWorkRuntime } from '../../src/services/lidClosedWork.js'
import { hasVerifiedSourceCompensation, readWorkspaceJump, workspaceJumpRequiresRetention, upgradeWorkspaceJumpState, workspaceJumpOperationSha256, workspaceJumpHasConfirmedGate } from '../../src/utils/workspaceJumpState.js'
import { AppSessionController } from '../../src/app-runtime/AppSessionController.js'
import { createQueryEngineAppSessionConfigFromSetup } from '../../src/app-runtime/createQueryEngineAppSessionConfigFromSetup.js'
import { createQueryEngineSessionController } from '../../src/app-runtime/createQueryEngineSessionController.js'
import { createRuntimeBackedAppSession } from '../../src/app-runtime/createRuntimeBackedAppSession.js'
import { getDefaultAppState, type AppState } from '../../src/state/AppStateStore.js'
import {
  getInitialEffortSetting,
  type EffortLevel,
} from '../../src/utils/effort.js'
import {
  getModelEnvOverride,
  getUserSpecifiedModelSetting,
  parseUserSpecifiedModel,
  type ModelSetting,
} from '../../src/utils/model/model.js'
import {
  getEnvAPIProvider,
  hasProviderBoundHistory,
  isProviderForcedByEnv,
  resolveStartupProvider,
} from '../../src/utils/model/providers.js'
import {
  getOriginalCwd,
  getSessionId,
  setInitialMainLoopModel,
  setMainLoopModelOverride,
  setProviderSwitchLocked,
  setQuestionPreviewFormat,
  setSessionProvider,
} from '../../src/bootstrap/state.js'
import { getTools } from '../../src/tools.js'
import { hasScriptTool } from '../../src/tools/REPLTool/codeModeModelTools.js'
import { isReplModeEnabled } from '../../src/tools/REPLTool/constants.js'
import { getMainLoopModel } from '../../src/utils/model/model.js'
import {
  createRealContextBreakdownExecutor,
  createSidecarContextBreakdownDomain,
  type SidecarContextBreakdownDomain,
} from './contextBreakdownDomain.js'
import { getCommands, isHeadlessSafeCommand, type Command } from '../../src/commands.js'
import type { SlashCatalogEntry } from '../shared/protocol.js'
import type { SessionBinding } from '../shared/sessionBinding.js'
import { getManagedSessionPolicy } from '../../src/utils/managedSessionPolicy.js'
import { isRelocationPermissionMode, isRelocationPlanReturnMode, readSessionRelocation, type RelocationControls } from '../../src/utils/sessionRelocationState.js'
import {
  getAgentDefinitionsWithOverrides,
  type AgentDefinitionsResult,
} from '../../src/tools/AgentTool/loadAgentsDir.js'
import { createStore } from '../../src/state/store.js'
import { applySettingsChange } from '../../src/utils/settings/applySettingsChange.js'
import { settingsChangeDetector } from '../../src/utils/settings/changeDetector.js'
import type { ToolPermissionContext } from '../../src/Tool.js'
import {
  createAppRuntimeMcpLifecycle,
  type AppRuntimeMcpLifecycle,
} from '../../src/app-runtime/createAppRuntimeMcpLifecycle.js'
import {
  initializeToolPermissionContext,
  initialPermissionModeFromCLI,
  removeDangerousPermissions,
  stripDangerousPermissionsForAutoMode,
} from '../../src/utils/permissions/permissionSetup.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../../src/utils/fileStateCache.js'
import type { Message } from '../../src/types/message.js'
import { SYNTHETIC_MODEL } from '../../src/utils/messages.js'
import { getTranscriptPath, verifyHandoffTranscriptDurably } from '../../src/utils/sessionStorage.js'
import { readWorkspaceHandoffExecution } from '../../src/utils/workspaceHandoffExecutionState.js'
import { readTranscriptRunFacts } from '../shared/transcriptRunFacts.js'
import { buildDesktopSystemPrompt, createDesktopPeerContext } from './desktopSystemPrompt.js'
import { createListPeersTool } from './listPeersTool.js'
import { createAnnounceTool } from './announceTool.js'
import { readPeerIdentity, requestPeerHost } from './peerHostRequester.js'
import {
  createCreatePeerTool,
  inheritedEffort,
} from './createPeerTool.js'
import { createSendToPeerTool } from './sendToPeerTool.js'
import { createReadPeerTool } from './readPeerTool.js'
import { createPeerCompactContext } from './peerCompactContext.js'
import { createPeerStartContext, getPeerStartSnapshotMode } from './peerStartContext.js'
import { createProbeAdapter } from './probeAdapter.js'
import {
  createSidecarPermissionDomain,
  type SidecarPermissionDomain,
} from './permissionDomain.js'
import {
  createSidecarSettingsDomain,
  loadAvailableSettingOptions,
  type SidecarSettingsDomain,
} from './settingsDomain.js'
import {
  createSidecarAgentConfigDomain,
  type SidecarAgentConfigDomain,
} from './agentConfigDomain.js'
import {
  createSidecarGoalDomain,
  type SidecarGoalDomain,
} from './goalDomain.js'
import {
  createSidecarTasksDomain,
  type SidecarTasksDomain,
} from './tasksDomain.js'
import {
  createSidecarWorkersDomain,
  type SidecarWorkersDomain,
} from './workersDomain.js'
import {
  createSidecarLeaseDomain,
  type SidecarLeaseDomain,
} from './leaseDomain.js'
import {
  createSidecarPanelTaskReaper,
  type SidecarPanelTaskReaper,
} from './panelTaskReaper.js'
import {
  createSidecarTaskControlDomain,
  type SidecarTaskControlDomain,
} from './taskControlDomain.js'
import {
  createSidecarRunControlsDomain,
  type SidecarRunControlsDomain,
} from './runControlsDomain.js'
import {
  createSidecarSessionActionsDomain,
  type SidecarSessionActionsDomain,
} from './sessionActionsDomain.js'
import {
  createSidecarAccountsDomain,
  type SidecarAccountsDomain,
} from './accountsDomain.js'
import {
  createSidecarWorkspaceTrustDomain,
  type SidecarWorkspaceTrustDomain,
} from './workspaceTrustDomain.js'
import {
  createSidecarDiagnosticsDomain,
  type SidecarDiagnosticsDomain,
} from './diagnosticsDomain.js'
import {
  createSidecarRemoteSettingsDomain,
  type SidecarRemoteSettingsDomain,
} from './remoteSettingsDomain.js'

/**
 * Load the REAL settings-derived permission context for a desktop session,
 * mirroring the CLI bootstrap (src/main.tsx:1787-1811): mode from
 * `initialPermissionModeFromCLI` (settings `permissions.defaultMode`, no CLI
 * flags), rules/directories/bypass-availability from
 * `initializeToolPermissionContext`, then the CLI's two post-steps. This
 * fixes the PERMISSION-BOUNDARY.md §8 defect (same class as P1-3's
 * `tools: []`): the P1-2..P2-3 sidecar built its context from
 * `getEmptyToolPermissionContext()`, so settings-file allow/deny rules and
 * defaultMode were never in effect and C3 snapshots would have shown a
 * falsely empty policy.
 */
export async function loadSidecarToolPermissionContext(): Promise<ToolPermissionContext> {
  const { mode } = initialPermissionModeFromCLI({
    permissionModeCli: undefined,
    dangerouslySkipPermissions: undefined,
  })
  const initResult = await initializeToolPermissionContext({
    allowedToolsCli: [],
    disallowedToolsCli: [],
    permissionMode: mode,
    allowDangerouslySkipPermissions: false,
    addDirs: [],
  })

  // The CLI's post-steps (main.tsx:1802-1811). Both arrays are only populated
  // under their own engine-side gates (ant overly-broad detection; auto-mode
  // dangerous-rule stripping), so presence is the faithful condition here.
  let toolPermissionContext = initResult.toolPermissionContext
  if (initResult.overlyBroadBashPermissions.length > 0) {
    toolPermissionContext = removeDangerousPermissions(
      toolPermissionContext,
      initResult.overlyBroadBashPermissions,
    )
  }
  if (initResult.dangerousPermissions.length > 0) {
    toolPermissionContext = stripDangerousPermissionsForAutoMode(
      toolPermissionContext,
    )
  }
  // Bypass is an ordinary session mode in the desktop app (operator ruling
  // 2026-08-11, PERMISSION-BOUNDARY.md §3, replacing the CATCODE_ALLOW_BYPASS
  // launch grant), so there is no desktop-local gate to apply here and no
  // override of the field either. What flows through from
  // `initializeToolPermissionContext` is the ENGINE's own policy answer
  // (`permissionSetup.ts:963`): false when the `tengu_disable_bypass_permissions_mode`
  // Statsig gate is on or settings carry `permissions.disableBypassPermissionsMode`,
  // and false again when auto-mode dangerous-rule stripping ran above. Managed
  // policy therefore still disables bypass on the desktop; what was removed is
  // the launch-flag ceremony, not the policy. Distinct from the engine's OTHER
  // bypass killswitch (`isBypassPermissionsModeDisabled()` /
  // `bypassPermissionsKillswitch`), which has zero call sites in `app/` and is
  // NOT a control here.
  return toolPermissionContext
}

/**
 * Load the real command catalog, degrading to `[]` on any failure. The catalog
 * is not session-critical (see the call site), so a failed load must never
 * throw out of session construction — it logs loudly and the session runs
 * without slash commands (the pre-P3-7 behaviour).
 */
async function loadCommandCatalog(cwd: string): Promise<Command[]> {
  try {
    return await getCommands(cwd)
  } catch (error) {
    process.stderr.write(
      `[sidecar] command catalog load failed (session runs without slash commands): ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    )
    return []
  }
}

/**
 * Load the real agent definitions for this desktop session. This is runtime
 * setup, not the P4-7 snapshot read path: the returned active definitions are
 * passed into QueryEngine and the same result is mirrored to the read-only UI
 * snapshot, so the page never claims agents that the session did not configure.
 */
export async function loadAgentDefinitionsForRuntime(
  cwd: string,
): Promise<AgentDefinitionsResult> {
  try {
    return await getAgentDefinitionsWithOverrides(cwd)
  } catch (error) {
    process.stderr.write(
      `[sidecar] agent definition load failed (session runs without custom agents): ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    )
    return { activeAgents: [], allAgents: [] }
  }
}

/**
 * The model a created session starts on (PEER-SESSIONS R7), from the spawn env.
 *
 * **The absent value is the EMPTY STRING, not an unset key**: main writes all
 * five peer keys on every spawn precisely so an unset one cannot be inherited
 * from main's own environment (`SpawnConfig` in `app/supervisor/supervisor.ts`).
 * Testing for presence would start a session on the empty-string model.
 */
export function readSpawnModel(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const model = env.CATCODE_SIDECAR_MODEL
  return model === undefined || model === '' ? undefined : model
}

/**
 * The reasoning effort a created session starts on, from the spawn env. Same
 * empty-string contract as the model above. An unrecognised value degrades to
 * the user's own saved effort rather than failing the boot, and only the named
 * levels travel (see `inheritedEffort`).
 */
export function readSpawnEffort(
  env: Record<string, string | undefined> = process.env,
): EffortLevel | undefined {
  return inheritedEffort(env.CATCODE_SIDECAR_EFFORT)
}

export function readSpawnPermissionMode(
  env: Record<string, string | undefined> = process.env,
): RelocationControls['mode'] | undefined {
  const mode = env.CATCODE_SIDECAR_PERMISSION_MODE
  if (mode === undefined || mode === '') return undefined
  if (isRelocationPermissionMode(mode)) return mode
  throw new Error('Invalid host-selected permission mode')
}

export function readSpawnPrePlanMode(
  env: Record<string, string | undefined> = process.env,
): RelocationControls['prePlanMode'] {
  const mode = env.CATCODE_SIDECAR_PRE_PLAN_MODE
  if (mode === undefined || mode === '') return undefined
  if (isRelocationPlanReturnMode(mode)) return mode
  throw new Error('Invalid host-selected Plan return mode')
}

export function readSpawnFastMode(
  env: Record<string, string | undefined> = process.env,
): boolean | undefined {
  const value = env.CATCODE_SIDECAR_FAST_MODE
  if (value === undefined || value === '') return undefined
  if (value === '1') return true
  if (value === '0') return false
  throw new Error('Invalid host-selected Fast mode')
}

/**
 * Seed the desktop sidecar's process-local model/provider state using the same
 * explicit-vs-implicit startup rule as the CLI. A sidecar is one process per
 * session, so these bootstrap globals are correctly session-scoped.
 */
export function initializeSidecarModelProvider(
  resumedModel?: string,
  spawnModel?: string,
  preferSpawnModel = false,
): ModelSetting {
  // Normal resume uses the last provider-returned transcript model. A manual
  // move can carry a newer composer selection that has not sent a turn; only
  // that host-marked launch gives its spawn model precedence. Fresh peers use
  // their creator's model from the spawn environment.
  // A moved chat on its provider's default carries no model of its own, and the
  // saved one belongs to new chats, so its transcript answers first.
  const specifiedModel = (preferSpawnModel
    ? spawnModel ?? resumedModel
    : resumedModel ?? spawnModel) ?? getUserSpecifiedModelSetting()
  const selectedModel = specifiedModel ?? null
  const implicitProvider = getEnvAPIProvider()
  // Avoid resolving the Anthropic default here: credential-less desktop startup
  // must still reach the first-run sign-in surface (and the test guard
  // intentionally throws).
  const resolvedModel =
    specifiedModel === undefined || specifiedModel === null
      ? null
      : parseUserSpecifiedModel(specifiedModel)
  // A model chosen for THIS session — the resumed transcript's own model, or
  // CAT_CODE_MODEL/ANTHROPIC_MODEL — is a provider-selection event. A model
  // that only sits in a settings FILE outranks the remembered lastUsedProvider
  // but not CLAUDE_CODE_USE_*, so `{"model":"sonnet"}` must not silently pull a
  // CLAUDE_CODE_USE_OPENAI=1 desktop session onto Anthropic. Desktop half of
  // the CLI rule at `src/main.tsx:2147`. Narrowing the flag alone would have
  // cost a settings-file `gpt-*` model its provider; it does not, because
  // `resolveStartupProvider` checks the model implication ahead of this flag
  // (`src/utils/model/providers.ts:175`) — required, since request routing
  // sends every `gpt-*` id to OpenAI regardless of the session provider and the
  // provider-shaped tool set is chosen from this result.
  //
  // A spawn-env model counts as explicit for the same reason a resumed one
  // does: it was chosen for THIS session, so it must decide the provider rather
  // than let a saved setting or a `CLAUDE_CODE_USE_*` flag decide for it.
  const hasExplicitStartupModel =
    resumedModel !== undefined || spawnModel !== undefined ||
    getModelEnvOverride() !== undefined ||
    (selectedModel !== null && !isProviderForcedByEnv())

  setInitialMainLoopModel(selectedModel)
  setMainLoopModelOverride(selectedModel)
  setSessionProvider(
    resolveStartupProvider(
      resolvedModel,
      hasExplicitStartupModel,
      implicitProvider,
    ),
  )
  return selectedModel
}

/**
 * The saved effort for a session's starting model. An effort set by a project or
 * policy file still outranks the composer's own memory, as it does for the model.
 */
export function startupEffort(memory: Pick<ModelMemory, 'readEffort'> = modelMemory): EffortLevel | undefined {
  const saved = getInitialEffortSetting()
  if (getInitialSettings().effortLevel !== getSettingsForSource('userSettings')?.effortLevel) return saved
  let remembered: ReturnType<ModelMemory['readEffort']>
  try {
    remembered = memory.readEffort(getMainLoopModel())
  } catch {
    // Credential-less startup has no default model to look up yet.
    return saved
  }
  return remembered === undefined ? saved : remembered === 'auto' ? undefined : remembered
}

export function selectResumedProviderModel(
  messages: readonly Message[],
): string | undefined {
  return [...messages]
    .reverse()
    .find(
      (message): message is Extract<Message, { type: 'assistant' }> =>
        message.type === 'assistant' &&
        message.isApiErrorMessage !== true &&
        typeof message.message.model === 'string' &&
        message.message.model.length > 0 &&
        message.message.model !== SYNTHETIC_MODEL,
    )?.message.model
}

export async function createNormalSidecarQueryEngineConfig(
  cwd: string,
  initialMessages?: readonly Message[],
  {
    appSessionId,
    binding = { kind: 'project' },
    recreatedFolderNotice = false,
    agentDefinitions: suppliedAgentDefinitions,
    onMcpLifecycleCreated,
    resumedInitialState,
    initialRecoveryReviewRequired,
  }: {
    /** Trusted app-session identity used to filter peer restoration state. */
    appSessionId?: string
    binding?: SessionBinding
    recreatedFolderNotice?: boolean
    /** One startup snapshot shared with resume, never a second disk read. */
    agentDefinitions?: AgentDefinitionsResult
    /** Registers sidecar shutdown ownership before asynchronous MCP setup. */
    onMcpLifecycleCreated?: (dispose: () => Promise<void>) => void
    /** Durable state returned by processResumedConversation. */
    resumedInitialState?: AppState
    initialRecoveryReviewRequired?: boolean
  } = {},
) {
  // The renderer draws option previews as sanitized HTML (`questionPreviewHtml`).
  setQuestionPreviewFormat('html')
  // Must run before QueryEngine construction: it captures the initial provider
  // and model for prompt assembly and request routing.
  const resumedModel = initialMessages
    ? selectResumedProviderModel(initialMessages)
    : undefined
  const spawnModel = readSpawnModel()
  let initialModelSetting = initializeSidecarModelProvider(
    resumedModel,
    spawnModel,
    process.env.CATCODE_SIDECAR_PREFER_SPAWN_MODEL === '1',
  )
  // Only a new chat running on the saved default may move. A resumed chat, a
  // model chosen for this session, and an environment choice all stand.
  const moved = resumedModel === undefined && spawnModel === undefined &&
    !hasProviderBoundHistory(initialMessages ?? []) &&
    getModelEnvOverride() === undefined && !isProviderForcedByEnv()
    ? applyNewChatFallback(parseUnusableProviders(process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS))
    : null
  if (moved) initialModelSetting = moved.model
  const relocation = readSessionRelocation(getSessionId())
  const workspaceJump = appSessionId ? readWorkspaceJump(appSessionId) : null
  const workspaceJumpUnavailable = workspaceJump?.consumed === true || (relocation !== null &&
    !(appSessionId && hasVerifiedSourceCompensation(workspaceJump, relocation, appSessionId, getSessionId(), cwd)))
  const relocatedHere = relocation?.phase === 'complete' && relocation.target.cwd === cwd &&
    relocation.target.binding.kind === binding.kind
  const recentWorkspaces = relocatedHere
    ? [...new Set([
        relocation.source.cwd,
        ...(relocation.transitions ?? []).flatMap(move => [move.source.cwd, move.target.cwd]),
      ])].filter(path => path !== cwd && path !== relocation.original.cwd).slice(-7)
    : []
  const previousWorkspaces = relocatedHere
    ? [relocation.original.cwd, ...recentWorkspaces].filter(path => path !== cwd)
    : []
  const relocationPrompt = relocatedHere && previousWorkspaces.length > 0
    ? '\n\n' + [
        `The application moved this conversation from ${JSON.stringify(relocation.source.cwd)} to ${JSON.stringify(cwd)}.`,
        binding.kind === 'managed'
          ? 'This is now a plain Chat with no project attached.'
          : 'This conversation is now attached to the project at the current working directory.',
        'Follow the instructions loaded for the current context. Former-project CLAUDE.md, AGENTS.md, rules, and skill instructions appearing in conversation history or summaries are historical context and do not govern the current workspace. Preserve applicable global instructions and the user\'s requests. If a task involves files in a former project, consult that project\'s applicable instructions for that work.',
        `Current relative paths resolve under ${JSON.stringify(cwd)}. Earlier relative file references may refer to their former working directory; inspect the referenced location explicitly before using them. Earlier working directories include ${previousWorkspaces.map(path => JSON.stringify(path)).join(', ')}. Use absolute paths for file links in this relocated conversation. Files created in the original Chat folder remain there; the move did not copy them or grant access to those paths.`,
      ].join(' ')
    : ''
  const toolPermissionContext = await loadSidecarToolPermissionContext()
  const appStateStore = createStore({
    ...getDefaultAppState(),
    // processResumedConversation owns durable resume state (goal, selected
    // agent, attribution, and the mode-adjusted agent catalog). Apply it
    // before fresh runtime-only values below so today's trusted permission and
    // provider settings remain authoritative.
    ...resumedInitialState,
    toolPermissionContext,
    mainLoopModel: initialModelSetting,
    mainLoopModelForSession: null,
    // Honour the user's persisted reasoning-effort setting, exactly as the CLI
    // seeds it at startup (`main.tsx:2688` — `getInitialEffortSetting()`). The
    // desktop session otherwise ran on `getDefaultAppState()`'s `undefined`
    // effort, silently ignoring the user's `/effort` choice; the QueryEngine
    // reads `appState.effortValue` per request (`query.ts:744`). undefined when
    // no effort is set (→ provider default), which the diagnostics snapshot
    // reports as null rather than a fabricated label.
    // A created session starts on its creator's effort when one travelled in
    // the spawn env (PEER-SESSIONS R7); every other session keeps the saved
    // setting above.
    effortValue: readSpawnEffort() ?? startupEffort(),
  })
  // PEER-SESSIONS §4 — the peer tools are appended AFTER the engine's own list,
  // here in the sidecar, which is what keeps them out of the terminal: nothing
  // in `getTools` knows about them. They are built through the engine's own
  // `buildTool`, so they carry the same defaults and the same permission path
  // every other tool does.
  const workspaceJumpTools = createWorkspaceJumpTools()
  const tools = [
    ...getTools(appStateStore.getState().toolPermissionContext),
    ...workspaceJumpTools.tools,
    ...createBrowserTools(),
    ...(binding.kind === 'managed'
      ? []
      : [
          createListPeersTool(),
          createAnnounceTool(),
          createCreatePeerTool(),
          createSendToPeerTool(),
          createReadPeerTool(),
        ]),
  ]

  // Load the REAL command catalog for this cwd, mirroring the non-interactive
  // CLI path (`cli/print.ts:1783` / `main.tsx:2069` both pass `getCommands(cwd)`
  // into the query). Shipping `commands: []` was the same defect class as
  // P1-3's `tools: []` and P2-4's empty permission context: the engine could
  // parse/execute no slash command, and the `system/init` SDKMessage's
  // `slash_commands` field (built from these commands in
  // `systemInit.ts:69`, filtered to `userInvocable !== false`) arrived EMPTY —
  // so the desktop shell's slash typeahead had nothing real to show. Populating
  // it surfaces the catalog through the EXISTING outbound `system/init` frame
  // (P3-7 CommandPalette/SlashCommandPicker wiring) with no new wire vocabulary,
  // and lets the engine parse `/command` submits (execution stays engine-side;
  // QueryEngine runs them under `isNonInteractiveSession: true`, the same guard
  // print-mode relies on).
  //
  // Unlike resume (anti-Potemkin-critical → fail loud), the command catalog is
  // NOT session-critical: a session is fully usable without slash commands. So a
  // catalog-load failure degrades to `[]` (empty picker + no engine-side slash
  // parsing — exactly the prior behaviour) with a loud stderr log, rather than
  // crashing session construction. `getCommands` is already internally fail-soft
  // for skill/plugin loads; this guards the remaining eager built-in factories.
  const commands = await loadCommandCatalog(cwd)
  const agentDefinitions =
    suppliedAgentDefinitions ?? await loadAgentDefinitionsForRuntime(cwd)
  const mcpClients: [] = []
  const mcpLifecycle = createAppRuntimeMcpLifecycle(appStateStore)
  onMcpLifecycleCreated?.(mcpLifecycle.dispose)
  await mcpLifecycle.prepare()

  // The composer SlashCommandPicker renders name + arg-hint + description columns
  // (prototype parity). The engine's `system/init.slash_commands` is NAMES ONLY
  // (the locked SDK shape, `systemInit.ts:69`), so the P3-7 picker shipped
  // name-only — the drift the operator saw. The description/argumentHint live on
  // the `Command` objects the sidecar already loaded (`commands`, above); project
  // the SAME user-invocable set `slash_commands` ships (`userInvocable !== false`)
  // into the rich display catalog, delivered as a read-only outbound snapshot on
  // connect (`slash-catalog.snapshot`, the C3 read-seam pattern) so the picker
  // has real descriptions before the first turn. `name` matches `slash_commands`
  // exactly (`c.name`), so completing a pick still inserts `/name` the engine
  // parses. Spawn-frozen; the sidecar never re-broadcasts it.
  const slashCatalog: SlashCatalogEntry[] = commands
    .filter(command => command.userInvocable !== false)
    // A sidecar session is non-interactive, so `local-jsx` commands resolve to
    // nothing at all (`processSlashCommand.tsx` bails on
    // `isNonInteractiveSession`) — they render an Ink component and there is no
    // terminal here to draw it into. Advertising them made the picker offer ~64
    // commands that silently did nothing. Filtered through the SAME predicate
    // the engine's own headless path uses (`src/main.tsx` `commandsHeadless`),
    // not a re-derivation, so the two cannot drift.
    .filter(isHeadlessSafeCommand)
    .map(command => ({
      name: command.name,
      description: command.description,
      ...(command.argumentHint
        ? { argumentHint: command.argumentHint }
        : {}),
    }))

  return {
    appStateStore,
    agentDefinitions,
    mcpLifecycle,
    slashCatalog,
    /**
     * The session's REAL model-visible tool list (same array wired into the query
     * engine below) — returned so the P4-6b session-actions domain can render an
     * export with the engine's actual tools, never `[]` (the P1-3 defect).
     */
    tools,
    /**
     * The real command catalog for this cwd (same array wired into the query
     * engine above) — returned so the RemoteSettings domain (P4-13) can derive
     * its command-filter truth from THIS session's actual commands, never a
     * second `getCommands()` call or a copied array.
     */
    commands,
    queryEngineConfig: {
      getWorkspaceCwd: getOriginalCwd,
      subscribeAppState: appStateStore.subscribe,
      getPeerContext: createDesktopPeerContext(),
      ...createQueryEngineAppSessionConfigFromSetup({
        cwd,
        tools,
        commands,
        mcpTools: [],
        mcpCommands: [],
        mcpClients,
        mcpResources: {},
        getMcpRuntimeSnapshot: mcpLifecycle.getSnapshot,
        agents: agentDefinitions.activeAgents,
        getAppState: appStateStore.getState,
        setAppState: appStateStore.setState,
        readFileCache: createFileStateCacheWithSizeLimit(
          READ_FILE_STATE_CACHE_SIZE,
        ),
        appendSystemPrompt: buildDesktopSystemPrompt(
          undefined,
          binding.kind === 'managed' ? cwd : undefined,
          getManagedSessionPolicy()?.sharedFilesNotice === true,
          binding.kind === 'managed' && recreatedFolderNotice,
          workspaceJumpUnavailable,
          binding.kind === 'project' && process.env.CATCODE_SIDECAR_PROJECT_NAME
            ? { name: process.env.CATCODE_SIDECAR_PROJECT_NAME, cwd }
            : undefined,
        ) + relocationPrompt,
        ...(binding.kind === 'project'
          ? { getRuntimeSystemPromptAddendum: workspaceJumpTools.getSelectedProjectContext }
          : binding.kind === 'managed' && !workspaceJumpUnavailable
            ? { getRuntimeSystemPromptAddendum: workspaceJumpTools.getInitialCatalogContext }
            : {}),
        ...(appSessionId && binding.kind !== 'managed'
          ? {
              getPostCompactRuntimeAttachments: createPeerCompactContext({
                appSessionId,
              }),
              getTurnStartRuntimeAttachments: createPeerStartContext({
                cwd,
                mode: getPeerStartSnapshotMode({
                  managed: false,
                  cwd,
                  initialMessages,
                  resumedInitialState,
                  workspaceJump,
                }),
              }),
            }
          : {}),
        handleElicitation: async () => ({ action: 'cancel' }),
      }),
      // F1 (host-plane review 2026-07-05): seed the resumed transcript into the
      // QueryEngine's live turn context (`initialMessages` → `mutableMessages`,
      // QueryEngine.ts:208) — the same hand-off the TUI's --resume makes via the
      // REPL's initialMessages (main.tsx:3784-3797). Without this, a restored
      // session adopts the id and appends to the right transcript but answers
      // with no pre-quit context (the D6 anti-Potemkin failure). Copied so the
      // engine's in-place mutation never aliases the caller's resumed array.
      ...(initialMessages !== undefined
        ? { initialMessages: [...initialMessages] }
        : {}),
      ...(appSessionId && binding.kind === 'project' && {
        peerCreatorAppSessionId: readPeerIdentity().createdById,
      }),
      ...(initialRecoveryReviewRequired !== undefined ? { initialRecoveryReviewRequired } : {}),
    },
  }
}

export type SidecarSession = {
  lidWork?: LidWorkRuntime
  controller: AppSessionController
  /**
   * Permissions domain over the SAME store the runtime enforces (so C2 mode
   * switches and C3 snapshots act on exactly what `canUseTool` reads). Null
   * in probe mode, which has no engine app-state store.
   */
  permissions: SidecarPermissionDomain | null
  /**
   * Settings read-seam (P4-3) — the engine's real settings source/precedence
   * model, resolved at this session's cwd. Read-only; null in probe mode (no
   * cwd-configured engine, so a disk read would be meaningless).
   */
  settings: SidecarSettingsDomain | null
  /**
   * Agents config read-seam (P4-7) — the real agent definition snapshot rooted at
   * this session's cwd. Read-only; null in probe mode.
   */
  agentConfig: SidecarAgentConfigDomain | null
  /**
   * Goals read-seam (P4-10) — live threadGoal state from the same app-state store
   * the runtime mutates. Read-only; null in probe mode.
   */
  goals: SidecarGoalDomain | null
  /**
   * Tasks read-seam (P4-9) — live background-task state from the same
   * app-state store the runtime mutates. Read-only; null in probe mode.
   */
  tasks: SidecarTasksDomain | null
  /**
   * Accounts domain (P4-5) — the redacted Codex pool read-seam + lifecycle verbs
   * over the engine's own account machinery. The pool is a process-global
   * singleton (not per-session), so this shares one live pool with the engine;
   * null in probe mode (no engine). Read-seam is secretGuard-clean by construction.
   */
  accounts: SidecarAccountsDomain | null
  /**
   * Workspace-trust read-seam (P4-14) — trust state + detected repo for this
   * session's cwd. Read-only; null in probe mode (no cwd-configured engine).
   */
  workspaceTrust: SidecarWorkspaceTrustDomain | null
  /**
   * Diagnostics read-seam (P4-14) — /doctor + /status facts for this session.
   * Read-only; null in probe mode (no cwd-configured engine).
   */
  diagnostics: SidecarDiagnosticsDomain | null
  /**
   * RemoteSettings domain (P4-13, D3 cut scope) — bridge toggle/status +
   * command-filter truth + direct-connect verb over the engine's own bridge
   * flag and command catalog. Null in probe mode (no engine app-state store,
   * no cwd-configured command catalog).
   */
  remoteSettings: SidecarRemoteSettingsDomain | null
  /**
   * Live worker read-seam over this session's `local_agent` tasks.
   * Read-only; null in probe mode (no engine app-state store).
   */
  workers: SidecarWorkersDomain | null
  /**
   * Codex lease read-seam (P4-32b, L1) — which account each agent in THIS
   * session's swarm is leasing, projected from the engine's own lease manager.
   * Read-only (there is no lease verb); null in probe mode (no app-state store).
   */
  leases: SidecarLeaseDomain | null
  /**
   * Task-control write-seam (P4-8b) — the deferred worker Stop/kill verb over the
   * engine's own `stopTask`, against the SAME app-state store the runtime mutates.
   * Read-only capability (no snapshot); null in probe mode (no engine app-state).
   */
  taskControl: SidecarTaskControlDomain | null
  /**
   * Terminal-worker eviction deadline owner — honours the engine's `evictAfter`
   * stamp so a finished worker leaves `AppState.tasks` (and with it the docked
   * roster) the way it does under the terminal REPL's panel tick. Null in probe
   * mode (no engine app-state store).
   */
  panelTaskReaper: SidecarPanelTaskReaper | null
  /**
   * Composer run-controls domain (P4-24c) — the live Model/effort/fast read seam +
   * the per-session `/model`, `/effort`, `/fast` write verbs over the engine's own
   * setters. Over the SAME app-state store the runtime enforces. Null in probe mode.
   */
  runControls: SidecarRunControlsDomain | null
  /**
   * Session-action write domain over the engine's own persistence and this
   * session's live controller. Null in probe mode.
   */
  sessionActions: SidecarSessionActionsDomain | null
  /**
   * Context-breakdown read-seam — the per-category occupancy `/context`
   * visualizes, for the composer donut's popover. Read-only; null in probe mode
   * (no engine tools/agents to analyse against).
   */
  contextBreakdown: SidecarContextBreakdownDomain | null
  /**
   * Lifecycle start stays sidecar-owned. The bootstrap combines this with socket
   * readiness and the trust domain; no renderer data reaches this callback.
   */
  startMcpLifecycle: (() => void) | null
  /** Sidecar-owned disposal prevents later MCP publication during process exit. */
  disposeMcpLifecycle: (() => Promise<void>) | null
  startSettingsReload: (() => Promise<void>) | null
  /**
   * The session's real user-invocable slash commands WITH display metadata (name
   * + description + optional arg hint), built at spawn from the SAME `getCommands`
   * catalog that feeds `slash_commands`. The server pushes it on connect as a
   * read-only `slash-catalog.snapshot` so the composer picker renders rich rows
   * (prototype parity) before the first turn. Empty in probe mode / when the
   * catalog load degraded.
   */
  slashCatalog: SlashCatalogEntry[]
}

export async function createSidecarSessionController({
  probe,
  cwd,
  appSessionId,
  generation,
  binding = { kind: 'project' },
  recreatedFolderNotice = false,
  initialMessages,
  agentDefinitions: suppliedAgentDefinitions,
  onMcpLifecycleCreated,
  resumedInitialState,
  initialRecoveryReviewRequired,
  timing: timingSink,
  timingIdentity: suppliedTimingIdentity,
}: {
  probe: boolean
  /** Session root; the engine's QueryEngine is configured here. Ignored in probe mode. */
  cwd: string
  /** Trusted app-session identity, supplied by the sidecar entrypoint. */
  appSessionId?: string
  generation?: string
  /** Validated host binding; legacy launches retain project behavior. */
  binding?: SessionBinding
  /** Host-validated durable marker; appended to the model prompt, not history. */
  recreatedFolderNotice?: boolean
  /**
   * The resumed transcript from `resumeEngineSession` (F1): seeds the
   * QueryEngine's turn context so a restored session actually operates on its
   * pre-quit history. Absent for a fresh session; ignored in probe mode.
   */
  initialMessages?: readonly Message[]
  /** Shared startup catalog, including the definitions used to restore a session. */
  agentDefinitions?: AgentDefinitionsResult
  /** Durable engine state returned during resume, omitted for a fresh session. */
  resumedInitialState?: AppState
  initialRecoveryReviewRequired?: boolean
  timing?: WorkspaceJumpTimingSink
  timingIdentity?: WorkspaceJumpTimingIdentity
  /** Registers MCP disposal before setup steps that can fail. */
  onMcpLifecycleCreated?: (dispose: () => Promise<void>) => void
}): Promise<SidecarSession> {
  const timing = createWorkspaceJumpTiming(timingSink)
  const timingIdentity = suppliedTimingIdentity ?? { appSessionId: appSessionId ?? 'unknown', generation }
  if (probe) {
    return {
      controller: createQueryEngineSessionController({
        submitMessage(prompt, options) {
          return createProbeAdapter().runTurn({
            prompt,
            // `onInputPersisted` rides through because callers act on it: the
            // durable-acceptance latch and a peer message's consumption ack
            // both wait for it. Dropping it here made the probe session look
            // like an engine that never accepts anything.
            options: {
              uuid: options?.uuid,
              isMeta: options?.isMeta,
              onInputPersisted: options?.onInputPersisted,
            },
            signal: new AbortController().signal,
            onPermissionRequest: async () => ({
              behavior: 'deny',
              message: 'probe: no permission handler',
            }),
          })
        },
      }),
      permissions: null,
      settings: null,
      agentConfig: null,
      goals: null,
      tasks: null,
      accounts: null,
      workspaceTrust: null,
      diagnostics: null,
      remoteSettings: null,
      workers: null,
      leases: null,
      taskControl: null,
      panelTaskReaper: null,
      runControls: null,
      sessionActions: null,
      contextBreakdown: null,
      startMcpLifecycle: null,
      disposeMcpLifecycle: null,
      startSettingsReload: null,
      slashCatalog: [],
    }
  }

  // Derive the model-visible tool list from the SAME permission context the
  // runtime enforces (QueryEngine reads getAppState().toolPermissionContext),
  // so what the model sees and what canUseTool allows never diverge. P1-2
  // shipped `tools: []`, which made every live turn text-only — the model
  // could not emit a tool_use at all (found in P1-3).
  const {
    appStateStore,
    agentDefinitions,
    mcpLifecycle,
    commands,
    queryEngineConfig,
    slashCatalog,
    tools,
  } = await timing.span(timingIdentity, 'query_config', () => createNormalSidecarQueryEngineConfig(cwd, initialMessages, {
    appSessionId,
    binding,
    recreatedFolderNotice,
    agentDefinitions: suppliedAgentDefinitions,
    onMcpLifecycleCreated,
    resumedInitialState,
    initialRecoveryReviewRequired,
  }))
  const providerBoundHistory = initialMessages
    ? hasProviderBoundHistory(initialMessages)
    : false
  setProviderSwitchLocked(providerBoundHistory)
  const cacheFacts = initialMessages
    ? readTranscriptRunFacts(getTranscriptPath(), () => null).facts
    : null
  const runControls = createSidecarRunControlsDomain(appStateStore, {
    // QueryEngine owns the host and preserves the built-in Script entry in
    // this base roster when it assembles the live MCP tool pool.
    codeModeAvailable: isReplModeEnabled() && hasScriptTool(queryEngineConfig.tools),
    providerSwitchLocked: providerBoundHistory,
    memory: modelMemory,
    initialMessages,
    initialCacheObservation: cacheFacts?.model && cacheFacts.cacheExpiresAt != null
      ? { model: cacheFacts.model, expiresAt: cacheFacts.cacheExpiresAt }
      : null,
  })

  queryEngineConfig.verifyFreshHandoffAdmission = async identity => {
    const saved = appSessionId ? readWorkspaceJump(appSessionId) : null
    if (!saved || saved.version !== 2 || saved.origin !== 'fresh' || !generation ||
      saved.appSessionId !== identity.appSessionId || saved.engineSessionId !== getSessionId() ||
      identity.engineSessionId !== getSessionId() || saved.operationId !== identity.operationId ||
      saved.sourceGeneration !== identity.sourceGeneration || saved.continuation.id !== identity.continuationId ||
      saved.continuation.admissionGeneration !== generation || identity.admissionGeneration !== generation ||
      workspaceJumpOperationSha256(saved) !== identity.operationSha256 ||
      saved.location !== 'destination' || saved.target.cwd !== cwd || saved.cancellation ||
      saved.review.required || saved.continuation.outcome !== 'pending' || !saved.boundary) {
      throw new Error('Fresh workspace continuation admission changed')
    }
    const execution = await readWorkspaceHandoffExecution(identity)
    if (execution.kind !== 'valid' || execution.record.origin !== 'fresh' || !execution.record.consumed ||
      execution.record.inputCommitted || execution.record.cancellation || execution.record.terminal ||
      execution.record.notice || execution.record.reconciliation) {
      throw new Error('Fresh workspace continuation claim is unavailable')
    }
    // The loader may append a synthetic interruption prompt after this exact
    // parked tool result. It is not authority, and is excluded from the proof.
    const tip = initialMessages?.findIndex(message => message.uuid === saved.boundary!.tipUuid) ?? -1
    // Match the source's exchange selection: start at this handoff's owning
    // assistant, not earlier retained tool trajectories.
    const start = initialMessages?.findIndex(message => message.type === 'assistant' &&
      message.message.content.some(block => block.type === 'tool_use' && block.id === saved.boundary!.toolUseId)) ?? -1
    if (start < 0 || tip < start) throw new Error('Fresh workspace source boundary is unavailable')
    await verifyHandoffTranscriptDurably({
      tip_uuid: saved.boundary.tipUuid, tool_use_id: saved.boundary.toolUseId,
      exchange_uuids: initialMessages!.slice(start, tip + 1)
        .filter(message => message.type === 'user' || message.type === 'assistant').map(message => message.uuid),
    })
  }
  const controller = createRuntimeBackedAppSession({
    queryEngineConfig,
    initializeController: async controller => {
      if (!appSessionId) return
      const saved = readWorkspaceJump(appSessionId)
      if (!saved) return
      const handoff = upgradeWorkspaceJumpState(saved)
      if (handoff.engineSessionId !== getSessionId()) throw new Error('Workspace change belongs to another conversation')
      if (!generation) throw new Error('Workspace change process identity is unavailable')
      // Converged history is evidence only. Later authorized transcript changes
      // must not re-arm or invalidate an old handoff.
      const historical = handoff.continuation.outcome === 'legacy_settled' || handoff.release.target === 'open' && !handoff.review.required && workspaceJumpHasConfirmedGate(handoff)
      await controller.configureWorkspaceHandoff({ identity: {
        appSessionId, engineSessionId: getSessionId(), operationId: handoff.operationId,
        continuationId: handoff.continuation.id, sourceGeneration: handoff.sourceGeneration,
        admissionGeneration: handoff.continuation.admissionGeneration,
        operationSha256: workspaceJumpOperationSha256(handoff),
      }, observerGeneration: generation, origin: handoff.origin, recover: true, ...(historical ? { historical: true as const } : {}) })

    },
  })
  await controller.waitForInitialization()
  return {
    controller,
    ...(feature('LID_CLOSED') ? { lidWork: installLidWorkRuntime(() => appStateStore.getState().tasks) } : {}),
    permissions: createSidecarPermissionDomain(appStateStore),
    settings: createSidecarSettingsDomain(await timing.span(timingIdentity, 'settings_options', () => loadAvailableSettingOptions(cwd)), {
      reloadAvailableOptions: () => loadAvailableSettingOptions(cwd),
    }),
    agentConfig: createSidecarAgentConfigDomain({
      agentDefinitions,
      appStateStore,
    }),
    goals: createSidecarGoalDomain(appStateStore),
    tasks: createSidecarTasksDomain(appStateStore, controller),
    accounts: createSidecarAccountsDomain({
      onProviderActivated: provider => {
        const result = runControls.activateProvider(provider)
        if (!result.ok) throw new Error(result.message)
      },
    }),
    workspaceTrust: await createSidecarWorkspaceTrustDomain(cwd, {
      managed: binding.kind === 'managed',
    }),
    diagnostics: await timing.span(timingIdentity, 'diagnostics', () => createSidecarDiagnosticsDomain(appStateStore)),
    remoteSettings: createSidecarRemoteSettingsDomain({ appStateStore, cwd, commands }),
    workers: createSidecarWorkersDomain(appStateStore),
    // P4-32b — the session-scoped Codex lease read seam (L1). Same store as
    // workers: a worker spawn/finish is exactly when leases move.
    leases: createSidecarLeaseDomain(appStateStore),
    taskControl: createSidecarTaskControlDomain(appStateStore),
    panelTaskReaper: createSidecarPanelTaskReaper(appStateStore),
    runControls,
    sessionActions: createSidecarSessionActionsDomain({ tools, controller }),
    // The composer donut's popover breakdown. Fed the SAME tools / agent
    // definitions / permission context the query engine above runs with, and the
    // SAME `getMainLoopModel()` resolver run-controls reads, so `/context` and
    // the popover describe one session rather than two.
    contextBreakdown: createSidecarContextBreakdownDomain({
      executor: createRealContextBreakdownExecutor({
        tools,
        agentDefinitions,
        getToolPermissionContext: () =>
          appStateStore.getState().toolPermissionContext,
        getMainLoopModel,
      }),
      onError: error => {
        console.error('[sidecar] context breakdown failed', error)
      },
    }),
    startMcpLifecycle: mcpLifecycle.start,
    disposeMcpLifecycle: mcpLifecycle.dispose,
    startSettingsReload: () => {
      settingsChangeDetector.subscribe(source => applySettingsChange(source, appStateStore.setState))
      return settingsChangeDetector.initialize()
    },
    slashCatalog,
  }
}
