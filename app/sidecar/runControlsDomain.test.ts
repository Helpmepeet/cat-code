import { expect, test } from 'bun:test'
import {
  getMainLoopModel,
  parseUserSpecifiedModel,
} from '../../src/utils/model/model.js'
import { getSupportedEffortLevels } from '../../src/utils/effort.js'
import { currentCodexRelease } from '../../src/utils/model/configs.js'
import {
  getIsInteractive,
  getMainLoopModelOverride,
  getSdkBetas,
  getSessionId,
  getSessionProvider,
  isProviderSwitchLocked,
  setIsInteractive,
  setMainLoopModelOverride,
  setProviderSwitchLocked,
  setSessionProvider,
} from '../../src/bootstrap/state.js'
import { getEffectiveContextWindowSize } from '../../src/services/compact/autoCompact.js'
import { getDefaultAppState } from '../../src/state/AppStateStore.js'
import type { AppState } from '../../src/state/AppStateStore.js'
import { createStore, type Store } from '../../src/state/store.js'
import {
  buildRunControlsSnapshot,
  createSidecarRunControlsDomain,
  effortOptionsForSelection,
  type RunControlExecutor,
} from './runControlsDomain.js'

function makeStore(over: Partial<AppState> = {}): Store<AppState> {
  return createStore<AppState>({ ...getDefaultAppState(), ...over })
}

test('Code Mode snapshot reports only effective changes for this engine session', () => {
  const store = makeStore()
  const domain = createSidecarRunControlsDomain(store, { codeModeAvailable: true })
  const unavailable = createSidecarRunControlsDomain(store, { codeModeAvailable: false })
  const observed: Array<ReturnType<typeof domain.getSnapshot>['codeMode']> = []
  const unsubscribe = domain.subscribe(() => observed.push(domain.getSnapshot().codeMode))
  const setPreference = (sessionId: string, enabled: boolean, saveFailed = false) =>
    store.setState(state => ({ ...state, codeModePreference: { sessionId, enabled, saveFailed } }))
  try {
    expect(domain.getSnapshot().codeMode).toBe('unknown')
    setPreference('other-session', true)
    expect(observed).toEqual([])
    const sessionId = getSessionId()
    setPreference(sessionId, true)
    setPreference(sessionId, true)
    expect(unavailable.getSnapshot().codeMode).toBe('unavailable')
    setPreference(sessionId, false)
    setPreference(sessionId, false, true)
    expect(observed).toEqual(['on', 'off', 'save-failed'])
  } finally {
    unsubscribe()
  }
})

/** A fake executor that only mutates the store — proves the domain's set → store →
 * snapshot → change-detected-subscribe wiring without touching real process globals. */
