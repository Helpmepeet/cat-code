/**
 * Composer run-controls domain (P4-24c, `decisions/COMPOSER-RUN-CONTROLS.md`) —
 * the WRITE half of the composer's Model / Reasoning-effort / Fast faces (the
 * P4-24 read-only faces become interactive). Two responsibilities, both over the
 * engine's OWN machinery (never a re-implementation — mistakes #1/#10):
 *
 *   1. Read seam — a live `RunControlsSnapshot`: the current model/effort/fast PLUS
 *      the real selectable options + availability the pickers need, built from the
 *      engine's OWN `getModelOptions()` / `getSupportedEffortLevels()` / fast-mode
 *      helpers (never a renderer-invented list). Emitted on attach and re-broadcast
 *      whenever a run-control-relevant app-state field changes.
 *   2. Write seam — `setModel` / `setEffort` / `setFast`, each dispatched to the
 *      engine's OWN per-session setter through the executor seam, a LIVE change with
 *      NO respawn.
 *
 * The setters mutate GLOBAL engine state (`setMainLoopModelOverride`,
 * `setSessionProvider`) and per-session app-state (`store.setState`). Because the
 * sidecar is one process per session (N-process, LOCKED), the "global" overrides
 * are correctly session-scoped. The executor is behind a seam (like
 * workers domain): the real one wires the engine functions; tests inject a fake
 * so the domain round-trip is proven without mutating real process globals.
 *
 * Read-only snapshot is secretGuard-clean by construction: model ids / effort
 * levels / booleans only, never a token.
 */

import { persistentProfile, persistentSelection, persistentSettingsConflict } from '../../src/utils/persistentMode.js'
import { shouldEnableThinkingByDefault } from '../../src/utils/thinking.js'
import { effortOptionsForSelection } from './effortOptions.js'
export { effortOptionsForSelection } from './effortOptions.js'

import {
  getMainLoopModelOverride,
  getSdkBetas,
  getSessionId,
  getTotalInputTokens,
  isProviderSwitchLocked,
  setMainLoopModelOverride,
  setProviderSwitchLocked,
  setSessionProvider,
} from '../../src/bootstrap/state.js'
import { applyFastMode } from '../../src/commands/fast/fast.js'
import { executeEffort } from '../../src/commands/effort/effort.js'
import { currentProviderFamily, type ModelMemory } from './modelMemory.js'
import type { ProviderFamily } from '../shared/newChatFallback.js'
import type { AppSessionEvent } from '../../src/app-runtime/sessionEvents.js'
import { getCacheControl } from '../../src/services/api/claude.js'
import { mapClaudeModelToCodex } from '../../src/services/api/codex-fetch-adapter.js'
import type { AppState } from '../../src/state/AppStateStore.js'
import type { Store } from '../../src/state/store.js'
import type { Message } from '../../src/types/message.js'
import {
  findLastCompactBoundaryIndex,
  isCompactBoundaryMessage,
  SYNTHETIC_MODEL,
} from '../../src/utils/messages.js'
import {
  convertEffortValueToLevel,
  getEffortEnvOverride,
  getSupportedEffortLevels,
  isEffortLevel,
  modelSupportsEffort,
  reconcileEffortForModel,
  resolveAppliedEffort,
} from '../../src/utils/effort.js'
import {
  getFastModeUnavailableReason,
  isFastModeAvailable,
  isFastModeSupportedByModel,
} from '../../src/utils/fastMode.js'
import { getContextWindowForModel } from '../../src/utils/context.js'
import {
  WARNING_THRESHOLD_BUFFER_TOKENS,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  isAutoCompactEnabled,
} from '../../src/services/compact/autoCompact.js'
import {
  getDefaultCodexModel,
  getMainLoopModel,
  getMarketingNameForModel,
  getRuntimeMainLoopModel,
  getUserSpecifiedModelSetting,
  normalizeModelStringForAPI,
  remapRetiredGptModel,
} from '../../src/utils/model/model.js'
import { hasPersistentEffortRung } from '../../src/utils/model/configs.js'
import {
  getModelOptions,
  optionCoversModelSetting,
} from '../../src/utils/model/modelOptions.js'
import {
  getAPIProvider,
  getConfiguredAnthropicProvider,
  persistStartupProviderPreference,
  isFirstPartyAnthropicBaseUrl,
  resolveModelSelectionProvider,
  resolveRequestProvider,
  type APIProvider,
} from '../../src/utils/model/providers.js'
import type {
  RunControlModelOption,
  RunControlsSnapshot,
} from '../shared/protocol.js'
import {
  ANTHROPIC_CACHE_1H_MS,
  ANTHROPIC_CACHE_5M_MS,
  estimatePromptCacheExpiry,
  isCacheExpiryTimestamp,
} from '../shared/promptCacheEstimate.js'

