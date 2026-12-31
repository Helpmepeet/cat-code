import { setInitialMainLoopModel, setMainLoopModelOverride, setSessionProvider } from '../../src/bootstrap/state.js'
import { getGlobalConfig, saveGlobalConfig } from '../../src/utils/config.js'
import { isEffortLevel, type EffortLevel } from '../../src/utils/effort.js'
import { getCanonicalName, getDefaultCodexModel, remapFirstPartyClaudeSelection, remapRetiredGptModel, type ModelSetting } from '../../src/utils/model/model.js'
import { isModelAllowed } from '../../src/utils/model/modelAllowlist.js'
import { getAPIProvider, getConfiguredAnthropicProvider, persistStartupProviderPreference } from '../../src/utils/model/providers.js'
import { updateSettingsForSource } from '../../src/utils/settings/settings.js'
import type { ProviderFamily, UnusableProviders } from '../shared/newChatFallback.js'

/** What the composer remembers for the next new chat. */
export type ModelMemory = {
  /** undefined when nothing was picked for this model; 'auto' is a real pick. */
  readEffort(model: string): EffortLevel | 'auto' | undefined
  saveEffort(model: string, level: EffortLevel | undefined): { error: Error | null }
  /** undefined when nothing was picked; null is the provider's own default. */
  lastModel(provider: ProviderFamily): string | null | undefined
  saveModel(model: string | null, provider: ProviderFamily): void
}

export const currentProviderFamily = (): ProviderFamily =>
  getAPIProvider() === 'openai' ? 'openai' : 'anthropic'

export const modelMemory: ModelMemory = {
  readEffort(model) {
    const saved = getGlobalConfig().desktopModelMemory?.effortByModel?.[getCanonicalName(model)]
    return saved === 'auto' || (saved !== undefined && isEffortLevel(saved)) ? saved : undefined
  },
  saveEffort(model, level) {
    const key = getCanonicalName(model)
    const value = level ?? 'auto'
    saveGlobalConfig(current => ({
      ...current,
      desktopModelMemory: {
        ...current.desktopModelMemory,
        effortByModel: { ...current.desktopModelMemory?.effortByModel, [key]: value },
      },
    }))
    // saveGlobalConfig logs and swallows write failures, so read the result back.
    return { error: modelMemory.readEffort(model) === value ? null : new Error('the choice could not be saved') }
  },
  lastModel(provider) {
    const saved = getGlobalConfig().desktopModelMemory?.lastModel?.[provider]
    if (typeof saved !== 'string') return saved
    const model = provider === 'openai'
      ? remapRetiredGptModel(saved)
      : remapFirstPartyClaudeSelection(saved, getConfiguredAnthropicProvider())
    return isModelAllowed(model) ? model : undefined
  },
  saveModel(model, provider) {
    const { error } = updateSettingsForSource('userSettings', { model: model ?? undefined })
    if (error) throw error
    persistStartupProviderPreference(provider === 'openai' ? 'openai' : getConfiguredAnthropicProvider())
    saveGlobalConfig(current => ({
      ...current,
      desktopModelMemory: {
        ...current.desktopModelMemory,
        lastModel: { ...current.desktopModelMemory?.lastModel, [provider]: model },
      },
    }))
  },
}

/**
 * Move a new chat off a provider whose accounts cannot serve it. Runs after the
 * saved model has settled the session provider, and never changes what is saved,
 * so the saved model returns as soon as its account does.
 */
export function applyNewChatFallback(
  unusable: UnusableProviders,
  memory: Pick<ModelMemory, 'lastModel'> = modelMemory,
): { model: ModelSetting } | null {
  const provider = currentProviderFamily()
  const other: ProviderFamily = provider === 'openai' ? 'anthropic' : 'openai'
  if (!unusable[provider] || unusable[other]) return null
  const model = memory.lastModel(other) ?? (other === 'openai' ? getDefaultCodexModel() : null)
  setInitialMainLoopModel(model)
  setMainLoopModelOverride(model)
  setSessionProvider(other === 'openai' ? 'openai' : getConfiguredAnthropicProvider())
  return { model }
}