function snapshotWithTerra(state: AppState) {
  const snapshot = buildRunControlsSnapshot(state)
  return {
    ...snapshot,
    model: {
      ...snapshot.model,
      options: [
        ...snapshot.model.options,
        {
          value: 'gpt-6.1-terra',
          label: 'GPT-6.1 Terra',
          provider: 'openai' as const,
          effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
      ],
    },
  }
}

function snapshotWithDefault(state: AppState) {
  const snapshot = snapshotWithTerra(state)
  return {
    ...snapshot,
    model: {
      ...snapshot.model,
      options: [
        {
          value: null,
          label: 'Default',
          provider: snapshot.model.provider,
          effortOptions: ['low', 'medium', 'high'],
        },
        ...snapshot.model.options,
      ],
    },
  }
}

function snapshotWithTerraAndFast(state: AppState) {
  const snapshot = snapshotWithTerra(state)
  return {
    ...snapshot,
    fast: {
      active: state.fastMode ?? false,
      supportedByModel: true,
      available: true,
      unavailableReason: null,
    },
  }
}

function snapshotWithTerraAndOpus(state: AppState) {
  const snapshot = snapshotWithTerra(state)
  return {
    ...snapshot,
    model: {
      ...snapshot.model,
      options: [
        ...snapshot.model.options,
        {
          value: 'opus',
          label: 'Opus',
          provider: 'anthropic' as const,
          effortOptions: ['low', 'medium', 'high', 'max'],
        },
      ],
    },
  }
}

function snapshotWithTerraAndSonnet(state: AppState) {
  const snapshot = snapshotWithTerra(state)
  return {
    ...snapshot,
    model: {
      ...snapshot.model,
      options: [
        ...snapshot.model.options,
        {
          value: 'sonnet',
          label: 'Sonnet 5.5',
          provider: 'anthropic' as const,
          effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
      ],
    },
  }
}

function fakeExecutor(store: Store<AppState>): {
  executor: RunControlExecutor
  calls: string[]
} {
  const calls: string[] = []
  return {
    executor: {
      setModel(model) {
        calls.push(`model:${model}`)
        store.setState(prev => ({
          ...prev,
          mainLoopModel: model,
          mainLoopModelForSession: null,
        }))
      },
      setEffort(effort) {
        calls.push(`effort:${effort}`)
        const value: AppState['effortValue'] =
          effort === 'auto' ? undefined : (effort as AppState['effortValue'])
        store.setState(prev => ({ ...prev, effortValue: value }))
        return `Effort set to ${effort}.`
      },
      setFast(active) {
        calls.push(`fast:${active}`)
        store.setState(prev => ({ ...prev, fastMode: active }))
      },
      activateProvider(provider) {
        calls.push(`provider:${provider}`)
      },
    },
    calls,
  }
}

test('setModel via the executor mutates the store, reports changed, and notifies subscribers (idempotent no-op)', () => {
  const previousProvider = getSessionProvider()
  setSessionProvider('openai')
  const store = makeStore()
  const { executor, calls } = fakeExecutor(store)
  const domain = createSidecarRunControlsDomain(store, { executor, buildSnapshot: snapshotWithTerra })

  let notified = 0
  const unsub = domain.subscribe(() => {
    notified += 1
  })

  const first = domain.setModel('gpt-6.1-terra')
  expect(calls).toEqual(['model:gpt-6.1-terra'])
  expect(first).toMatchObject({ ok: true, changed: true })
  expect(store.getState().mainLoopModel).toBe('gpt-6.1-terra')
  expect(notified).toBe(1)

  // Same model again → the change-detected subscription stays silent and `changed`
  // is false (no re-broadcast), even though the executor still runs.
  const again = domain.setModel('gpt-6.1-terra')
  expect(again.changed).toBe(false)
  expect(notified).toBe(1)

  unsub()
  setSessionProvider(previousProvider)
})

test('setEffort and setFast route through the executor and reflect in the snapshot', () => {
  const previousOverride = getMainLoopModelOverride()
  try {
    setMainLoopModelOverride('gpt-6.1-terra')
    const store = makeStore({ mainLoopModel: 'gpt-6.1-terra' })
    const { executor, calls } = fakeExecutor(store)
    const domain = createSidecarRunControlsDomain(store, {
      executor,
      buildSnapshot: snapshotWithTerraAndFast,
    })

    const effortResult = domain.setEffort('high')
    expect(effortResult).toMatchObject({ ok: true, changed: true })
    expect(store.getState().effortValue).toBe('high')

    const fastResult = domain.setFast(true)
    expect(fastResult).toMatchObject({ ok: true, changed: true })
    expect(store.getState().fastMode).toBe(true)

    expect(calls).toEqual(['effort:high', 'fast:true'])
  } finally {
    setMainLoopModelOverride(previousOverride)
  }
})

test('provider-local Default clears an explicit model override', () => {
  const store = makeStore({ mainLoopModel: 'gpt-6.1-terra' })
  const { executor, calls } = fakeExecutor(store)
  const domain = createSidecarRunControlsDomain(store, {
    executor,
    buildSnapshot: snapshotWithDefault,
  })

  expect(domain.setModel(null)).toMatchObject({
    ok: true,
    changed: true,
    message: 'Model set to provider default.',
  })
  expect(calls).toEqual(['model:null'])
  expect(store.getState().mainLoopModel).toBeNull()
})

test('first-run provider activation routes through the run-control executor', () => {
  const store = makeStore()
  const { executor, calls } = fakeExecutor(store)
  const domain = createSidecarRunControlsDomain(store, {
    executor,
    buildSnapshot: snapshotWithTerraAndOpus,
  })

  expect(domain.activateProvider('anthropic')).toMatchObject({
    ok: true,
    changed: false,
  })
  expect(calls).toEqual(['provider:anthropic'])
})

test('accepting the first turn locks cross-provider model changes and notifies the picker', () => {
  const previousProvider = getSessionProvider()
  const previousLock = isProviderSwitchLocked()
  try {
    setProviderSwitchLocked(false)
    setSessionProvider('openai')
    const store = makeStore({ mainLoopModel: 'gpt-6.1-terra' })
    const { executor, calls } = fakeExecutor(store)
    const domain = createSidecarRunControlsDomain(store, {
      executor,
      buildSnapshot: snapshotWithTerraAndOpus,
    })
    let notified = 0
    const unsubscribe = domain.subscribe(() => {
      notified++
    })

    expect(domain.lockProviderSwitches()).toBe(true)
    expect(domain.getSnapshot().model.providerSwitchLocked).toBe(true)
    expect(notified).toBe(1)
    expect(domain.setModel('opus')).toMatchObject({
      ok: false,
      changed: false,
    })
    expect(domain.setModel('gpt-6.1-terra')).toMatchObject({ ok: true })
    expect(calls).toEqual(['model:gpt-6.1-terra'])
    unsubscribe()
  } finally {
    setProviderSwitchLocked(previousLock)
    setSessionProvider(previousProvider)
  }
})

test('restored provider-bound history starts locked even when cost tokens were not restored', () => {
  const previousProvider = getSessionProvider()
  const previousLock = isProviderSwitchLocked()
  try {
    setProviderSwitchLocked(false)
    setSessionProvider('openai')
    const store = makeStore({ mainLoopModel: 'gpt-6.1-terra' })
    const { executor, calls } = fakeExecutor(store)
    const domain = createSidecarRunControlsDomain(store, {
      executor,
      buildSnapshot: snapshotWithTerraAndOpus,
      providerSwitchLocked: true,
    })

    expect(domain.getSnapshot().model.providerSwitchLocked).toBe(true)
    expect(domain.setModel('opus')).toMatchObject({ ok: false, changed: false })
    expect(calls).toEqual([])
  } finally {
    setProviderSwitchLocked(previousLock)
    setSessionProvider(previousProvider)
  }
})

test('rejects unsupported model and effort values without calling the executor', () => {
  const store = makeStore({ mainLoopModel: 'gpt-6.1-terra' })
  const { executor, calls } = fakeExecutor(store)
  const domain = createSidecarRunControlsDomain(store, { executor })

  expect(domain.setModel('forged-model')).toMatchObject({ ok: false, changed: false })
  expect(domain.setEffort('forged-effort')).toMatchObject({ ok: false, changed: false })
  expect(calls).toEqual([])
})

test('rejects enabling fast mode when the live model/account gates do not allow it', () => {
  const store = makeStore({ mainLoopModel: 'claude-haiku-4-5-20251001' })
  const { executor, calls } = fakeExecutor(store)
  const domain = createSidecarRunControlsDomain(store, {
    executor,
    buildSnapshot(state) {
      const snapshot = buildRunControlsSnapshot(state)
      return {
        ...snapshot,
        fast: {
          active: false,
          supportedByModel: false,
          available: false,
          unavailableReason: 'Fast mode requires an eligible subscription.',
        },
      }
    },
  })

  expect(domain.setFast(true)).toMatchObject({ ok: false, changed: false })
  expect(calls).toEqual([])
})

test('buildRunControlsSnapshot degrades gracefully and reports effective plus selected effort', () => {
  const previousOverride = getMainLoopModelOverride()
  try {
    setMainLoopModelOverride('gpt-6.1-terra')
    const snap = buildRunControlsSnapshot({
      ...getDefaultAppState(),
      effortValue: 'high',
      fastMode: true,
    })
    expect(snap.effort.current).toBe('high')
    expect(snap.effort.selected).toBe('high')
    expect(snap.fast.active).toBe(true)
    // getModelOptions is engine-tier-dependent; the builder is throw-free so options
    // is always an array (degrades to [] on any failure), never a crash.
    expect(Array.isArray(snap.model.options)).toBe(true)
    expect(
      snap.model.options.every(
        option => option.provider === 'openai' || option.provider === 'anthropic',
      ),
    ).toBe(true)
  } finally {
    setMainLoopModelOverride(previousOverride)
  }
})

test('LIVE: no desktop provider route claims prompt-cache expiry from local session state', () => {
  const previousOverride = getMainLoopModelOverride()
  const previousProvider = getSessionProvider()
  try {
    for (const provider of ['openai', 'firstParty', 'bedrock', 'vertex', 'foundry'] as const) {
      setSessionProvider(provider)
      for (const model of ['gpt-6.2-sol', 'claude-opus-5', 'custom-deployment']) {
        setMainLoopModelOverride(model)
        const domain = createSidecarRunControlsDomain(makeStore())
        expect(domain.getSnapshot().cacheExpired).toBeNull()
      }
    }
  } finally {
    setMainLoopModelOverride(previousOverride)
    setSessionProvider(previousProvider)
  }
})

/**
 * The picker row's own effort ladder (`RunControlModelOption.effortOptions`),
 * which the composer's model card reads to know whether a row leads to a second
 * face and what that face contains.
 *
 * Tested at the helper rather than through `buildRunControlsSnapshot`, because
 * `getModelOptions()` is tier-dependent and returns [] in this harness (the test
 * above says so), so the mapping has no rows to carry. The defect this guards
 * lives entirely in the helper anyway: a row's `value` is a SELECTION, and the
 * effort helpers answer for model IDS. Drop the resolution step and every Claude
 * alias reports "no effort levels" — `modelSupportsEffort('opus')` is false
 * while `modelSupportsEffort('claude-opus-5')` is true — which silently deletes
 * the second face for the whole Anthropic half of the picker.
 */
test('a row resolves its selection to a model id before reading its effort levels', () => {
  // The load-bearing one: an ALIAS, whose ladder is empty unless it was resolved.
  expect(effortOptionsForSelection('opus')).not.toEqual([])
  expect(effortOptionsForSelection('opus')).toEqual([
    ...getSupportedEffortLevels(parseUserSpecifiedModel('opus')),
  ])

  // A canonical id needs no resolution and pins the engine's own table, which is
  // keyed on this exact string (`getSupportedEffortLevels`, src/utils/effort.ts).
  expect(effortOptionsForSelection('gpt-6.2-sol')).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
  ])
  expect(effortOptionsForSelection('gpt-6.1-terra')).toEqual([
    'low', 'medium', 'high', 'xhigh', 'max',
  ])
  expect(effortOptionsForSelection('gpt-5.6-terra')).toEqual([
    'low', 'medium', 'high', 'xhigh', 'max',
  ])
})

