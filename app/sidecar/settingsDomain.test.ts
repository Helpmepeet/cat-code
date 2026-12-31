import { PROTOCOL_VERSION } from '../shared/protocol.js'
import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getOriginalCwd, setOriginalCwd } from '../../src/bootstrap/state.js'
import {
  getSourceDisplayName,
  SETTING_SOURCES,
  type EditableSettingSource,
  type SettingSource,
} from '../../src/utils/settings/constants.js'
import { resetSettingsCache } from '../../src/utils/settings/settingsCache.js'
import { SOURCE_LABEL } from '../renderer/src/settingsFieldModel.js'
import { SETTING_SOURCE_PRECEDENCE } from '../renderer/src/settingsState.js'
import { scanForSecrets } from '../shared/secretGuard.js'
import { SETTINGS_ENGINE_DEFAULT } from '../shared/settingsEditable.js'
import type {
  SettingsSnapshotFrame,
  SettingSourceId,
  SettingsVerbMessage,
} from '../shared/protocol.js'
import {
  buildSettingsSnapshot,
  createSidecarSettingsDomain,
  loadAvailableSettingOptions,
  type AvailableSettingOptions,
  type SettingsSourceLayer,
} from './settingsDomain.js'

type AssertAssignable<T extends true> = T
type ProtocolCoversEngineSettingSources = AssertAssignable<
  Exclude<SettingSource, SettingSourceId> extends never ? true : false
>
type EngineCoversProtocolSettingSources = AssertAssignable<
  Exclude<SettingSourceId, SettingSource> extends never ? true : false
>
void (null as unknown as ProtocolCoversEngineSettingSources)
void (null as unknown as EngineCoversProtocolSettingSources)

// Ascending precedence (index 0 lowest), matching getSettingsWithSources().sources.
const LAYERS: SettingsSourceLayer[] = [
  {
    source: 'userSettings',
    origin: '/home/u/.cat-code/settings.json',
    settings: { model: 'opus', theme: 'dark', displayName: 'Ada' },
  },
  {
    source: 'projectSettings',
    origin: '/repo/.cat-code/settings.json',
    settings: { model: 'sonnet', coAuthor: true },
  },
  {
    source: 'localSettings',
    origin: '/repo/.cat-code/settings.local.json',
    settings: { theme: 'light' },
  },
  {
    source: 'flagSettings',
    origin: 'command line arguments',
    settings: { model: 'haiku' },
  },
  {
    source: 'policySettings',
    origin: '/Library/Managed/managed-settings.json',
    settings: { telemetry: true },
  },
]

test('the winning source of each key is the highest-precedence layer that set it', () => {
  const snapshot = buildSettingsSnapshot(LAYERS, 'file')
  const byKey = new Map(snapshot.resolved.map(r => [r.key, r]))

  // model set at user/project/flag → flag wins (higher than local/project/user).
  expect(byKey.get('model')?.source).toBe('flagSettings')
  // theme set at user + local → local wins.
  expect(byKey.get('theme')?.source).toBe('localSettings')
  // displayName only at user.
  expect(byKey.get('displayName')?.source).toBe('userSettings')
  // coAuthor only at project.
  expect(byKey.get('coAuthor')?.source).toBe('projectSettings')
  // telemetry only at policy.
  expect(byKey.get('telemetry')?.source).toBe('policySettings')
})

test('editable/managed status follows the winning source', () => {
  const snapshot = buildSettingsSnapshot(LAYERS, 'file')
  const byKey = new Map(snapshot.resolved.map(r => [r.key, r]))

  // policy-won → managed + not editable.
  expect(byKey.get('telemetry')).toMatchObject({ managed: true, editable: false })
  // flag-won → not managed, but not editable from settings either.
  expect(byKey.get('model')).toMatchObject({ managed: false, editable: false })
  // user/project/local-won → editable, not managed.
  expect(byKey.get('theme')).toMatchObject({ managed: false, editable: true })
  expect(byKey.get('displayName')).toMatchObject({ managed: false, editable: true })
  expect(byKey.get('coAuthor')).toMatchObject({ managed: false, editable: true })
})

test('layers carry key NAMES only (never values) and keep ascending order', () => {
  const snapshot = buildSettingsSnapshot(LAYERS, 'file')
  expect(snapshot.layers.map(l => l.source)).toEqual([...SETTING_SOURCES])
  expect(snapshot.layers[0]!.keys.sort()).toEqual(['displayName', 'model', 'theme'])
  expect(snapshot.policyOrigin).toBe('file')
})

