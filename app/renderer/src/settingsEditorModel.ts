import type {
  EditableSettingPane,
  EditableSettingSpec,
} from '../../shared/settingsEditable.js'
import { EDITABLE_SETTINGS } from '../../shared/settingsEditable.js'

const HIDDEN_KEYS: ReadonlySet<string> = new Set([
  'includeCoAuthoredBy',
  'spinnerTipsEnabled',
  'terminalTitleFromRename',
  // The app's chats never read this saved value; the model menu sets Fast mode.
  'fastMode',
  // Turning thinking off only worsens results; effort is the useful control.
  'alwaysThinkingEnabled',
  // Drawn beside each model by the Model page.
  'modelEffort',
])

export function settingsPaneSpecs(
  pane: EditableSettingPane,
): readonly EditableSettingSpec[] {
  return EDITABLE_SETTINGS.filter(
    spec => spec.pane === pane && !HIDDEN_KEYS.has(spec.key),
  )
}