test('a model with no effort knob reports no levels, which is what closes the card', () => {
  // Haiku takes no effort parameter at all (`modelSupportsEffort`), so its row
  // has no second face to open — the card applies the pick and dismisses.
  expect(effortOptionsForSelection('haiku')).toEqual([])
})

test('the Default row degrades to no ladder instead of throwing', () => {
  // `null` is the provider-local Default, so its ladder is the DEFAULT model's —
  // and resolving that reads subscription state, which THROWS outright without
  // credentials (`getDefaultMainLoopModelSetting` → `isMaxSubscriber` →
  // `getAnthropicApiKeyWithSource`). One picker row must not be able to take the
  // whole snapshot down with it, so the row degrades to "no second face" the way
  // every other engine read in this builder degrades. Asserted as the throw-free
  // contract rather than a level list, because the list is what differs between
  // a machine with credentials and one without.
  expect(() => effortOptionsForSelection(null)).not.toThrow()
  expect(Array.isArray(effortOptionsForSelection(null))).toBe(true)
})

test('selected always names one of the offered options, so a row is always highlighted', () => {
  // The renderer highlights by plain string equality (`ComposerActionsBar.tsx`
  // `selected === option.value`). The engine offers each model under whichever
  // spelling its tier list uses — the family alias `sonnet` on first party, the
  // canonical `claude-sonnet-5` inside a Codex session — while the saved setting
  // keeps whatever spelling was persisted. If the two disagree, the picker opens
  // with NO row highlighted, so the sidecar must align them.
  const prevOverride = getMainLoopModelOverride()
  const prevProvider = getSessionProvider()
  const prevApiKey = process.env.ANTHROPIC_API_KEY
  try {
    setSessionProvider('firstParty')
    // Unmocked engine auth reads throw under NODE_ENV=test with no credential
    // env var, which would degrade the option list to [] and prove nothing.
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-api-key'

    for (const setting of [
      'claude-fable-5',
      'claude-sonnet-5',
      'claude-opus-5',
      'sonnet',
      'opusplan',
    ]) {
      setMainLoopModelOverride(setting)
      const snapshot = buildRunControlsSnapshot(getDefaultAppState())
      expect(snapshot.model.options.length).toBeGreaterThan(0)
      expect(snapshot.model.options.map(option => option.value)).toContain(
        snapshot.model.selected,
      )
    }

    // No override keeps the provider-default row (value null) highlighted.
    setMainLoopModelOverride(null)
    expect(
      buildRunControlsSnapshot(getDefaultAppState()).model.selected,
    ).toBeNull()
  } finally {
    setMainLoopModelOverride(prevOverride)
    setSessionProvider(prevProvider)
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevApiKey
  }
})

