import type { SettingsSnapshot } from '../../shared/protocol.js'
import type { EditableSettingSource } from '../../shared/settingsEditable.js'
import type { ProviderFamily, UnusableProviders } from '../../shared/newChatFallback.js'
import { ProviderLogo } from './ProviderLogo.js'
import type { SettingWriteInput } from './SettingsEditors.js'
import { ManagedBadge } from './SettingsField.js'
import { selectModelSettings, type ModelChoice } from './modelSettingsModel.js'
import { settingsRowNote } from './settingsScope.js'
import './modelSettings.css'

const PROVIDER_NAME: Record<ProviderFamily, string> = { openai: 'Codex', anthropic: 'Claude' }

/** The model new chats start on: one choice, grouped by the account that serves it. */
export function ModelSettings({ snapshot, layer, onWrite, pending, unusableProviders = {} }: {
  snapshot: SettingsSnapshot | null
  layer: EditableSettingSource
  onWrite: (input: SettingWriteInput) => void
  pending: boolean
  unusableProviders?: UnusableProviders
}) {
  const { row, groups, automatic, selected } = selectModelSettings(snapshot, layer, unusableProviders)
  const note = settingsRowNote(row)
  const managed = row.annotation.kind === 'enforced'
  const choice = (option: ModelChoice) => (
    <label className="model-choice" key={option.value ?? 'automatic'}>
      <input
        checked={selected === option.value}
        disabled={row.writeTarget === null}
        name="starting-model"
        onChange={() => {
          // Disabling the list while saving would drop keyboard focus out of it.
          if (row.writeTarget && !pending) onWrite({ source: row.writeTarget, key: 'model', value: option.value })
        }}
        type="radio"
      />
      <span className="model-choice-name">{option.label}</span>
      <span className="model-choice-detail">{option.detail}</span>
    </label>
  )
  return (
    <div aria-label="Starting model" className="model-settings" data-setting-key="model" role="radiogroup" tabIndex={-1}>
      {managed || note ? (
        <p className="model-settings-note">{managed ? <ManagedBadge /> : null} {note}</p>
      ) : null}
      {choice(automatic)}
      {groups.map(group => (
        <section aria-label={PROVIDER_NAME[group.provider]} key={group.provider}>
          <h3>
            <ProviderLogo provider={group.provider} />
            {PROVIDER_NAME[group.provider]}
            {group.status ? <span>{group.status}</span> : null}
          </h3>
          {group.choices.map(choice)}
        </section>
      ))}
      <p className="model-settings-note">
        {layer === 'userSettings' ? 'Picking a model in a chat changes this choice too. ' : null}
        Each model remembers its own reasoning effort, set from the model menu in a chat.
      </p>
    </div>
  )
}
