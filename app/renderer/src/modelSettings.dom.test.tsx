import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import type { SettingsSnapshot } from '../../shared/protocol.js'
import { SETTINGS_ENGINE_DEFAULT, type EditableSettingSource } from '../../shared/settingsEditable.js'
import type { UnusableProviders } from '../../shared/newChatFallback.js'
import { createDomTestHarness, type DomTestHarness } from './domTestHarness.js'
import { ModelSettings } from './ModelSettings.js'
import type { SettingWriteInput } from './SettingsEditors.js'

let harness: DomTestHarness
beforeAll(async () => { harness = await createDomTestHarness() })
afterEach(() => harness.unmountAll())
afterAll(() => harness.teardown())

const snapshot = (saved: { value: string; source: EditableSettingSource | 'policySettings' } | null) => ({
  layers: saved ? [{ source: saved.source, origin: '/settings.json', keys: ['model'] }] : [],
  resolved: saved ? [{ key: 'model', source: saved.source, editable: saved.source !== 'policySettings', managed: saved.source === 'policySettings' }] : [],
  editableValues: [
    ...(saved ? [{ key: 'model', value: saved.value, source: saved.source }] : []),
    { key: 'modelEffort', value: 'claude-opus-5-6 high', source: 'userSettings' },
  ],
  availableOptions: [{ key: 'model', options: [
    { value: SETTINGS_ENGINE_DEFAULT, label: 'Default (recommended)' },
    { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', description: 'GPT-6.2 Sol · Complex coding' },
    { value: 'claude-opus-5-6', label: 'Opus 5.6', description: 'Opus 5.6 · Most capable' },
  ] }, { key: 'modelEffort', options: ['auto', 'high', 'max'].map(level => (
    { value: `claude-opus-5-6 ${level}`, label: level })) }],
}) as unknown as SettingsSnapshot

async function show(saved: Parameters<typeof snapshot>[0], over: {
  layer?: EditableSettingSource; pendingKeys?: string[]; unusableProviders?: UnusableProviders
} = {}) {
  const writes: SettingWriteInput[] = []
  const { container } = await harness.mount(
    <ModelSettings layer="userSettings" onWrite={input => writes.push(input)} pendingKeys={[]} snapshot={snapshot(saved)} {...over} />)
  const row = (name: string) => Array.from(container.querySelectorAll<HTMLElement>('.model-choice')).find(label => label.textContent?.startsWith(name))!
  return {
    writes, container, row,
    pick: (name: string) => act(async () => row(name).querySelector('input')!.click()),
    chosen: () => Array.from(container.querySelectorAll<HTMLElement>('.model-choice')).filter(label => label.querySelector('input')!.checked).map(label => label.querySelector('.model-choice-name')!.textContent),
  }
}

test('one saved model is chosen, and picking writes or clears it in this scope', async () => {
  const page = await show({ value: 'gpt-6.2-sol', source: 'userSettings' })
  expect(page.chosen()).toEqual(['GPT-6.2 Sol'])
  expect(page.row('GPT-6.2 Sol').textContent).toBe('GPT-6.2 SolComplex coding')
  await page.pick('Opus 5.6')
  await page.pick('Automatic')
  expect(page.writes).toEqual([
    { source: 'userSettings', key: 'model', value: 'claude-opus-5-6' },
    { source: 'userSettings', key: 'model', value: null },
  ])
})

test('a project without its own model shows the one it inherits', async () => {
  const page = await show({ value: 'gpt-6.2-sol', source: 'userSettings' }, { layer: 'projectSettings' })
  expect(page.chosen()).toEqual(['Use my default'])
  expect(page.row('Use my default').textContent).toContain('Currently GPT-6.2 Sol')
})

test('a skipped provider says where new chats go instead', async () => {
  const skipped = await show(null, { unusableProviders: { openai: 'free_plan' } })
  expect(skipped.container.textContent).toContain('Free plan. New chats use Claude for now.')
  const neither = await show(null, { unusableProviders: { openai: 'free_plan', anthropic: 'limit_reached' } })
  expect(neither.container.textContent).not.toContain('for now')
})

test('a retired saved model stays visible, a policy cannot be changed, and a save in flight is not raced', async () => {
  expect((await show({ value: 'gpt-5-old', source: 'userSettings' })).chosen()).toEqual(['gpt-5-old'])
  const managed = await show({ value: 'claude-opus-5-6', source: 'policySettings' })
  expect(managed.chosen()).toEqual(['Opus 5.6'])
  expect(managed.container.querySelectorAll('input:not(:disabled)')).toHaveLength(0)
  const saving = await show(null, { pendingKeys: ['model'] })
  await saving.pick('Opus 5.6')
  expect(saving.writes).toEqual([])
})

test('each model shows its own effort and saves it without becoming the starting model', async () => {
  const page = await show({ value: 'gpt-6.2-sol', source: 'userSettings' })
  // A model that takes no effort offers none.
  expect(page.row('GPT-6.2 Sol').querySelector('select')).toBeNull()
  const effort = page.row('Opus 5.6').querySelector('select')!
  expect(effort.value).toBe('claude-opus-5-6 high')
  await act(async () => {
    effort.value = 'claude-opus-5-6 max'
    effort.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(page.writes).toEqual([{ source: 'userSettings', key: 'modelEffort', value: 'claude-opus-5-6 max' }])
  const project = await show(null, { layer: 'projectSettings' })
  expect(project.container.querySelector('select')).toBeNull()
})