/**
 * LIVE: the two composer-face facts about the CURRENT model.
 *
 * Both defects fixed on 2026-07-29 were the absence of these. The face printed
 * `current`, which is the model ID the engine resolves a selection to, so
 * picking "Haiku 4.5" read `claude-haiku-4-5-20251001`. And nothing on the wire
 * stated a context window before the first turn, so the gauge divided every
 * model by the renderer's 200k default.
 *
 * Neither is derivable in the renderer: a name needs the engine's marketing
 * table, and a window depends on betas, the model-capability cache, and env
 * overrides. So this asserts they come from the engine's OWN functions, on real
 * process state, not from a second table in app/ (§10). Comparing the window
 * against `getEffectiveContextWindowSize` is what pins the SOURCE; the literal
 * 980k pins the VALUE, since a Claude 5 model reserves 20k summary tokens from
 * its 1M raw window and 200k for it is simply wrong.
 */
test('LIVE: the snapshot carries the engine display name and context window for the current model', () => {
  const prevOverride = getMainLoopModelOverride()
  const prevProvider = getSessionProvider()
  const prevApiKey = process.env.ANTHROPIC_API_KEY
  try {
    setSessionProvider('firstParty')
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-api-key'

    setMainLoopModelOverride('claude-opus-5')
    const opus = buildRunControlsSnapshot(getDefaultAppState()).model
    expect(opus.current).toBe('claude-opus-5')
    expect(opus.currentLabel).toBe('Opus 5')
    expect(opus.contextWindow).toBe(980_000)
    expect(opus.contextWindow).toBe(
      getEffectiveContextWindowSize('claude-opus-5'),
    )

    // A family ALIAS is the case the operator hit: the picker offers `haiku`,
    // the engine resolves it to a dated id, and the face must still read the
    // name. The window comes from the same engine call, whatever it answers.
    setMainLoopModelOverride('haiku')
    const haiku = buildRunControlsSnapshot(getDefaultAppState()).model
    expect(haiku.current).toContain('claude-haiku-5-5')
    expect(haiku.currentLabel).toBe('Haiku 5.5')
    expect(haiku.contextWindow).toBe(
      getEffectiveContextWindowSize(haiku.current ?? ''),
    )
    // …and the window genuinely MOVED with the selection. A snapshot that
    // reported one constant for every model is the reported bug.
    expect(haiku.contextWindow).not.toBe(opus.contextWindow)

    // No override: the face describes what the provider default RESOLVES to,
    // not the "Default (recommended)" row, which names no model at all.
    setMainLoopModelOverride(null)
    const fallback = buildRunControlsSnapshot(getDefaultAppState()).model
    expect(fallback.selected).toBeNull()
    expect(fallback.current).not.toBeNull()
    expect(fallback.currentLabel).not.toBe('Default (recommended)')
    expect(fallback.contextWindow).toBeGreaterThan(0)
  } finally {
    setMainLoopModelOverride(prevOverride)
    setSessionProvider(prevProvider)
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevApiKey
  }
})