test('settings source labels, display order, and editability mirror the engine taxonomy', () => {
  // Source order: src/utils/settings/constants.ts:7-22.
  expect(SETTING_SOURCES).toEqual([
    'userSettings',
    'projectSettings',
    'localSettings',
    'flagSettings',
    'policySettings',
  ])
  expect(SETTING_SOURCE_PRECEDENCE).toEqual([...SETTING_SOURCES].reverse())

  // Display labels: src/utils/settings/constants.ts:46-64.
  for (const source of SETTING_SOURCES) {
    expect(SOURCE_LABEL[source]).toBe(getSourceDisplayName(source))
  }

  // Editability: src/utils/settings/constants.ts:180-185.
  const editableSources: ReadonlySet<SettingSource> = new Set<EditableSettingSource>([
    'userSettings',
    'projectSettings',
    'localSettings',
  ])
  const bySource = new Map(
    buildSettingsSnapshot(
      SETTING_SOURCES.map(source => ({
        source,
        origin: source,
        settings: { [source]: true },
      })),
      null,
    ).resolved.map(resolution => [resolution.source, resolution]),
  )
  for (const source of SETTING_SOURCES) {
    expect(bySource.get(source)?.editable).toBe(editableSources.has(source))
    expect(bySource.get(source)?.managed).toBe(source === 'policySettings')
  }
})

test('resolved is sorted by key for stable rendering', () => {
  const snapshot = buildSettingsSnapshot(LAYERS, null)
  const keys = snapshot.resolved.map(r => r.key)
  expect(keys).toEqual([...keys].sort((a, b) => a.localeCompare(b)))
})

test('empty layers → empty model, null policy origin', () => {
  const snapshot = buildSettingsSnapshot([], null)
  expect(snapshot.layers).toEqual([])
  expect(snapshot.resolved).toEqual([])
  expect(snapshot.policyOrigin).toBeNull()
})

test('the domain reads once at spawn — getSnapshot returns a stable reference', () => {
  // Captured at construction, not re-read (and not reset) per attach: the same
  // reference comes back every call (null === null if the env has no settings).
  const domain = createSidecarSettingsDomain()
  const first = domain.getSnapshot()
  const second = domain.getSnapshot()
  expect(first).toBe(second)
})

test('carries no secret material even when a source holds tokens (redaction proof)', () => {
  // A settings source whose VALUES contain credentials AND whose key names
  // collide with the secret guard's blocklist. The snapshot must expose neither.
  const withSecrets: SettingsSourceLayer[] = [
    {
      source: 'userSettings',
      origin: '/home/u/.cat-code/settings.json',
      settings: {
        apiKey: 'sk-live-DEADBEEF',
        env: { ANTHROPIC_API_KEY: 'sk-live-TOPSECRET' },
        apiKeyHelper: 'echo sk-live-HELPER',
        model: 'opus',
      },
    },
  ]
  const frame: SettingsSnapshotFrame = {
    kind: 'settings.snapshot',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'sess-1',
    settings: buildSettingsSnapshot(withSecrets, null),
  }

  // No secret VALUE serialized anywhere in the frame.
  const serialized = JSON.stringify(frame)
  expect(serialized).not.toContain('sk-live')
  expect(serialized).not.toContain('TOPSECRET')

  // The outbound secret guard passes: setting names ride as string values in
  // `resolved[].key`, never as object keys the guard inspects — so even a key
  // literally named `apiKey` does not block the frame.
  const scan = scanForSecrets(frame)
  expect(scan.ok).toBe(true)

  // The `apiKey` key name is still surfaced (as data), just not as a secret.
  const keys = frame.settings.resolved.map(r => r.key)
  expect(keys).toContain('apiKey')
})

/* ── P4-19 editableValues (bounded, non-secret) ─────────────────────────────── */

test('editableValues carries EVERY layer that sets an allowlisted key, winner first', () => {
  const layers: SettingsSourceLayer[] = [
    {
      source: 'userSettings',
      origin: '/home/u/.cat-code/settings.json',
      // includeCoAuthoredBy (editable) + a NON-editable key + a secret key +
      // effortLevel, which is a real schema key deliberately OUTSIDE the
      // allowlist (it is model-dependent; see settingsEditable.ts).
      settings: {
        includeCoAuthoredBy: false,
        reasoningDisplay: 'off',
        effortLevel: 'low',
        apiKey: 'sk-live-DEADBEEF',
        model: 'opus',
      },
    },
    {
      source: 'projectSettings',
      origin: '/repo/.cat-code/settings.json',
      // reasoningDisplay set higher-precedence than user → project wins.
      settings: { reasoningDisplay: 'raw' },
    },
  ]
  const snapshot = buildSettingsSnapshot(layers, null)
  const entriesFor = (key: string) =>
    snapshot.editableValues.filter(entry => entry.key === key)

  // A key only one layer sets rides once, with that layer's value + source.
  expect(entriesFor('includeCoAuthoredBy')).toEqual([
    { key: 'includeCoAuthoredBy', value: false, source: 'userSettings' },
  ])
  // The settings UI is scope-relative: a key set at TWO layers must carry both,
  // or the losing layer's row has no value to show at its own scope and loses
  // its editor. The winner stays FIRST, so the renderer's key-only lookup keeps
  // resolving to the resolved value.
  expect(entriesFor('reasoningDisplay')).toEqual([
    { key: 'reasoningDisplay', value: 'raw', source: 'projectSettings' },
    { key: 'reasoningDisplay', value: 'off', source: 'userSettings' },
  ])
  // `resolved` is unaffected: it still answers "which layer WINS this key", once.
  expect(
    snapshot.resolved.filter(entry => entry.key === 'reasoningDisplay'),
  ).toEqual([
    {
      key: 'reasoningDisplay',
      source: 'projectSettings',
      managed: false,
      editable: true,
    },
  ])
  // NON-editable / secret keys are NEVER in editableValues (only the allowlist).
  const byKey = new Map(snapshot.editableValues.map(e => [e.key, e]))
  expect(byKey.has('apiKey')).toBe(false)
  // `model` joined the allowlist with the default-model select (P4-34), so it
  // rides with its layer's real value — it is a preference, not a credential.
  expect(byKey.get('model')).toEqual({
    key: 'model',
    value: 'opus',
    source: 'userSettings',
  })
  // A key dropped FROM the allowlist stops crossing the wire entirely, even
  // though the layer above still sets it.
  expect(byKey.has('effortLevel')).toBe(false)
  // And no secret value serializes anywhere on the frame.
  expect(JSON.stringify(snapshot)).not.toContain('sk-live')
})

