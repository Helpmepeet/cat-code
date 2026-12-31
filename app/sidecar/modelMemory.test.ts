import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMainLoopModelOverride, getSessionProvider, setMainLoopModelOverride, setProviderSwitchLocked, setSessionProvider } from '../../src/bootstrap/state.js'
import { getDefaultAppState } from '../../src/state/AppStateStore.js'
import { createStore } from '../../src/state/store.js'
import { getGlobalConfig, saveGlobalConfig } from '../../src/utils/config.js'
import { resetSettingsCache } from '../../src/utils/settings/settingsCache.js'
import { modelMemory } from './modelMemory.js'
import { buildRunControlsSnapshot, createSidecarRunControlsDomain } from './runControlsDomain.js'
import { createNormalSidecarQueryEngineConfig, initializeSidecarModelProvider, startupEffort } from './sessionController.js'

const ENV = ['CLAUDE_CONFIG_DIR', 'CAT_CODE_MODEL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_OPENAI', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_EFFORT_LEVEL', 'CATCODE_SIDECAR_MODEL', 'CATCODE_SIDECAR_EFFORT',
  'CATCODE_SIDECAR_PREFER_SPAWN_MODEL', 'CATCODE_SIDECAR_UNUSABLE_PROVIDERS'] as const
let configDir: string
let restore: () => void
const settingsPath = () => join(configDir, 'settings.json')
const savedSettings = () => JSON.parse(readFileSync(settingsPath(), 'utf8'))

/** A new process: saved files and memory persist, session globals do not. */
function newChat(): void {
  setMainLoopModelOverride(undefined)
  setSessionProvider(null)
  setProviderSwitchLocked(false)
  resetSettingsCache()
}

beforeEach(() => {
  const env = ENV.map(key => [key, process.env[key]] as const)
  const { lastUsedProvider, desktopModelMemory } = getGlobalConfig()
  const override = getMainLoopModelOverride()
  const provider = getSessionProvider()
  configDir = mkdtempSync(join(tmpdir(), 'catcode-model-memory-'))
  for (const key of ENV) delete process.env[key]
  process.env.CLAUDE_CONFIG_DIR = configDir
  writeFileSync(settingsPath(), JSON.stringify({ model: 'gpt-6.2-sol', effortLevel: 'high' }))
  saveGlobalConfig(current => ({ ...current, lastUsedProvider: 'openai', desktopModelMemory: undefined }))
  newChat()
  restore = () => {
    for (const [key, value] of env) if (value === undefined) delete process.env[key]; else process.env[key] = value
    saveGlobalConfig(current => ({ ...current, lastUsedProvider, desktopModelMemory }))
    setMainLoopModelOverride(override)
    setSessionProvider(provider)
    setProviderSwitchLocked(false)
    resetSettingsCache()
    rmSync(configDir, { recursive: true, force: true })
  }
})
afterEach(() => restore())

function openChat() {
  const model = initializeSidecarModelProvider()
  const store = createStore({ ...getDefaultAppState(), mainLoopModel: model, effortValue: startupEffort() })
  const runControls = createSidecarRunControlsDomain(store, {
    memory: modelMemory,
    // The offered list depends on this machine's logins, which are not under test.
    buildSnapshot: state => {
      const snapshot = buildRunControlsSnapshot(state)
      return { ...snapshot, model: { ...snapshot.model, options: [
        { value: 'gpt-6.2-sol', label: 'Sol', provider: 'openai', effortOptions: [] },
        { value: 'gpt-6-luna', label: 'Luna', provider: 'openai', effortOptions: [] },
        { value: 'claude-fable-5-2', label: 'Fable', provider: 'anthropic', effortOptions: [] },
        { value: 'claude-opus-5-6', label: 'Opus', provider: 'anthropic', effortOptions: [] },
      ] } }
    },
  })
  return { model, store, runControls, effort: store.getState().effortValue }
}

