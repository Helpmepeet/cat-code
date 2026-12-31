import type { ProviderFamily, ProviderUnusableReason, UnusableProviders } from '../../shared/newChatFallback.js'
import type { SettingsSnapshot } from '../../shared/protocol.js'
import { SETTINGS_ENGINE_DEFAULT, type EditableSettingSource } from '../../shared/settingsEditable.js'
import { selectSettingsRow, type SettingsRowModel } from './settingsScope.js'
import { selectAvailableOptions } from './settingsState.js'

export type ModelChoice = {
  /** null removes this scope's choice. */
  value: string | null
  label: string
  detail: string
  /** The effort new chats on this model start at; absent when it takes none. */
  effort?: { value: string; options: readonly { value: string; label: string }[] }
}
export type ModelGroup = { provider: ProviderFamily; status: string | null; choices: ModelChoice[] }

const REASON: Record<ProviderUnusableReason, string> = {
  free_plan: 'Free plan',
  limit_reached: 'Usage limit reached',
  unavailable: 'No account ready',
}

/** Every option that is not a GPT model is served by the Claude side. */
const providerOf = (model: string): ProviderFamily => model.startsWith('gpt-') ? 'openai' : 'anthropic'

/** Engine descriptions open with the model's own name, which the row already shows. */
const withoutName = (label: string, description: string | undefined) =>
  description?.startsWith(`${label} · `) ? description.slice(label.length + 3) : description ?? ''

/** Effort options read "<model> <level>", and so does each model's saved value. */
function selectEffort(snapshot: SettingsSnapshot | null, model: string): Pick<ModelChoice, 'effort'> {
  const mine = (value: unknown): value is string => typeof value === 'string' && value.slice(0, value.lastIndexOf(' ')) === model
  const options = selectAvailableOptions(snapshot, 'modelEffort').filter(option => mine(option.value))
  const value = snapshot?.editableValues.find(entry => entry.key === 'modelEffort' && mine(entry.value))?.value
  return options.length > 0 && typeof value === 'string' ? { effort: { value, options } } : {}
}

export function selectModelSettings(
  snapshot: SettingsSnapshot | null,
  layer: EditableSettingSource,
  unusable: UnusableProviders,
): { row: SettingsRowModel; groups: ModelGroup[]; automatic: ModelChoice; selected: string | null | undefined } {
  const row = selectSettingsRow({ snapshot, key: 'model', layer })
  const options = selectAvailableOptions(snapshot, 'model')
  const labelOf = (value: string) => options.find(option => option.value === value)?.label ?? value
  const saved = row.read.kind === 'set' ? String(row.read.value) : null
  // A policy value is shown as chosen even though this scope does not set it.
  const own = row.definesHere || row.annotation.kind === 'enforced'
  const selected = row.read.kind === 'set' || row.read.kind === 'unset' ? own ? saved : null : undefined

  const choices: ModelChoice[] = options
    .filter(option => option.value !== SETTINGS_ENGINE_DEFAULT)
    .map(option => ({
      value: option.value,
      label: option.label,
      detail: withoutName(option.label, option.description),
      ...(layer === 'userSettings' ? selectEffort(snapshot, option.value) : {}),
    }))
  // A saved model that is no longer offered still has to show as the choice.
  if (selected && !choices.some(choice => choice.value === selected)) {
    choices.push({ value: selected, label: selected, detail: 'Saved in your settings file' })
  }

  const groups = (['openai', 'anthropic'] as const).flatMap((provider): ModelGroup[] => {
    const mine = choices.filter(choice => providerOf(choice.value!) === provider)
    if (mine.length === 0) return []
    const reason = unusable[provider]
    const other = provider === 'openai' ? 'anthropic' : 'openai'
    const status = !reason ? null : unusable[other]
      ? REASON[reason]
      : `${REASON[reason]}. New chats use ${other === 'openai' ? 'Codex' : 'Claude'} for now.`
    return [{ provider, status, choices: mine }]
  })
  const automatic: ModelChoice = layer === 'userSettings'
    ? { value: null, label: 'Automatic', detail: 'Cat Code picks the recommended model for your account' }
    : { value: null, label: 'Use my default', detail: !own && saved ? `Currently ${labelOf(saved)}` : 'No separate model for this project' }
  return { row, groups, automatic, selected }
}