test('editableValues drops a mistyped on-disk value (never emits a bad shape)', () => {
  const layers: SettingsSourceLayer[] = [
    {
      source: 'userSettings',
      origin: '/home/u/.cat-code/settings.json',
      // A boolean key hand-edited to a string, and an int key set out of range.
      settings: { includeCoAuthoredBy: 'yes', cleanupPeriodDays: -5 },
    },
  ]
  const snapshot = buildSettingsSnapshot(layers, null)
  expect(snapshot.editableValues).toEqual([])
})

/* ── P4-19 the write path (SettingsUpdater-under-lock) ──────────────────────── */

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
let scratch: string | null = null

afterEach(() => {
  if (originalConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  }
  resetSettingsCache()
  if (scratch) {
    rmSync(scratch, { recursive: true, force: true })
    scratch = null
  }
})

/** Point userSettings at an isolated temp config home for a write test. */
function useTempConfigHome(): string {
  scratch = mkdtempSync(join(tmpdir(), 'p4-19-settings-'))
  process.env.CLAUDE_CONFIG_DIR = scratch
  resetSettingsCache()
  return join(scratch, 'settings.json')
}

test('user scope reads and writes user settings without layering an aliasing project', () => {
  scratch = mkdtempSync(join(tmpdir(), 'catcode-settings-home-'))
  const configRoot = join(scratch, '.cat-code')
  mkdirSync(configRoot)
  process.env.CLAUDE_CONFIG_DIR = configRoot
  writeFileSync(join(configRoot, 'settings.json'), JSON.stringify({ includeCoAuthoredBy: false }))
  writeFileSync(join(configRoot, 'settings.local.json'), JSON.stringify({ includeCoAuthoredBy: true }))
  const originalCwd = getOriginalCwd()
  try {
    setOriginalCwd(scratch)
    resetSettingsCache()
    const projectSnapshot = createSidecarSettingsDomain().getSnapshot()
    expect(projectSnapshot?.layers.map(layer => layer.source)).toContain('projectSettings')

    const userDomain = createSidecarSettingsDomain([], { userScope: true })
    const snapshot = userDomain.getSnapshot()
    expect(snapshot?.layers.map(layer => layer.source)).toEqual(['userSettings'])
    expect(snapshot?.resolved.find(row => row.key === 'includeCoAuthoredBy')?.source).toBe('userSettings')
    expect(userDomain.runVerb(write('projectSettings', 'includeCoAuthoredBy', true)).ok).toBe(false)
    expect(userDomain.runVerb(write('userSettings', 'includeCoAuthoredBy', true)).ok).toBe(true)
    expect(JSON.parse(readFileSync(join(configRoot, 'settings.json'), 'utf8')).includeCoAuthoredBy).toBe(true)
    expect(userDomain.getSnapshot()?.layers.map(layer => layer.source)).toEqual(['userSettings'])
  } finally {
    setOriginalCwd(originalCwd)
    resetSettingsCache()
  }
})

test('user scope excludes HOME project settings under a separate custom config root', () => {
  scratch = mkdtempSync(join(tmpdir(), 'catcode-settings-custom-'))
  const configRoot = join(scratch, 'custom-config')
  const projectRoot = join(scratch, '.cat-code')
  mkdirSync(configRoot)
  mkdirSync(projectRoot)
  process.env.CLAUDE_CONFIG_DIR = configRoot
  writeFileSync(join(configRoot, 'settings.json'), JSON.stringify({ includeCoAuthoredBy: false }))
  writeFileSync(join(projectRoot, 'settings.json'), JSON.stringify({ includeCoAuthoredBy: true }))
  const originalCwd = getOriginalCwd()
  try {
    setOriginalCwd(scratch)
    resetSettingsCache()
    expect(createSidecarSettingsDomain().getSnapshot()?.resolved.find(
      row => row.key === 'includeCoAuthoredBy',
    )?.source).toBe('projectSettings')
    const snapshot = createSidecarSettingsDomain([], { userScope: true }).getSnapshot()
    expect(snapshot?.layers.map(layer => layer.source)).toEqual(['userSettings'])
    expect(snapshot?.editableValues.find(row => row.key === 'includeCoAuthoredBy')).toEqual({
      key: 'includeCoAuthoredBy',
      value: false,
      source: 'userSettings',
    })
  } finally {
    setOriginalCwd(originalCwd)
    resetSettingsCache()
  }
})

