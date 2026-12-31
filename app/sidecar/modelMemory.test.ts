import type { Message } from '../../src/types/message.js'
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
import { loadAvailableSettingOptions } from './settingsDomain.js'
import { createSidecarRunControlsDomain } from './runControlsDomain.js'
import { createNormalSidecarQueryEngineConfig, initializeSidecarModelProvider, startupEffort } from './sessionController.js'

const ENV = ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'CAT_CODE_MODEL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_OPENAI', 'CLAUDE_CODE_USE_BEDROCK',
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
  const { lastUsedProvider, desktopModelMemory, codexOAuth } = getGlobalConfig()
  const override = getMainLoopModelOverride()
  const provider = getSessionProvider()
  configDir = mkdtempSync(join(tmpdir(), 'catcode-model-memory-'))
  for (const key of ENV) delete process.env[key]
  process.env.CLAUDE_CONFIG_DIR = configDir
  writeFileSync(settingsPath(), JSON.stringify({ model: 'gpt-6.2-sol', effortLevel: 'high' }))
  saveGlobalConfig(current => ({ ...current, lastUsedProvider: 'openai', desktopModelMemory: undefined,
    codexOAuth: { accessToken: 'fake', refreshToken: 'fake', expiresAt: Date.now() + 3_600_000, accountId: 'fake', credentialGeneration: 0 } }))
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-api-key'
  newChat()
  restore = () => {
    for (const [key, value] of env) if (value === undefined) delete process.env[key]; else process.env[key] = value
    saveGlobalConfig(current => ({ ...current, lastUsedProvider, desktopModelMemory, codexOAuth }))
    setMainLoopModelOverride(override)
    setSessionProvider(provider)
    setProviderSwitchLocked(false)
    resetSettingsCache()
    rmSync(configDir, { recursive: true, force: true })
  }
})
afterEach(() => restore())

function openChat(history = false) {
  const model = initializeSidecarModelProvider()
  const store = createStore({ ...getDefaultAppState(), mainLoopModel: model, effortValue: startupEffort() })
  const runControls = createSidecarRunControlsDomain(store, { memory: modelMemory, providerSwitchLocked: history })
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
  // Its picker row is the [1m] pin, which names the same model and window.
  expect(next.runControls.modelForProvider!('anthropic')).toBe('opus[1m]')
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

test('a level above high is remembered too, not replaced by an older one', () => {
  const chat = openChat()
  chat.runControls.setEffort('low')
  chat.runControls.setEffort('xhigh')
  chat.runControls.setModel('gpt-6-luna')
  chat.runControls.setModel('gpt-6.2-sol')
  expect(chat.store.getState().effortValue).toBe('xhigh')
  newChat()
  expect(openChat().effort).toBe('xhigh')
  expect(savedSettings().effortLevel).toBe('high')
})

test('a chat already under way changes only itself', () => {
  const chat = openChat(true)
  expect(chat.runControls.setModel('gpt-6-luna').ok).toBe(true)
  expect(chat.runControls.setEffort('low').ok).toBe(true)
  // Its own choice still survives a switch away and back.
  chat.runControls.setModel('gpt-6.2-sol')
  chat.runControls.setModel('gpt-6-luna')
  expect(chat.store.getState().effortValue).toBe('low')
  expect(savedSettings()).toEqual({ model: 'gpt-6.2-sol', effortLevel: 'high' })
  expect(getGlobalConfig().desktopModelMemory).toBeUndefined()
})

test('a Claude pick is found again under either spelling', async () => {
  const offered = (chat: ReturnType<typeof openChat>, label: string) =>
    chat.runControls.getSnapshot().model.options.find(option => option.label === label)!.value!
  const gpt = openChat()
  const fromGpt = offered(gpt, 'Sonnet 5.6')
  gpt.runControls.setModel(fromGpt)
  newChat()
  const claude = openChat()
  const fromClaude = offered(claude, 'Sonnet 5.6')
  expect(fromClaude).not.toBe(fromGpt)
  expect(claude.runControls.modelForProvider!('anthropic')).toBe(fromClaude)

  // Settings lists the saved spelling whichever provider its own process is on.
  for (const saved of [fromGpt, fromClaude]) {
    writeFileSync(settingsPath(), JSON.stringify({ model: saved }))
    for (const provider of ['openai', 'firstParty'] as const) {
      newChat()
      setSessionProvider(provider)
      const options = (await loadAvailableSettingOptions(configDir)).find(entry => entry.key === 'model')!.options
      expect(options.filter(option => option.label === 'Sonnet 5.6').map(option => option.value)).toEqual([saved])
    }
  }

  claude.runControls.setModel(fromClaude)
  writeFileSync(settingsPath(), JSON.stringify({ model: 'gpt-6.2-sol' }))
  newChat()
  expect(openChat().runControls.modelForProvider!('anthropic')).toBe(fromGpt)
})

test('a chat moved off its saved provider stays there when it changes workspace', async () => {
  process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS = '{"openai":"free_plan"}'
  const { appStateStore } = await createNormalSidecarQueryEngineConfig(configDir)
  // Never picked a Claude model: the chat still has to know which one it is on.
  expect(appStateStore.getState().mainLoopModel).toBeString()
  // A chat on a provider's default carries no model through a move.
  newChat()
  process.env.CATCODE_SIDECAR_UNUSABLE_PROVIDERS = ''
  process.env.CATCODE_SIDECAR_PREFER_SPAWN_MODEL = '1'
  const transcript = [{ type: 'assistant', uuid: 'a', message: { role: 'assistant', model: 'claude-opus-5-6', content: [] } }] as unknown as Message[]
  const moved = await createNormalSidecarQueryEngineConfig(configDir, transcript)
  expect(moved.appStateStore.getState().mainLoopModel).toBe('claude-opus-5-6')
  expect(getSessionProvider()).toBe('firstParty')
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