test('a saved Claude model goes to Anthropic even when OpenAI was used last', () => {
  for (const model of ['claude-opus-5-6', 'opus']) {
    writeFileSync(settingsPath(), JSON.stringify({ model }))
    newChat()
    expect(initializeSidecarModelProvider()).toBe(model)
    expect(getSessionProvider()).toBe('firstParty')
  }
})

test('the next new chat starts on the model last picked, across providers', () => {
  expect(openChat().runControls.setModel('claude-opus-5-6').ok).toBe(true)
  expect(savedSettings().model).toBe('claude-opus-5-6')
  newChat()
  const next = openChat()
  expect(next.model).toBe('claude-opus-5-6')
  expect(getSessionProvider()).toBe('firstParty')
  // Returning to Claude by account lands on the remembered model, not the first row.
  expect(next.runControls.modelForProvider!('anthropic')).toBe('claude-opus-5-6')
  expect(next.runControls.modelForProvider!('openai')).toBe('gpt-6.2-sol')
})

test('effort belongs to the model it was chosen for', () => {
  const chat = openChat()
  chat.runControls.setModel('gpt-6-luna')
  expect(chat.runControls.setEffort('low').ok).toBe(true)
  expect(savedSettings().effortLevel).toBe('high')
  newChat()
  const luna = openChat()
  expect([luna.model, luna.effort]).toEqual(['gpt-6-luna', 'low'])
  luna.runControls.setModel('gpt-6.2-sol')
  luna.runControls.setEffort('medium')
  luna.runControls.setModel('gpt-6-luna')
  expect(luna.store.getState().effortValue).toBe('low')
  luna.runControls.setEffort('auto')
  newChat()
  expect(openChat().effort).toBeUndefined()
})

test('a level the engine keeps to one session is not remembered', () => {
  const chat = openChat()
  chat.runControls.setEffort('medium')
  chat.runControls.setEffort('xhigh')
  expect(chat.store.getState().effortValue).toBe('xhigh')
  newChat()
  expect(openChat().effort).toBe('medium')
})

test('a new chat leaves a provider with no working account, and the saved model stays saved', async () => {
  modelMemory.saveModel('claude-opus-5-6', 'anthropic')
  modelMemory.saveModel('gpt-6.2-sol', 'openai')
  newChat()
  process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS = '{"openai":"free_plan"}'
  const moved = await createNormalSidecarQueryEngineConfig(configDir)
  expect(moved.appStateStore.getState().mainLoopModel).toBe('claude-opus-5-6')
  expect(getSessionProvider()).toBe('firstParty')
  expect(savedSettings().model).toBe('gpt-6.2-sol')

  newChat()
  process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS = ''
  const back = await createNormalSidecarQueryEngineConfig(configDir)
  expect(back.appStateStore.getState().mainLoopModel).toBe('gpt-6.2-sol')
})

test('chosen models, resumed chats and two unusable providers stay put', async () => {
  const start = async (messages?: Parameters<typeof createNormalSidecarQueryEngineConfig>[1]) => {
    newChat()
    const { appStateStore } = await createNormalSidecarQueryEngineConfig(configDir, messages)
    return appStateStore.getState().mainLoopModel
  }
  process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS = '{"openai":"limit_reached"}'
  process.env.CATCODE_SIDECAR_MODEL = 'gpt-6-luna'
  expect(await start()).toBe('gpt-6-luna')
  delete process.env.CATCODE_SIDECAR_MODEL
  expect(await start([{ type: 'assistant', uuid: 'a', message: { role: 'assistant', model: 'gpt-6-luna', content: [] } }] as never)).toBe('gpt-6-luna')
  expect(await start([{ type: 'user', uuid: 'u', message: { role: 'user', content: 'hi' } }] as never)).toBe('gpt-6.2-sol')
  process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS = '{"openai":"limit_reached","anthropic":"unavailable"}'
  expect(await start()).toBe('gpt-6.2-sol')
})