const write = (
  source: EditableSettingSource,
  key: string,
  value: boolean | string | number,
): SettingsVerbMessage => ({
  type: 'settings.setValue',
  requestId: 'r-1',
  source,
  key,
  value,
})

for (const [key, nextValue] of [
  ['includeCoAuthoredBy', false],
  ['autoModeFastMode', true],
] as const) {
  test(`runVerb persists ${key} and the re-read reflects value + provenance`, () => {
    const settingsFile = useTempConfigHome()
    writeFileSync(settingsFile, JSON.stringify({ fastMode: false }))
    const domain = createSidecarSettingsDomain()

    const result = domain.runVerb(write('userSettings', key, nextValue))
    expect(result).toEqual({ ok: true, message: `Updated ${key}.`, changed: true })

    // Persisted verbatim on disk.
    const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
    expect(onDisk[key]).toBe(nextValue)
    expect(onDisk.fastMode).toBe(false)

    // The domain's re-read snapshot reflects the value + userSettings provenance.
    const snapshot = domain.getSnapshot()
    const value = snapshot?.editableValues.find(e => e.key === key)
    expect(value).toEqual({
      key,
      value: nextValue,
      source: 'userSettings',
    })
    const resolution = snapshot?.resolved.find(r => r.key === key)
    expect(resolution).toMatchObject({ source: 'userSettings', editable: true, managed: false })
  })
}

test('two sequential writes read-modify-write under lock — no lost update', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  expect(domain.runVerb(write('userSettings', 'includeCoAuthoredBy', false)).ok).toBe(true)
  // The second write recomputes from the FRESH on-disk read (SettingsUpdater
  // form) — the first write's key must survive, not be clobbered.
  expect(domain.runVerb(write('userSettings', 'fastMode', true)).ok).toBe(true)

  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect(onDisk.includeCoAuthoredBy).toBe(false)
  expect(onDisk.fastMode).toBe(true)
})

test('an external writer between two runVerb calls is not silently erased', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  // A's first write. The domain's post-write readSettingsSnapshotOnce()
  // (settingsDomain.ts) re-reads the file and re-populates the process-local
  // parse cache with A's own write — this is what re-arms the staleness
  // window even though updateSettingsForSource resets its cache on write.
  expect(
    domain.runVerb(write('userSettings', 'includeCoAuthoredBy', false)).ok,
  ).toBe(true)

  // An EXTERNAL writer — a different process/session in reality — writes the
  // settings file directly, bypassing this domain's lock and cache
  // invalidation entirely (mirrors a concurrent sidecar/session on the same
  // config dir).
  const external = { respectGitignore: true, fastMode: true }
  writeFileSync(settingsFile, JSON.stringify(external, null, 2) + '\n')

  // A's second write must read genuinely fresh from disk under the lock, not
  // the stale process-local cache re-armed by the first write's post-write
  // re-read. Before the fix, this silently drops the external write.
  const result = domain.runVerb(
    write('userSettings', 'alwaysThinkingEnabled', false),
  )
  expect(result.ok).toBe(true)

  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect(onDisk.fastMode).toBe(true)
  expect(onDisk.respectGitignore).toBe(true)
  expect(onDisk.alwaysThinkingEnabled).toBe(false)
})

test('runVerb validates enum + int values and rejects out-of-set / out-of-range', () => {
  useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  expect(domain.runVerb(write('userSettings', 'reasoningDisplay', 'raw')).ok).toBe(true)
  expect(domain.runVerb(write('userSettings', 'reasoningDisplay', 'ludicrous')).ok).toBe(false)
  // Off the allowlist: rejected on the key, before any value check.
  expect(domain.runVerb(write('userSettings', 'effortLevel', 'high')).ok).toBe(false)
  expect(domain.runVerb(write('userSettings', 'cleanupPeriodDays', 30)).ok).toBe(true)
  expect(domain.runVerb(write('userSettings', 'cleanupPeriodDays', -1)).ok).toBe(false)
  expect(domain.runVerb(write('userSettings', 'cleanupPeriodDays', 1.5)).ok).toBe(false)
})