test('LIVE: the desktop Fast control is not supported for Anthropic models', () => {
  const previousOverride = getMainLoopModelOverride()
  const previousProvider = getSessionProvider()
  const previousApiKey = process.env.ANTHROPIC_API_KEY
  try {
    setSessionProvider('firstParty')
    process.env.ANTHROPIC_API_KEY = 'test-anthropic-api-key'
    setMainLoopModelOverride('claude-opus-5')

    const snapshot = buildRunControlsSnapshot({
      ...getDefaultAppState(),
      fastMode: true,
    })
    expect(snapshot.model.provider).toBe('anthropic')
    expect(snapshot.fast.active).toBe(true)
    expect(snapshot.fast.supportedByModel).toBe(false)
  } finally {
    setMainLoopModelOverride(previousOverride)
    setSessionProvider(previousProvider)
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = previousApiKey
  }
})

test('LIVE: a non-interactive Codex sidecar upgrades an Astra selection', () => {
  const astra = currentCodexRelease('astra')
  const previousOverride = getMainLoopModelOverride()
  const previousProvider = getSessionProvider()
  const previousInteractive = getIsInteractive()
  try {
    setIsInteractive(false)
    setSessionProvider('openai')
    setMainLoopModelOverride('gpt-6.2-astra')
    const store = makeStore({ mainLoopModel: 'gpt-6.2-astra', effortValue: 'ultra' })
    const domain = createSidecarRunControlsDomain(store)

    expect(domain.setModel('gpt-6.2-astra').ok).toBe(true)
    expect(getMainLoopModelOverride()).toBe(astra.id)
    const snapshot = domain.getSnapshot()
    expect(snapshot.model.current).toBe(astra.id)
    expect(snapshot.effort.options).toEqual([...astra.efforts])
    expect(snapshot.fast.supportedByModel).toBe(astra.fastMode ?? false)
    const efforts: readonly string[] = astra.efforts
    expect(store.getState().effortValue).toBe(efforts.includes('ultra') ? 'ultra' : undefined)
  } finally {
    setMainLoopModelOverride(previousOverride)
    setSessionProvider(previousProvider)
    setIsInteractive(previousInteractive)
  }
})

