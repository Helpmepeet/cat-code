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
export function ModelSettings({ snapshot, layer, onWrite, pendingKeys, unusableProviders = {} }: {
  snapshot: SettingsSnapshot | null
  layer: EditableSettingSource
  onWrite: (input: SettingWriteInput) => void
  pendingKeys: readonly string[]
  unusableProviders?: UnusableProviders
}) {
  const { row, groups, automatic, selected } = selectModelSettings(snapshot, layer, unusableProviders)
  const note = settingsRowNote(row)
  const pending = pendingKeys.includes('model')
  const managed = row.annotation.kind === 'enforced'
  const choice = (option: ModelChoice) => (
    <div className="model-choice" key={option.value ?? 'automatic'}>
      <label>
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
      {option.effort ? (
        <select
          aria-label={`${option.label} reasoning effort`}
          disabled={pendingKeys.includes('modelEffort')}
          onChange={event => onWrite({ source: 'userSettings', key: 'modelEffort', value: event.target.value })}
          title="Reasoning effort for new chats"
          value={option.effort.value}
        >
          {option.effort.options.map(level => <option key={level.value} value={level.value}>{level.label}</option>)}
        </select>
      ) : null}
    </div>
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
            <ProviderLogo className={group.provider === 'anthropic' ? 'text-provider-claude' : 'text-provider-openai'} provider={group.provider} />
            {PROVIDER_NAME[group.provider]}
            {group.status ? <span className="model-group-status">{group.status}</span> : null}
            {group.choices.some(option => option.effort) ? <span className="model-group-effort">Effort</span> : null}
          </h3>
          {group.choices.map(choice)}
        </section>
      ))}
      {layer === 'userSettings' ? (
        <p className="model-settings-note">
          The model and effort you pick before a chat’s first message are saved here too.
        </p>
      ) : null}
    </div>
  )
}