test('runVerb rejects a non-editable key, a mistyped value, and a non-editable source', () => {
  useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  // Not in the allowlist.
  const unknown = domain.runVerb(write('userSettings', 'apiKey', 'sk-live-X'))
  expect(unknown.ok).toBe(false)
  expect(unknown.changed).toBe(false)

  // Boolean key, string value.
  expect(domain.runVerb(write('userSettings', 'fastMode', 'on')).ok).toBe(false)

  // Non-editable source (policy) is refused before any disk touch.
  const managed = domain.runVerb({
    type: 'settings.setValue',
    requestId: 'r',
    source: 'policySettings' as EditableSettingSource,
    key: 'fastMode',
    value: true,
  })
  expect(managed.ok).toBe(false)
  expect(managed.changed).toBe(false)
})

/* ── P4-19 dynamic-enum (output style) — availableOptions read-seam ──────────── */

const OUTPUT_STYLE_OPTIONS: AvailableSettingOptions = [
  {
    key: 'outputStyle',
    options: [
      { value: 'default', label: 'Default' },
      { value: 'Explanatory', label: 'Explanatory', description: 'Explains choices' },
    ],
  },
]

test('buildSettingsSnapshot carries availableOptions through (default [])', () => {
  expect(buildSettingsSnapshot([], null).availableOptions).toEqual([])
  const snapshot = buildSettingsSnapshot([], null, OUTPUT_STYLE_OPTIONS)
  expect(snapshot.availableOptions).toEqual(OUTPUT_STYLE_OPTIONS)
})

test('a dynamic-enum write is membership-checked against the captured options', () => {
  useTempConfigHome()
  const domain = createSidecarSettingsDomain(OUTPUT_STYLE_OPTIONS)

  // In the captured live set → accepted.
  expect(domain.runVerb(write('userSettings', 'outputStyle', 'Explanatory')).ok).toBe(
    true,
  )
  // Not in the set → rejected at the closed gate, never written.
  const bad = domain.runVerb(write('userSettings', 'outputStyle', 'Nope'))
  expect(bad.ok).toBe(false)
  expect(bad.changed).toBe(false)
})

test('a dynamic-enum write fails closed when no options were captured', () => {
  useTempConfigHome()
  // Domain built WITHOUT options (e.g. the registry read failed at spawn).
  const domain = createSidecarSettingsDomain()
  const result = domain.runVerb(write('userSettings', 'outputStyle', 'default'))
  expect(result.ok).toBe(false)
  expect(result.changed).toBe(false)
})

test('refreshAvailableOptions replaces model choices without changing settings values or layers', async () => {
  useTempConfigHome()
  const initialOptions: AvailableSettingOptions = [
    { key: 'model', options: [{ value: 'provider-a-model', label: 'Provider A' }] },
  ]
  const refreshedOptions: AvailableSettingOptions = [
    {
      key: 'model',
      options: [
        { value: 'provider-a-model', label: 'Provider A' },
        { value: 'provider-b-model', label: 'Provider B' },
      ],
    },
  ]
  const domain = createSidecarSettingsDomain(initialOptions, {
    reloadAvailableOptions: async () => refreshedOptions,
  })
  expect(
    domain.runVerb(write('userSettings', 'model', 'provider-a-model')).ok,
  ).toBe(true)
  const before = domain.getSnapshot()

  await domain.refreshAvailableOptions()
  const after = domain.getSnapshot()

  expect(after?.availableOptions).toEqual(refreshedOptions)
  expect(after?.layers).toEqual(before?.layers)
  expect(after?.resolved).toEqual(before?.resolved)
  expect(after?.editableValues).toEqual(before?.editableValues)
})

test('runVerb persists an output-style write and the re-read reflects value + provenance', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain(OUTPUT_STYLE_OPTIONS)

  expect(domain.runVerb(write('userSettings', 'outputStyle', 'Explanatory')).ok).toBe(
    true,
  )
  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect(onDisk.outputStyle).toBe('Explanatory')

  const snapshot = domain.getSnapshot()
  const value = snapshot?.editableValues.find(e => e.key === 'outputStyle')
  expect(value).toEqual({
    key: 'outputStyle',
    value: 'Explanatory',
    source: 'userSettings',
  })
})

/* ── default-model select + the engine-default token (P4-34) ──────────────── */

const MODEL_OPTIONS: AvailableSettingOptions = [
  {
    key: 'model',
    options: [
      { value: SETTINGS_ENGINE_DEFAULT, label: 'Default (recommended)' },
      { value: 'opus', label: 'Opus' },
      { value: 'sonnet', label: 'Sonnet' },
    ],
  },
]

test('a model write persists the chosen model id', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain(MODEL_OPTIONS)

  expect(domain.runVerb(write('userSettings', 'model', 'opus')).ok).toBe(true)
  expect(JSON.parse(readFileSync(settingsFile, 'utf8')).model).toBe('opus')
})