test('LIVE: the real executor wires the engine setters — model override flips, effort + fast take effect', () => {
  const prevOverride = getMainLoopModelOverride()
  const prevProvider = getSessionProvider()
  const prevEffortEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL
  const previousLock = isProviderSwitchLocked()
  try {
    setProviderSwitchLocked(false)
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    setSessionProvider('openai')
    const store = makeStore()
    // Default (real) executor → the engine's OWN setters.
    const domain = createSidecarRunControlsDomain(store, {
      buildSnapshot: snapshotWithTerraAndFast,
    })

    // model.set → `setMainLoopModelOverride` so `getMainLoopModel()` (the SAME
    // resolver QueryEngine reads per turn) returns it; gpt-* → openai provider.
    const modelResult = domain.setModel('gpt-6.1-terra')
    expect(modelResult).toMatchObject({ ok: true, changed: true })
    expect(getMainLoopModelOverride()).toBe('gpt-6.1-terra')
    expect(getMainLoopModel()).toBe('gpt-6.1-terra')
    expect(getSessionProvider()).toBe('openai')
    expect(store.getState().mainLoopModel).toBe('gpt-6.1-terra')

    // effort.set → `AppState.effortValue` (QueryEngine reads it per request).
    // 'xhigh' is non-persistable (toPersistableEffort → undefined), so this LIVE
    // path writes NO settings file — only the in-memory store.
    domain.setEffort('xhigh')
    expect(store.getState().effortValue).toBe('xhigh')

    // fast.set → the engine's own `applyFastMode` (gpt-6.1-terra supports fast).
    domain.setFast(true)
    expect(store.getState().fastMode).toBe(true)
    domain.setFast(false)
    expect(store.getState().fastMode).toBe(false)
    domain.setFast(true)
    expect(store.getState().fastMode).toBe(true)

    // Sonnet 5.5 supports xhigh, so switching preserves the selected effort.
    const sonnetDomain = createSidecarRunControlsDomain(store, {
      buildSnapshot: snapshotWithTerraAndSonnet,
    })
    expect(sonnetDomain.setModel('sonnet')).toMatchObject({
      ok: true,
      changed: true,
    })
    expect(store.getState().effortValue).toBe('xhigh')

    // Selecting a Claude alias from an OpenAI session must cross the provider
    // boundary too. Merely changing the model string leaves the request routed
    // through the Codex adapter and is the production failure that originally
    // forced the desktop picker to hide Anthropic options.
    const crossProviderDomain = createSidecarRunControlsDomain(store, {
      buildSnapshot: snapshotWithTerraAndOpus,
    })
    const opusResult = crossProviderDomain.setModel('opus')
    expect(opusResult).toMatchObject({ ok: true, changed: true })
    expect(getMainLoopModelOverride()).toBe('opus')
    expect(getSessionProvider()).toBe('firstParty')
    expect(store.getState().fastMode).toBe(false)
    expect(crossProviderDomain.getSnapshot().fast.supportedByModel).toBe(false)
  } finally {
    setProviderSwitchLocked(previousLock)
    setMainLoopModelOverride(prevOverride)
    setSessionProvider(prevProvider)
    if (prevEffortEnv === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = prevEffortEnv
  }
})

test('Astra switches from Persistent to a fixed effort in a single snapshot', () => {
  const oldProvider = getSessionProvider()
  const oldModel = getMainLoopModelOverride()
  const oldEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL
  const astra = currentCodexRelease('astra')
  try {
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    setSessionProvider('openai')
    setMainLoopModelOverride(astra.id)
    const store = makeStore({ mainLoopModel: astra.id, effortValue: 'high' })
    const domain = createSidecarRunControlsDomain(store)
    expect(domain.getSnapshot().persistent).toMatchObject({ active: false })
    expect(domain.getSnapshot().effort.options).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(domain.setPersistent(true)).toMatchObject({ ok: true, changed: true })
    expect(domain.getSnapshot().persistent).toMatchObject({ active: true })
    expect(store.getState().effortValue).toBe('high')
    expect(domain.setPersistent(false).ok).toBe(true)
    expect(domain.getSnapshot().effort.current).toBe('high')

    expect(domain.setPersistent(true).ok).toBe(true)
    const observed: Array<{ active: boolean | undefined; selected: string | null }> = []
    const unsubscribe = domain.subscribe(() => {
      const { persistent, effort } = domain.getSnapshot()
      observed.push({ active: persistent?.active, selected: effort.selected })
    })
    try {
      for (const invalid of ['persistent', 'ultra', 'auto', 'unset']) {
        expect(domain.setEffort(invalid)).toMatchObject({ ok: false, changed: false })
      }
      expect(observed).toEqual([])
      expect(domain.setEffort('xhigh')).toMatchObject({ ok: true, changed: true })
      expect(store.getState().persistentMode).toBe(false)
      expect(store.getState().effortValue).toBe('xhigh')
      expect(observed).toEqual([{ active: false, selected: 'xhigh' }])
    } finally {
      unsubscribe()
    }
  } finally {
    if (oldEnv === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = oldEnv
    setMainLoopModelOverride(oldModel)
    setSessionProvider(oldProvider)
  }
})

test('Astra keeps Persistent active when the engine rejects the requested effort', () => {
  const oldProvider = getSessionProvider()
  const oldModel = getMainLoopModelOverride()
  const oldEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL
  const astra = currentCodexRelease('astra')
  try {
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    setSessionProvider('openai')
    setMainLoopModelOverride(astra.id)
    const store = makeStore({ mainLoopModel: astra.id, effortValue: 'high', persistentMode: true })
    const domain = createSidecarRunControlsDomain(store, {
      buildSnapshot(state) {
        const snapshot = buildRunControlsSnapshot(state)
        // Simulate an option the snapshot admits but the engine write rejects.
        return { ...snapshot, effort: { ...snapshot.effort, options: ['ultra'] } }
      },
    })
    expect(domain.setEffort('ultra')).toMatchObject({
      ok: false, changed: false, message: expect.stringContaining('not supported'),
    })
    expect(store.getState().persistentMode).toBe(true)
    expect(store.getState().effortValue).toBe('high')
  } finally {
    if (oldEnv === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = oldEnv
    setMainLoopModelOverride(oldModel)
    setSessionProvider(oldProvider)
  }
})

test('Astra honors Persistent environment overrides and thinking conflicts', () => {
  const oldProvider = getSessionProvider()
  const oldModel = getMainLoopModelOverride()
  const oldEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL
  const oldDisableThinking = process.env.CLAUDE_CODE_DISABLE_THINKING
  const astra = currentCodexRelease('astra')
  try {
    setSessionProvider('openai')
    setMainLoopModelOverride(astra.id)
    const store = makeStore({ mainLoopModel: astra.id, effortValue: 'high' })
    const domain = createSidecarRunControlsDomain(store)
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'persistent'
    expect(domain.getSnapshot().persistent).toMatchObject({ active: true, unavailableReason: expect.any(String) })
    expect(domain.setPersistent(false).ok).toBe(false)
    expect(domain.setEffort('xhigh')).toMatchObject({
      ok: false, changed: false, message: 'Reasoning effort is set by the environment.',
    })
    expect(store.getState().effortValue).toBe('high')

    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'low'
    expect(domain.getSnapshot().persistent).toMatchObject({ active: false, unavailableReason: expect.any(String) })
    expect(domain.getSnapshot().effort.current).toBe('low')

    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    process.env.CLAUDE_CODE_DISABLE_THINKING = '1'
    expect(domain.setPersistent(true)).toMatchObject({ ok: false, changed: false })
    expect(domain.setEffort('xhigh')).toMatchObject({ ok: true, changed: true })

    setMainLoopModelOverride(currentCodexRelease('sol').id)
    expect(domain.getSnapshot().persistent).toBeUndefined()
    expect(domain.setPersistent(true)).toMatchObject({ ok: false, changed: false })
    expect(domain.setEffort('persistent')).toMatchObject({ ok: false, changed: false })
  } finally {
    if (oldEnv === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = oldEnv
    if (oldDisableThinking === undefined) delete process.env.CLAUDE_CODE_DISABLE_THINKING
    else process.env.CLAUDE_CODE_DISABLE_THINKING = oldDisableThinking
    setMainLoopModelOverride(oldModel)
    setSessionProvider(oldProvider)
  }
})