/** The redacted outcome of a run-control write (no transport, no secret). */
export type RunControlSetResult = {
  ok: boolean
  message: string
  /** Whether the write actually moved a run-control field (drives snapshot re-broadcast). */
  changed: boolean
}

/**
 * The engine run-control ops, behind a seam (P4-24c). The real implementation
 * wires the engine's OWN `/model`, `/effort`, and `/fast` write logic; tests inject
 * a fake so a headless round-trip proves the wiring without mutating the real
 * process globals (mirrors the worker domain's executor seam).
 */
export type RunControlExecutor = {
  /** Set this session's main-loop model (the `/model` write, session-scoped). */
  setModel(model: string | null): void
  /** Apply the `/effort` write and optionally leave Persistent in the same store update. */
  setEffort(effort: string, exitPersistent: boolean): string
  /** Toggle this session's fast mode (the `/fast` write). */
  setFast(active: boolean): void
  /** Activate the provider chosen by first-run sign-in and its provider-local default. */
  activateProvider?(provider: 'anthropic' | 'openai'): void
}

/** The desktop composer advertises Fast only for the OpenAI/GPT route. The
 * engine's shared predicate also knows about Anthropic Fast mode for the CLI;
 * keep that broader engine capability out of this desktop control seam. */
function isDesktopFastModeSupportedByModel(model: string | null): boolean {
  return (
    resolveModelSelectionProvider(model) === 'openai' &&
    isFastModeSupportedByModel(model)
  )
}

export function createRealRunControlExecutor(
  store: Store<AppState>,
  memory?: ModelMemory,
): RunControlExecutor {
  // Mirror `onChangeAppState.ts:104-112` (the `/model` write's global sync). The
  // engine reads `getMainLoopModel()` (→ `getMainLoopModelOverride()`) per turn
  // (`QueryEngine.ts:283`), and the sidecar store has NO `onChangeAppState` wired,
  // so the override MUST be set HERE for the change to take effect (not just
  // display). `setSessionProvider` keeps provider routing consistent (gpt-* →
  // openai). Both are in-memory + session-scoped (N-process, LOCKED); the domain
  // separately saves a user's pick as the starting model for later chats.
  function applyModelOverride(model: string | null): void {
    setSessionProvider(resolveModelSelectionProvider(model))
    setMainLoopModelOverride(model)
  }
  /** Levels chosen in this chat, which outrank what later chats start on. */
  const chosenHere = new Map<string, AppState['effortValue'] | 'auto'>()
  /** A model returns at the effort last chosen for it, else keeps what fits. */
  function effortFor(current: AppState['effortValue']): AppState['effortValue'] {
    const model = getMainLoopModel()
    const remembered = chosenHere.get(model) ?? memory?.readEffort(model)
    return remembered === 'auto' ? undefined : reconcileEffortForModel(model, remembered ?? current)
  }
  return {
    setModel(model) {
      applyModelOverride(model)
      store.setState(prev => {
        // Mirror the `/model` picker's fast reconciliation (`model.tsx:79-90`): a
        // model that cannot run fast turns fast OFF rather than leaving a stale ⚡.
        const fastOff =
          prev.fastMode && !isDesktopFastModeSupportedByModel(model)
        return {
          ...prev,
          mainLoopModel: model,
          mainLoopModelForSession: null,
          ...(persistentProfile(getAPIProvider(), getMainLoopModel()) ? {} : { persistentMode: false }),
          effortValue: effortFor(prev.effortValue),
          ...(fastOff ? { fastMode: false } : {}),
        }
      })
    },
    setEffort(effort, exitPersistent) {
      // The engine's own `/effort` write: validates the level (or auto/unset),
      // persists via `setEffortValue`/`toPersistableEffort`, and returns the outcome
      // message + the value to reflect. QueryEngine reads `appState.effortValue` per
      // request (`query.ts:744`), so applying it to the store takes effect live.
      // With memory the level belongs to this model alone, so a quick low-effort
      // chat on one model cannot lower every other model's next chat.
      const model = getMainLoopModel()
      const result = executeEffort(effort, model, memory === undefined)
      if (!result.effortUpdate) throw new Error(result.message)
      const value = result.effortUpdate.value
      if (memory) chosenHere.set(model, value ?? 'auto')
      store.setState(prev => ({
        ...prev,
        effortValue: value,
        ...(exitPersistent ? { persistentMode: false } : {}),
      }))
      return result.message
    },
    setFast(active) {
      const before = store.getState().mainLoopModel
      // The engine's own fast-mode switch (`fast.tsx:15`): clears the cooldown and,
      // when enabling on a non-fast model, switches to a fast-capable one.
      applyFastMode(active, store.setState)
      const after = store.getState().mainLoopModel
      // `applyFastMode` may switch the model (`fast.tsx:22-26`); sync the override so
      // that switch actually takes effect (no `onChangeAppState` in the sidecar).
      if (after !== before && typeof after === 'string') {
        applyModelOverride(after)
      }
    },
    activateProvider(provider) {
      const route =
        provider === 'openai' ? 'openai' : getConfiguredAnthropicProvider()
      const model = provider === 'openai' ? getDefaultCodexModel() : null
      setSessionProvider(route)
      setMainLoopModelOverride(model)
      persistStartupProviderPreference(route)
      store.setState(prev => ({
        ...prev,
        mainLoopModel: model,
        mainLoopModelForSession: null,
        fastMode: false,
        effortValue: effortFor(prev.effortValue),
      }))
    },
  }
}