test('choosing the engine default REMOVES the key rather than writing the token', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain(MODEL_OPTIONS)

  expect(domain.runVerb(write('userSettings', 'model', 'opus')).ok).toBe(true)
  const result = domain.runVerb(
    write('userSettings', 'model', SETTINGS_ENGINE_DEFAULT),
  )
  expect(result).toEqual({
    ok: true,
    message: 'Cleared model.',
    changed: true,
  })

  // The override is GONE — not the token, not an empty string. A settings file
  // holding the token would be a model id no engine knows.
  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect('model' in onDisk).toBe(false)
  expect(readFileSync(settingsFile, 'utf8')).not.toContain(
    SETTINGS_ENGINE_DEFAULT,
  )
  expect(
    domain.getSnapshot()?.editableValues.some(e => e.key === 'model'),
  ).toBe(false)
})

test('clearing one key leaves the other keys in the same file alone', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain(MODEL_OPTIONS)

  expect(domain.runVerb(write('userSettings', 'model', 'sonnet')).ok).toBe(true)
  expect(
    domain.runVerb(write('userSettings', 'includeCoAuthoredBy', false)).ok,
  ).toBe(true)
  expect(
    domain.runVerb(write('userSettings', 'model', SETTINGS_ENGINE_DEFAULT)).ok,
  ).toBe(true)

  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect('model' in onDisk).toBe(false)
  expect(onDisk.includeCoAuthoredBy).toBe(false)
})

test('the engine-default token is still membership-gated, like any other option', () => {
  useTempConfigHome()
  // A domain whose captured model options do NOT offer the token (e.g. a
  // registry that reported only concrete ids) must refuse to clear.
  const domain = createSidecarSettingsDomain([
    { key: 'model', options: [{ value: 'opus', label: 'Opus' }] },
  ])
  const result = domain.runVerb(
    write('userSettings', 'model', SETTINGS_ENGINE_DEFAULT),
  )
  expect(result.ok).toBe(false)
  expect(result.changed).toBe(false)
  // The message reaches a toast, so it must not echo the reserved token back at
  // the user as if it were a model name (CLAUDE.md §7).
  expect(result.message).not.toContain(SETTINGS_ENGINE_DEFAULT)
})

/* ── P4-41 reset-to-default: the generic clear channel (`value: null`) ─────── */

/** A CLEAR request: the same verb, with `null` where a value would go. */
const clear = (
  source: EditableSettingSource,
  key: string,
): SettingsVerbMessage => ({
  type: 'settings.setValue',
  requestId: 'r-clear',
  source,
  key,
  value: null,
})

test('P4-41 — a clear REMOVES the key for every control kind, not writes its default', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain([
    ...MODEL_OPTIONS,
    ...OUTPUT_STYLE_OPTIONS,
  ])

  // One key per control kind: boolean, enum, int, dynamic-enum ×2.
  expect(domain.runVerb(write('userSettings', 'fastMode', true)).ok).toBe(true)
  expect(
    domain.runVerb(write('userSettings', 'reasoningDisplay', 'raw')).ok,
  ).toBe(true)
  expect(
    domain.runVerb(write('userSettings', 'cleanupPeriodDays', 7)).ok,
  ).toBe(true)
  expect(domain.runVerb(write('userSettings', 'model', 'opus')).ok).toBe(true)
  expect(
    domain.runVerb(write('userSettings', 'outputStyle', 'Explanatory')).ok,
  ).toBe(true)

  for (const key of [
    'fastMode',
    'reasoningDisplay',
    'cleanupPeriodDays',
    'model',
    'outputStyle',
  ]) {
    const result = domain.runVerb(clear('userSettings', key))
    expect(result).toEqual({
      ok: true,
      message: `Cleared ${key}.`,
      changed: true,
    })
  }

  // The keys are GONE, not re-written at their defaults. `cleanupPeriodDays`
  // takes part in the generic reset like any other int key and nothing else —
  // its retention domain and its destructive-`0` confirmation are audit 5a.
  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  for (const key of [
    'fastMode',
    'reasoningDisplay',
    'cleanupPeriodDays',
    'model',
    'outputStyle',
  ]) {
    expect(key in onDisk).toBe(false)
    expect(domain.getSnapshot()?.editableValues.some(e => e.key === key)).toBe(
      false,
    )
  }
})

test('P4-41 — a clear leaves every other key in the same file alone', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  expect(domain.runVerb(write('userSettings', 'fastMode', true)).ok).toBe(true)
  expect(
    domain.runVerb(write('userSettings', 'cleanupPeriodDays', 90)).ok,
  ).toBe(true)
  expect(domain.runVerb(clear('userSettings', 'fastMode')).ok).toBe(true)

  const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect('fastMode' in onDisk).toBe(false)
  expect(onDisk.cleanupPeriodDays).toBe(90)
})

test('P4-41 — a clear obeys the SAME key and source allowlists as a write', () => {
  useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  // Off the editable-key allowlist: refused on the key, before any disk touch.
  const unknown = domain.runVerb(clear('userSettings', 'apiKey'))
  expect(unknown.ok).toBe(false)
  expect(unknown.changed).toBe(false)

  // A read-only layer can no more be cleared than written.
  const managed = domain.runVerb(
    clear('policySettings' as EditableSettingSource, 'fastMode'),
  )
  expect(managed.ok).toBe(false)
  expect(managed.changed).toBe(false)
})

