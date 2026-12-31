import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SIDECAR_RUNTIME_ARGS } from '../main/mainDecisions.js'
import { runSettingsWriteWorker } from '../main/settingsWriteRunner.js'

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

test('settings write persists to the named project with no chat session', async () => {
  const cwd = temp('catcode-settings-write-project-')
  const configHome = temp('catcode-settings-write-config-')
  const result = await runSettingsWriteWorker({
    command: process.execPath,
    args: ['run', join(import.meta.dir, 'settingsWriteWorker.ts')],
    cwd,
    env: {
      CLAUDE_CONFIG_DIR: configHome,
      HOME: configHome,
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
    },
    request: {
      type: 'settings-write',
      version: 1,
      verb: {
        type: 'settings.setValue',
        requestId: 'save-without-session',
        source: 'projectSettings',
        key: 'includeCoAuthoredBy',
        value: false,
      },
    },
  })
  expect(result).toEqual({
    type: 'settings-write-result',
    version: 1,
    requestId: 'save-without-session',
    ok: true,
    changed: true,
    message: 'Setting saved.',
  })
  const saved = JSON.parse(readFileSync(join(cwd, '.cat-code', 'settings.json'), 'utf8'))
  expect(saved.includeCoAuthoredBy).toBe(false)
}, 60_000)

test('user settings outside the flat file are saved without disturbing what is beside them', async () => {
  const cwd = temp('catcode-settings-write-project-')
  const configHome = temp('catcode-settings-write-config-')
  const settingsPath = join(configHome, 'settings.json')
  // A saved Auto mode is only valid under the chats' feature flags. Without them
  // this whole permissions block reads as absent and the next write drops it.
  const permissions = { allow: ['Bash(ls)'], deny: ['Read(./secret)'], defaultMode: 'auto' }
  writeFileSync(settingsPath, JSON.stringify({ permissions, autoMode: { allow: ['tests'] } }))
  writeFileSync(join(configHome, '.cat-code.json'), JSON.stringify({ lastUsedProvider: 'anthropic' }))
  // A saved Codex account is what makes GPT models selectable.
  mkdirSync(join(configHome, 'codex-vault', 'accounts'), { recursive: true })
  writeFileSync(join(configHome, 'codex-vault', 'accounts', 'fake-account.json'), JSON.stringify({
    account_id: 'fake-account', alias: 'fake',
    tokens: { access_token: 'fake', refresh_token: 'fake', account_id: 'fake-account', expires_at: Date.now() + 3_600_000 },
  }))
  const save = async (key: string, value: string | boolean) => (await runSettingsWriteWorker({
    command: process.execPath,
    args: [...SIDECAR_RUNTIME_ARGS, join(import.meta.dir, 'settingsWriteWorker.ts')],
    cwd,
    env: { CLAUDE_CONFIG_DIR: configHome, HOME: configHome, ANTHROPIC_API_KEY: 'test-anthropic-api-key', OPENAI_API_KEY: '',
      // Under test mode the global config stays in memory and is never written.
      NODE_ENV: 'production' },
    request: { type: 'settings-write', version: 1, verb: {
      type: 'settings.setValue', requestId: key, source: 'userSettings', key, value } },
  }))?.ok
  const settings = () => JSON.parse(readFileSync(settingsPath, 'utf8'))
  const config = () => JSON.parse(readFileSync(join(configHome, '.cat-code.json'), 'utf8'))

  expect(await save('language', 'Thai')).toBe(true)
  expect(settings()).toEqual({ permissions, autoMode: { allow: ['tests'] }, language: 'Thai' })
  expect(await save('autoMode.model', 'sonnet')).toBe(true)
  expect(settings().autoMode).toEqual({ allow: ['tests'], model: 'sonnet' })
  expect(await save('model', 'gpt-6.3-astra')).toBe(true)
  expect(await save('permissions.defaultMode', 'bypassPermissions')).toBe(false)
  expect(settings().permissions).toEqual(permissions)

  expect(await save('autoCompactEnabled', false)).toBe(true)
  expect(await save('modelEffort', 'haiku ultra')).toBe(false)
  expect(await save('modelEffort', 'gpt-6.2-sol ultra')).toBe(true)
  expect(config()).toMatchObject({ autoCompactEnabled: false, lastUsedProvider: 'anthropic',
    desktopModelMemory: { effortByModel: { 'gpt-6.2-sol': 'ultra' } } })
}, 120_000)