export type SidecarRunControlsDomain = {
  /** The live run-controls snapshot (current values + real options + availability). */
  getSnapshot(): RunControlsSnapshot
  /** Set the model through the engine's own setter; report whether a field moved. */
  setModel(model: string | null): RunControlSetResult
  /** Set the reasoning effort through the engine's own `/effort` write. */
  setEffort(effort: string): RunControlSetResult
  setPersistent(active: boolean): RunControlSetResult
  /** Toggle fast mode through the engine's own `/fast` write. */
  setFast(active: boolean): RunControlSetResult
  /** The option to land on when an account pick moves this chat to a provider. */
  modelForProvider?(provider: ProviderFamily): string | undefined
  /** Lock provider-family changes as soon as the first turn is accepted. */
  lockProviderSwitches(): boolean
  /** Activate the provider explicitly chosen by first-run authentication. */
  activateProvider(provider: 'anthropic' | 'openai'): RunControlSetResult
  /** Engine-originated API messages only; not a renderer write capability. */
  observeSessionEvent?(event: AppSessionEvent): void
  /** A different account or compacted prefix cannot reuse the old estimate. */
  clearCacheEstimate?(): void
  /**
   * Fires on controls or observed API activity, not ordinary token deltas.
   */
  subscribe(listener: () => void): () => void
}