test('P4-41 — a clear needs no captured options, unlike a dynamic-enum write', () => {
  const settingsFile = useTempConfigHome()
  // A domain whose registry read failed at spawn: it cannot accept a WRITE to a
  // dynamic-enum key (nothing to membership-check against), but removing the key
  // names no option, so the operator is never stranded with an unremovable
  // override just because a registry was unreadable.
  const domain = createSidecarSettingsDomain(OUTPUT_STYLE_OPTIONS)
  expect(
    domain.runVerb(write('userSettings', 'outputStyle', 'Explanatory')).ok,
  ).toBe(true)

  const optionless = createSidecarSettingsDomain()
  expect(optionless.runVerb(write('userSettings', 'outputStyle', 'default')).ok).toBe(
    false,
  )
  expect(optionless.runVerb(clear('userSettings', 'outputStyle')).ok).toBe(true)
  expect('outputStyle' in JSON.parse(readFileSync(settingsFile, 'utf8'))).toBe(
    false,
  )
})

test('P4-41 — clearing an absent key is a no-op write, never an error', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain()

  // Nothing set it, so the reset affordance should not be on screen at all; if a
  // stale frame arrives anyway the file must simply stay without the key.
  expect(domain.runVerb(clear('userSettings', 'fastMode')).ok).toBe(true)
  expect('fastMode' in JSON.parse(readFileSync(settingsFile, 'utf8'))).toBe(false)
})

test('P4-41 — null is never WRITTEN, whatever the control kind', () => {
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain([
    ...MODEL_OPTIONS,
    ...OUTPUT_STYLE_OPTIONS,
  ])
  for (const key of ['fastMode', 'reasoningDisplay', 'cleanupPeriodDays', 'model']) {
    expect(domain.runVerb(clear('userSettings', key)).ok).toBe(true)
  }
  // The distinguishability claim, checked against the bytes: `null` is the
  // remove request and can never land as a value.
  expect(readFileSync(settingsFile, 'utf8')).not.toContain('null')
})

test('P4-41 — the reserved token can never be captured as a live style option', async () => {
  // The one collision an in-band string sentinel admits: a style NAMED after the
  // token would be offered as a choice whose write clears the key. The capture
  // filters it, so the sidecar's two removal routes stay unambiguous.
  const styleDir = mkdtempSync(join(tmpdir(), 'p4-41-styles-'))
  scratch = styleDir
  process.env.CLAUDE_CONFIG_DIR = styleDir
  resetSettingsCache()
  mkdirSync(join(styleDir, 'output-styles'), { recursive: true })
  writeFileSync(
    join(styleDir, 'output-styles', `${SETTINGS_ENGINE_DEFAULT}.md`),
    '---\ndescription: collide\n---\nbody\n',
  )
  const available = await loadAvailableSettingOptions(styleDir)
  const bucket = available.find(entry => entry.key === 'outputStyle')
  expect(
    bucket?.options.some(option => option.value === SETTINGS_ENGINE_DEFAULT),
  ).toBe(false)
})

test('availableOptions carries no secret material (secretGuard-clean)', () => {
  const frame: SettingsSnapshotFrame = {
    kind: 'settings.snapshot',
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'sess-1',
    settings: buildSettingsSnapshot([], null, OUTPUT_STYLE_OPTIONS),
  }
  // The new field passes the same outbound guard as every other snapshot field:
  // it carries only option names + short descriptions, never a credential.
  const scan = scanForSecrets(frame)
  expect(scan.ok).toBe(true)
  // Option values ride as data on the frame.
  expect(JSON.stringify(frame)).toContain('Explanatory')
})

test('loadAvailableSettingOptions reads the REAL output-style registry (live path)', async () => {
  // Live path — not a fixture: this exercises the engine's own
  // `getAllOutputStyles`, the SAME registry the running engine resolves
  // `settings.outputStyle` from (outputStyles.ts:183-213).
  const available = await loadAvailableSettingOptions(process.cwd())
  const bucket = available.find(entry => entry.key === 'outputStyle')
  expect(bucket).toBeDefined()
  const values = new Set(bucket!.options.map(option => option.value))
  // The three engine built-ins are always present (outputStyles.ts:43-137).
  expect(values.has('default')).toBe(true)
  expect(values.has('Explanatory')).toBe(true)
  expect(values.has('Learning')).toBe(true)
  // 'default' is labeled "Default" (Settings.jsx:364 parity).
  expect(bucket!.options.find(option => option.value === 'default')?.label).toBe(
    'Default',
  )
})

/* ── CC-13 `permissions.defaultMode` — the settings-backed default mode ────── */