export function createSidecarRunControlsDomain(
  store: Store<AppState>,
  options: {
    executor?: RunControlExecutor
    buildSnapshot?: (state: AppState) => RunControlsSnapshot
    codeModeAvailable?: boolean
    providerSwitchLocked?: boolean
    /** Saves composer picks for later chats. Absent means nothing is saved. */
    memory?: ModelMemory
    initialMessages?: readonly Message[]
    initialCacheObservation?: { model: string; expiresAt: number } | null
    now?: () => number
  } = {},
): SidecarRunControlsDomain {
  const executor = options.executor ?? createRealRunControlExecutor(store, options.memory)
  const buildSnapshot = options.buildSnapshot ?? buildRunControlsSnapshot
  const now = options.now ?? Date.now
  let providerSwitchLocked =
    options.providerSwitchLocked === true ||
    isProviderSwitchLocked() ||
    getTotalInputTokens() > 0
  if (providerSwitchLocked) setProviderSwitchLocked(true)
  const listeners = new Set<() => void>()
  let unsubscribeStore: (() => void) | null = null
  let cacheObservation: { model: string; expiresAt: number } | null = null
  let streamObservation: {
    model: string
    usage: Record<string, unknown>
    invalidated: boolean
  } | null = null

  function foldStreamUsage(part: unknown): void {
    if (!streamObservation || !part || typeof part !== 'object') return
    for (const key of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
      const value = (part as Record<string, unknown>)[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        streamObservation.usage[key] = value
      }
    }
    const creation = (part as Record<string, unknown>).cache_creation
    if (creation && typeof creation === 'object') {
      const prior = streamObservation.usage.cache_creation
      const ttlUsage: Record<string, number> = prior && typeof prior === 'object'
        ? { ...prior as Record<string, number> } : {}
      for (const key of ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']) {
        const value = (creation as Record<string, unknown>)[key]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ttlUsage[key] = value
      }
      if (Object.keys(ttlUsage).length > 0) streamObservation.usage.cache_creation = ttlUsage
    }
  }

  function requestModel(model: string | null): string | null {
    if (!model) return null
    return safe(() => {
      const permissionMode = store.getState().toolPermissionContext.mode
      // opusplan also depends on query-loop token estimates unavailable here.
      if (permissionMode === 'plan' && getUserSpecifiedModelSetting() === 'opusplan') return null
      const runtimeModel = getRuntimeMainLoopModel({ permissionMode, mainLoopModel: model })
      return resolveRequestProvider(runtimeModel) === 'openai'
        ? mapClaudeModelToCodex(runtimeModel)
        : normalizeModelStringForAPI(runtimeModel)
    }, null)
  }

  function supportedCacheRoute(model: string | null): boolean {
    return model !== null &&
      (resolveRequestProvider(model) !== 'firstParty' || isFirstPartyAnthropicBaseUrl())
  }

  function observeResponse(model: string | undefined, atMs: number, usage: unknown, live: boolean, terminal = false): boolean {
    const current = buildSnapshot(store.getState()).model.current
    if (!model || typeof model !== 'string' || model === SYNTHETIC_MODEL) return false
    if (requestModel(current) !== normalizeModelStringForAPI(model)) {
      const changed = cacheObservation !== null
      cacheObservation = null
      return changed
    }
    const provider = resolveRequestProvider(current)
    if (!supportedCacheRoute(current)) return false
    const ttl = live && provider !== 'openai'
      ? safe(() => getCacheControl({ querySource: 'sdk' }).ttl === '1h'
        ? ANTHROPIC_CACHE_1H_MS : ANTHROPIC_CACHE_5M_MS, undefined)
      : undefined
    const expiresAt = estimatePromptCacheExpiry(model, atMs, usage, ttl)
    if (expiresAt === null) {
      if (!terminal) return false
      const changed = cacheObservation !== null
      cacheObservation = null
      return changed
    }
    const observedModel = normalizeModelStringForAPI(model)
    if (cacheObservation?.model === observedModel && cacheObservation.expiresAt === expiresAt) return false
    cacheObservation = { model: observedModel, expiresAt }
    return true
  }

  const initial = [...(options.initialMessages ?? [])]
  let historyFloor = findLastCompactBoundaryIndex(initial)
  const boundary = initial[historyFloor]
  if (boundary && isCompactBoundaryMessage(boundary)) {
    // Preserved messages retain old usage and cannot warm a compacted prefix.
    const tailUuid = boundary.compactMetadata?.preservedSegment?.tailUuid
    if (tailUuid) {
      for (let i = initial.length - 1; i > historyFloor; i--) {
        if (initial[i]?.uuid === tailUuid) { historyFloor = i; break }
      }
    }
  }
  // A canonical reader's explicit unknown includes settings/route invalidation.
  // Initial messages omit those records and must not override that decision.
  for (let i = initial.length - 1; options.initialCacheObservation !== null && i > historyFloor; i--) {
    const message = initial[i]
    if (message?.type !== 'assistant' || message.isApiErrorMessage ||
      message.isInternalNoResponseSentinel || message.message.model === SYNTHETIC_MODEL) continue
    const atMs = Date.parse(message.timestamp ?? '')
    if (Number.isFinite(atMs) && atMs >= 0 && atMs <= now() &&
      new Date(atMs).toISOString() === message.timestamp) {
      observeResponse(message.message.model, atMs, message.message.usage, false)
    }
    break
  }
  const cached = options.initialCacheObservation
  if (!cacheObservation && cached && isCacheExpiryTimestamp(cached.expiresAt) &&
    supportedCacheRoute(buildSnapshot(store.getState()).model.current) &&
    requestModel(buildSnapshot(store.getState()).model.current) === normalizeModelStringForAPI(cached.model)) {
    cacheObservation = { model: normalizeModelStringForAPI(cached.model), expiresAt: cached.expiresAt }
  }

  function clearCacheEstimate(): void {
    // Assistant blocks precede final usage. Keep the invalidated request marked
    // until its stop or the next start so a late block cannot renew its estimate.
    if (streamObservation) streamObservation.invalidated = true
    if (!cacheObservation) return
    cacheObservation = null
    for (const listener of listeners) listener()
  }

  function codeModeStatus(state: AppState): RunControlsSnapshot['codeMode'] {
    if (options.codeModeAvailable === undefined) return undefined
    if (!options.codeModeAvailable) return 'unavailable'
    const preference = state.codeModePreference
    if (preference?.sessionId !== getSessionId()) return 'unknown'
    if (preference.saveFailed) return 'save-failed'
    return preference.enabled ? 'on' : 'off'
  }

  function snapshot(): RunControlsSnapshot {
    const state = store.getState()
    const built = buildSnapshot(state)
    const codeMode = codeModeStatus(state)
    const cacheExpiresAt = cacheObservation && supportedCacheRoute(built.model.current) &&
      requestModel(built.model.current) === cacheObservation.model
      ? cacheObservation.expiresAt : null
    return {
      ...built,
      ...(codeMode !== undefined ? { codeMode } : {}),
      cacheExpiresAt,
      cacheExpired: cacheExpiresAt === null ? null : now() >= cacheExpiresAt,
      model: {
        ...built.model,
        providerSwitchLocked:
          providerSwitchLocked || built.model.providerSwitchLocked,
      },
    }
  }

  /**
   * Save a pick for later chats. Only what is chosen before the first message
   * counts: once a chat is under way a change is about that conversation, and
   * resumed, scheduled and agent-created chats are always under way.
   */
  function remember(result: RunControlSetResult, save: (memory: ModelMemory) => void): RunControlSetResult {
    if (!result.ok || !options.memory || snapshot().model.providerSwitchLocked) return result
    try {
      save(options.memory)
      return result
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      process.stderr.write(`[sidecar] choice was not saved for new chats: ${reason}\n`)
      return { ...result, message: `${result.message} It could not be saved for new chats.` }
    }
  }

  function runWrite(
    run: () => void,
    okMessage: string,
    failPrefix: string,
  ): RunControlSetResult {
    const before = runControlSignature(store.getState())
    try {
      run()
    } catch (error) {
      return {
        ok: false,
        message: `${failPrefix}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        changed: false,
      }
    }
    const changed = runControlSignature(store.getState()) !== before
    return { ok: true, message: okMessage, changed }
  }

  return {
    getSnapshot() {
      return snapshot()
    },
    clearCacheEstimate,
    observeSessionEvent(event) {
      if (event.type !== 'message') return
      const message = event.message
      if ('parent_tool_use_id' in message && message.parent_tool_use_id != null) return
      if (message.type === 'stream_event') {
        const part = message.event
        if (!part || typeof part !== 'object' || Array.isArray(part)) return
        const frame = part as Record<string, unknown>
        if (frame.type === 'message_start') {
          streamObservation = null
          const start = frame.message
          if (!start || typeof start !== 'object' || Array.isArray(start)) return
          const body = start as Record<string, unknown>
          streamObservation = typeof body.model === 'string'
            ? { model: body.model, usage: {}, invalidated: false } : null
          foldStreamUsage(body.usage)
        } else if (frame.type === 'message_delta') {
          foldStreamUsage(frame.usage)
          const delta = frame.delta
          if (delta && typeof delta === 'object' && 'stop_reason' in delta &&
            typeof delta.stop_reason === 'string' && streamObservation && !streamObservation.invalidated &&
            observeResponse(streamObservation.model, now(), streamObservation.usage, true, true)) {
            for (const listener of listeners) listener()
          }
        } else if (frame.type === 'message_stop') {
          if (streamObservation && !streamObservation.invalidated &&
            observeResponse(streamObservation.model, now(), streamObservation.usage, true, true)) {
            for (const listener of listeners) listener()
          }
          streamObservation = null
        }
      } else if (message.type === 'system' && message.subtype === 'compact_boundary') {
        clearCacheEstimate()
      } else if (message.type === 'assistant' &&
        !streamObservation?.invalidated &&
        observeResponse(message.message.model, now(), message.message.usage, true, streamObservation === null)) {
        for (const listener of listeners) listener()
      }
    },
    setModel(model) {
      model = model === null ? null : remapRetiredGptModel(model)
      const currentSnapshot = snapshot()
      if (
        currentSnapshot.model.providerSwitchLocked &&
        (currentSnapshot.model.provider === 'openai') !==
          (resolveModelSelectionProvider(model) === 'openai')
      ) {
        return {
          ok: false,
          message:
            'Provider cannot be changed after the first turn. Start a new session to switch providers.',
          changed: false,
        }
      }
      const supported =
        model === currentSnapshot.model.current ||
        currentSnapshot.model.options.some(option => option.value === model)
      if (!supported) {
        return {
          ok: false,
          message: `Unsupported model: ${model}.`,
          changed: false,
        }
      }
      return remember(runWrite(
        () => executor.setModel(model),
        model === null ? 'Model set to provider default.' : `Model set to ${model}.`,
        'Could not set model',
      ), memory => memory.saveModel(model, currentProviderFamily()))
    },
    modelForProvider(provider) {
      const offered = snapshot().model.options.filter(option =>
        option.value !== null && (option.provider === 'openai') === (provider === 'openai'))
      const last = options.memory?.lastModel(provider)
      // A Claude model is spelled differently in GPT and Claude chats.
      const match = last == null ? undefined
        : offered.find(option => optionCoversModelSetting(option.value, last))
      return (match ?? offered[0])?.value ?? undefined
    },
    setPersistent(active) {
      const mode = snapshot().persistent
      if (!mode || mode.unavailableReason) {
        return { ok: false, changed: false, message: mode?.unavailableReason ?? 'Persistent mode is unavailable for this model.' }
      }
      return runWrite(
        () => store.setState(prev => ({ ...prev, persistentMode: active })),
        active ? 'Persistent mode enabled for new messages.' : 'Persistent mode disabled for new messages.',
        'Could not change Persistent mode',
      )
    },
    setEffort(effort) {
      const currentSnapshot = snapshot()
      const exitPersistent = currentSnapshot.persistent?.active === true
      if (exitPersistent && currentSnapshot.persistent?.unavailableReason) {
        return { ok: false, changed: false, message: currentSnapshot.persistent.unavailableReason }
      }
      if (exitPersistent && (
        !hasPersistentEffortRung(currentSnapshot.model.current) ||
        effort === 'auto' || effort === 'unset'
      )) {
        return { ok: false, changed: false, message: 'Turn off Persistent mode to change reasoning effort.' }
      }
      const supported =
        currentSnapshot.effort.options.includes(effort) ||
        (!exitPersistent && (
          effort === 'auto' || effort === 'unset' || effort === currentSnapshot.effort.current
        ))
      if (!supported) {
        return {
          ok: false,
          message: `Unsupported effort: ${effort}.`,
          changed: false,
        }
      }
      // Capture the engine's outcome message after membership validation against
      // the same engine-owned effort options exposed by the live snapshot.
      let message = effort === 'auto' || effort === 'unset'
        ? 'Effort set to auto.'
        : `Effort set to ${effort}.`
      const result = runWrite(
        () => {
          message = executor.setEffort(effort, exitPersistent)
        },
        message,
        'Could not set effort',
      )
      return remember(result.ok ? { ...result, message } : result, memory => {
        const level = String(store.getState().effortValue)
        memory.saveEffort(getMainLoopModel(), isEffortLevel(level) ? level : undefined)
      })
    },
    setFast(active) {
      const currentSnapshot = snapshot()
      if (active && !currentSnapshot.fast.supportedByModel) {
        return {
          ok: false,
          message: 'Fast mode is not supported by the current model.',
          changed: false,
        }
      }
      if (active && !currentSnapshot.fast.available) {
        return {
          ok: false,
          message:
            currentSnapshot.fast.unavailableReason ??
            'Fast mode is unavailable for this account.',
          changed: false,
        }
      }
      return runWrite(
        () => executor.setFast(active),
        active ? 'Fast mode on.' : 'Fast mode off.',
        'Could not toggle fast mode',
      )
    },
    activateProvider(provider) {
      const currentSnapshot = snapshot()
      const crossing =
        (currentSnapshot.model.provider === 'openai') !==
        (provider === 'openai')
      if (currentSnapshot.model.providerSwitchLocked && crossing) {
        return {
          ok: false,
          message:
            'Provider cannot be changed after the first turn. Start a new session to switch providers.',
          changed: false,
        }
      }
      return runWrite(
        () => {
          if (!executor.activateProvider) {
            throw new Error('Provider activation is unavailable.')
          }
          executor.activateProvider(provider)
        },
        `Provider set to ${provider === 'openai' ? 'Codex' : 'Anthropic'}.`,
        'Could not activate provider',
      )
    },
    lockProviderSwitches() {
      if (providerSwitchLocked) return false
      providerSwitchLocked = true
      setProviderSwitchLocked(true)
      for (const listener of listeners) listener()
      return true
    },
    subscribe(listener) {
      listeners.add(listener)
      if (!unsubscribeStore) {
        let prev = runControlSignature(store.getState())
        let prevCodeMode = codeModeStatus(store.getState())
        unsubscribeStore = store.subscribe(() => {
          const state = store.getState()
          const next = runControlSignature(state)
          const nextCodeMode = codeModeStatus(state)
          const runControlsChanged = next !== prev
          if (runControlsChanged) {
            prev = next
            cacheObservation = null
            if (streamObservation) streamObservation.invalidated = true
          }
          if (runControlsChanged || nextCodeMode !== prevCodeMode) {
            prevCodeMode = nextCodeMode
            for (const subscribed of listeners) subscribed()
          }
        })
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          unsubscribeStore?.()
          unsubscribeStore = null
        }
      }
    },
  }
}

/**
 * A cheap signature over ONLY the run-control-relevant app-state fields, so the
 * store subscription re-broadcasts on a real model/effort/fast change and stays
 * silent through the flood of per-token store mutations during a turn.
 */
function runControlSignature(state: AppState): string {
  return JSON.stringify([
    state.mainLoopModel ?? null,
    state.mainLoopModelForSession ?? null,
    state.effortValue ?? null,
    state.persistentMode ?? false,
    state.fastMode ?? false,
    state.toolPermissionContext.mode,
    state.authVersion,
  ])
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/**
 * Pure snapshot builder over the live app-state + the engine's OWN model/effort/
 * fast helpers. Throw-free (display = degrade gracefully): any engine read that
 * fails degrades that slice to a safe default rather than crashing the snapshot.
 */
export function buildRunControlsSnapshot(state: AppState): RunControlsSnapshot {
  // Resolved model (the SAME resolver QueryEngine uses); after a `model.set` the
  // override is live so this reflects the change. The saved setting drives option
  // highlighting, once aligned to the option that offers the same model.
  const current = safe(() => getMainLoopModel(), null)
  const savedSelection = safe(() => getMainLoopModelOverride() ?? null, null)

  const options: RunControlModelOption[] = safe(
    () => getModelOptions(state.fastMode ?? false),
    [],
  )
    .map(option => ({
      value: option.value,
      label: option.label,
      provider: toRunControlProvider(
        resolveModelSelectionProvider(option.value),
      ),
      effortOptions: effortOptionsForSelection(option.value),
    }))

  const selected = safe(
    () => alignSelectionWithOptions(savedSelection, options),
    savedSelection,
  )

  // The two display facts about `current` that only the engine can answer. Both
  // are resolved from the SAME functions the rest of cat-code uses — the picker
  // labels come from `getMarketingNameForModel` via `getModelOptions`, and the
  // live gauge's denominator comes from `getContextWindowForModel` via the cost
  // tracker (`src/cost-tracker.ts:107`) — so the composer never grows a second
  // name table or window table of its own (§10).
  const currentLabel = current
    ? safe(() => getMarketingNameForModel(current) ?? null, null)
    : null
  const contextWindow = current ? readContextWindow(current) : null

  const effortSupported = current
    ? safe(() => modelSupportsEffort(current), false)
    : false
  const effortOptions =
    current && effortSupported
      ? safe(() => [...getSupportedEffortLevels(current)], [])
      : []
  const selectedEffort =
    state.effortValue == null ? null : String(state.effortValue)
  const appliedEffort =
    current && effortSupported
      ? safe(
          () => {
            const resolved = resolveAppliedEffort(current, state.effortValue)
            return resolved === undefined
              ? null
              : convertEffortValueToLevel(resolved)
          },
          null,
        )
      : null

  const fastActive = state.fastMode ?? false
  const fastSupportedByModel = safe(
    () =>
      isDesktopFastModeSupportedByModel(current ?? state.mainLoopModel ?? null),
    false,
  )
  const fastAvailable = safe(() => isFastModeAvailable(), false)
  const fastUnavailableReason = fastAvailable
    ? null
    : safe(() => getFastModeUnavailableReason(), null)

  const provider = safe(getAPIProvider, 'firstParty' as const)
  const supportsPersistent = current && persistentProfile(provider, current)
  const override = getEffortEnvOverride()
  const settingsConflict = supportsPersistent && (persistentSettingsConflict() || !shouldEnableThinkingByDefault())
  const persistent = supportsPersistent ? {
    active: !settingsConflict && persistentSelection(state.persistentMode),
    ...(settingsConflict ? { unavailableReason: 'Current thinking or effort settings prevent Persistent mode.' }
      : override !== undefined ? { unavailableReason: 'Reasoning effort is set by the environment.' } : {}),
  } : undefined

  return {
    ...(persistent ? { persistent } : {}),
    // No observation yet; the domain layers the live/history estimate on top.
    cacheExpired: null,
    model: {
      current,
      currentLabel,
      contextWindow,
      selected,
      provider: toRunControlProvider(safe(() => getAPIProvider(), 'firstParty')),
      providerSwitchLocked: safe(
        () => isProviderSwitchLocked() || getTotalInputTokens() > 0,
        false,
      ),
      options,
    },
    effort: {
      current: appliedEffort,
      selected: selectedEffort,
      supported: effortSupported,
      options: effortOptions,
    },
    fast: {
      active: fastActive,
      supportedByModel: fastSupportedByModel,
      available: fastAvailable,
      unavailableReason: fastUnavailableReason,
    },
    autoCompact: readAutoCompact(current),
  }
}

/** Engine capacity thresholds for the usage panel. Keep the legacy warning
 * field on the wire even though the rail no longer renders a separate glyph. */
function readAutoCompact(model: string | null): RunControlsSnapshot['autoCompact'] {
  const enabled = safe(() => isAutoCompactEnabled(), false)
  if (!model) return { enabled, threshold: null, warningThreshold: null }

  // The engine picks the auto-compact threshold only while auto-compact is on;
  // with it off the percentage runs against the effective window instead
  // (`autoCompact.ts:257-259`). Mirror that choice here, not in the renderer.
  const threshold = positive(
    safe(
      () =>
        enabled
          ? getAutoCompactThreshold(model)
          : getEffectiveContextWindowSize(model),
      null,
    ),
  )
  return {
    enabled,
    threshold,
    warningThreshold:
      threshold == null ? null : threshold - WARNING_THRESHOLD_BUFFER_TOKENS,
  }
}

function positive(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null
}

/**
 * The effective window `model` runs with, or null. This matches the engine's
 * compaction denominator, including its reserved-summary allowance and optional
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` cap. Guarded like the backfill worker's
 * resolver (`transcriptRunFacts.ts`): a nonsense answer costs the gauge its
 * exact denominator (the renderer keeps its default), never the whole snapshot.
 */
function readContextWindow(model: string): number | null {
  const window = safe(() => getEffectiveContextWindowSize(model), null)
  return typeof window === 'number' && Number.isFinite(window) && window > 0
    ? window
    : null
}

/**
 * The renderer highlights the picker row by plain string equality, so a saved
 * setting the engine offers under a different string (settings hold the
 * canonical `claude-sonnet-5`; the first-party picker offers the alias
 * `sonnet`) would highlight NO row at all. Resolve the saved setting onto the
 * option that means the same model HERE: model resolution is engine knowledge
 * and never belongs in the renderer.
 */
function alignSelectionWithOptions(
  selection: string | null,
  options: RunControlModelOption[],
): string | null {
  if (selection === null) return null
  if (options.some(option => option.value === selection)) return selection
  const match = options.find(option =>
    optionCoversModelSetting(option.value, selection),
  )
  return match ? match.value : selection
}

function toRunControlProvider(provider: APIProvider): RunControlsSnapshot['model']['provider'] {
  return provider === 'firstParty' ? 'anthropic' : provider
}