test('CC-13: permissionDefaultMode resolves to the highest-precedence layer that sets it', () => {
  const layers: SettingsSourceLayer[] = [
    {
      source: 'userSettings',
      origin: '/home/u/.cat-code/settings.json',
      settings: { permissions: { defaultMode: 'plan' } },
    },
    {
      source: 'localSettings',
      origin: '/repo/.cat-code/settings.local.json',
      settings: { permissions: { defaultMode: 'acceptEdits' } },
    },
  ]
  expect(buildSettingsSnapshot(layers, null).permissionDefaultMode).toEqual({
    value: 'acceptEdits',
    source: 'localSettings',
  })
})

test('CC-13: a higher layer touching `permissions` does NOT hide a lower defaultMode', () => {
  // The engine deep-merges settings (mergeWith + settingsMergeCustomizer,
  // settings.ts:848), so a nested scalar is overridden per-key. A layer that
  // sets only `permissions.allow` must not shadow a lower layer's defaultMode —
  // which is exactly what resolving this on the top-level `seen` set would do.
  const layers: SettingsSourceLayer[] = [
    {
      source: 'userSettings',
      origin: '/home/u/.cat-code/settings.json',
      settings: { permissions: { defaultMode: 'plan' } },
    },
    {
      source: 'policySettings',
      origin: '/Library/Managed/managed-settings.json',
      settings: { permissions: { allow: ['Bash(ls)'] } },
    },
  ]
  const snapshot = buildSettingsSnapshot(layers, 'file')
  expect(snapshot.permissionDefaultMode).toEqual({
    value: 'plan',
    source: 'userSettings',
  })
  // The top-level `permissions` key still resolves to the policy layer — the two
  // axes are independent, and that is the point.
  expect(
    snapshot.resolved.find(entry => entry.key === 'permissions')?.source,
  ).toBe('policySettings')
})

test('CC-13: permissionDefaultMode is ABSENT when unset, or shaped wrong on disk', () => {
  // Unset everywhere → the field is omitted (renderer shows "not set").
  expect(buildSettingsSnapshot(LAYERS, 'file').permissionDefaultMode).toBeUndefined()
  // `permissions` present but without defaultMode.
  expect(
    buildSettingsSnapshot(
      [
        {
          source: 'userSettings',
          origin: '/home/u/.cat-code/settings.json',
          settings: { permissions: { allow: ['Read'] } },
        },
      ],
      null,
    ).permissionDefaultMode,
  ).toBeUndefined()
  // Hand-edited to a non-string / empty string → never emitted as a bad shape.
  for (const bad of [42, null, '', { nested: true }]) {
    expect(
      buildSettingsSnapshot(
        [
          {
            source: 'userSettings',
            origin: '/home/u/.cat-code/settings.json',
            settings: { permissions: { defaultMode: bad } },
          },
        ],
        null,
      ).permissionDefaultMode,
    ).toBeUndefined()
  }
})

test('the starting mode can be saved for the user, but never as Bypass and never into a project', async () => {
  // T6b / PERMISSION-BOUNDARY.md §3: a compromised renderer that could persist
  // Bypass would disarm every later session.
  const settingsFile = useTempConfigHome()
  const domain = createSidecarSettingsDomain(await loadAvailableSettingOptions(process.cwd()))
  const save = (source: string, value: string | null, key = 'permissions.defaultMode') =>
    domain.runVerb({ type: 'settings.setValue', requestId: 'mode', source: source as EditableSettingSource, key, value })
  for (const mode of ['bypassPermissions', 'dontAsk', 'bubble', '']) {
    expect(save('userSettings', mode)).toMatchObject({ ok: false, changed: false })
  }
  for (const source of ['projectSettings', 'localSettings']) {
    expect(save(source, 'plan')).toMatchObject({ ok: false, changed: false })
    expect(save(source, 'sonnet', 'autoMode.model')).toMatchObject({ ok: false, changed: false })
  }
  expect(() => readFileSync(settingsFile, 'utf8')).toThrow()

  writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }))
  resetSettingsCache()
  expect(save('userSettings', 'plan').ok).toBe(true)
  const onDisk = () => JSON.parse(readFileSync(settingsFile, 'utf8'))
  expect(onDisk()).toEqual({ permissions: { allow: ['Bash(ls)'], defaultMode: 'plan' } })
  expect(domain.getSnapshot()?.editableValues).toContainEqual(
    { key: 'permissions.defaultMode', value: 'plan', source: 'userSettings' })
  expect(save('userSettings', null).ok).toBe(true)
  expect(onDisk()).toEqual({ permissions: { allow: ['Bash(ls)'] } })
})

test('CC-13: the LIVE path reads permissions.defaultMode through the engine reader', () => {
  // Not a fixture: a real settings.json read by the engine's own
  // `getSettingsForSource` inside `createSidecarSettingsDomain`.
  const settingsFile = useTempConfigHome()
  writeFileSync(
    settingsFile,
    JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }),
  )
  resetSettingsCache()

  const snapshot = createSidecarSettingsDomain().getSnapshot()
  expect(snapshot?.permissionDefaultMode).toEqual({
    value: 'acceptEdits',
    source: 'userSettings',
  })
  // Still carries no secret material.
  expect(scanForSecrets(snapshot).ok).toBe(true)
})
