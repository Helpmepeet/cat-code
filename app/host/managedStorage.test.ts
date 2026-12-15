import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ManagedStorage } from './managedStorage.js'

const tempRoots: string[] = []

afterEach(() => {
  for (const path of tempRoots.splice(0)) rmSync(path, { recursive: true, force: true })
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'cat-code-managed-storage-'))
  tempRoots.push(root)
  const storage = new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir: join(root, 'config-home', 'chat-workspaces'),
  })
  return { root, storage }
}

test('a storage id keeps one owned folder across host instances and supports shared branch identities', () => {
  const { root, storage } = setup()
  const created = storage.create()
  expect(created.ok).toBe(true)
  if (!created.ok) return
  expect(existsSync(join(created.cwd, 'tmp'))).toBe(true)

  const sourceAppId = randomUUID()
  const sourceEngineId = randomUUID()
  const branchAppId = randomUUID()
  const branchEngineId = randomUUID()
  expect(storage.recordSessionIdentity(created.binding, sourceAppId, sourceEngineId)).toBe(true)
  expect(storage.recordSessionIdentity(created.binding, branchAppId, branchEngineId)).toBe(true)

  const restartedHost = new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir: join(root, 'config-home', 'chat-workspaces'),
  })
  expect(restartedHost.resolve(created.binding)).toEqual({
    ok: true,
    cwd: created.cwd,
    binding: created.binding,
  })
  expect(restartedHost.findByEngineSession(sourceEngineId)?.appSessionId).toBe(sourceAppId)
  expect(restartedHost.findByEngineSession(branchEngineId)?.appSessionId).toBe(branchAppId)
})

test('a legacy dev root remains owned while another app profile creates its own root', () => {
  const { root, storage: devStorage } = setup()
  const dev = devStorage.create()
  expect(dev.ok).toBe(true)
  if (!dev.ok) return
  const appId = randomUUID()
  const engineId = randomUUID()
  expect(devStorage.recordSessionIdentity(dev.binding, appId, engineId)).toBe(true)

  const ownershipDir = join(root, 'config-home', 'chat-workspaces')
  const scopedRecord = readdirSync(ownershipDir).find(name => name.startsWith('managed-storage-root-'))
  expect(scopedRecord).toBeDefined()
  if (!scopedRecord) return
  renameSync(join(ownershipDir, scopedRecord), join(ownershipDir, 'managed-storage-root.json'))

  const installedStorage = new ManagedStorage({
    appDataBase: join(root, 'installed-user-data'),
    ownershipDir,
  })
  const installed = installedStorage.create()
  expect(installed.ok).toBe(true)
  if (!installed.ok) return
  expect(installed.cwd.startsWith(join(realpathSync(root), 'installed-user-data', 'Chat Files'))).toBe(true)
  expect(installed.binding.storageRootId).not.toBe(dev.binding.storageRootId)
  expect(installedStorage.resolve(dev.binding)).toEqual({ ok: false, reason: 'invalid' })
  expect(installedStorage.hasSessionIdentity(dev.binding, appId, engineId)).toBe(false)

  const restartedDev = new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir,
  })
  expect(restartedDev.resolve(dev.binding)).toEqual({ ok: true, cwd: dev.cwd, binding: dev.binding })
  expect(restartedDev.findByEngineSession(engineId)?.appSessionId).toBe(appId)
  expect(restartedDev.hasSessionIdentity(dev.binding, appId, engineId)).toBe(true)
  expect(restartedDev.create().ok).toBe(true)
  expect(new ManagedStorage({
    appDataBase: join(root, 'installed-user-data'),
    ownershipDir,
  }).resolve(installed.binding).ok).toBe(true)
})

test('session identity cannot cross app-data profiles sharing ownership records', () => {
  const { root, storage } = setup()
  const created = storage.create()
  if (!created.ok) throw new Error('expected managed chat')
  const appId = randomUUID()
  const engineId = randomUUID()
  expect(storage.recordSessionIdentity(created.binding, appId, engineId)).toBe(true)
  const other = new ManagedStorage({
    appDataBase: join(root, 'other-user-data'),
    ownershipDir: join(root, 'config-home', 'chat-workspaces'),
  })
  expect(other.hasSessionIdentity(created.binding, appId, engineId)).toBe(false)
  expect(other.wasRecreated(created.binding)).toBe(false)
  expect(storage.hasSessionIdentity(created.binding, appId, engineId)).toBe(true)
})

test('an invalid profile root record is not replaced by the legacy record', () => {
  const { root, storage } = setup()
  const created = storage.create()
  expect(created.ok).toBe(true)
  const ownershipDir = join(root, 'config-home', 'chat-workspaces')
  const scopedRecord = readdirSync(ownershipDir).find(name => name.startsWith('managed-storage-root-'))
  expect(scopedRecord).toBeDefined()
  if (!scopedRecord) return
  renameSync(join(ownershipDir, scopedRecord), join(ownershipDir, 'managed-storage-root.json'))
  symlinkSync(join(ownershipDir, 'managed-storage-root.json'), join(ownershipDir, scopedRecord))
  expect(storage.create()).toEqual({ ok: false, reason: 'invalid' })
  expect(storage.createBindingRepairLookup()).toBeUndefined()
})

test('binding repair keeps duplicate engine order and checks the owner record and folder', () => {
  const { root, storage } = setup()
  const a = storage.create()
  const b = storage.create()
  if (!a.ok || !b.ok) throw new Error('expected managed chats')
  const storageRootId = a.binding.storageRootId
  const ownerDir = join(root, 'config-home', 'chat-workspaces', 'managed-storage', storageRootId)
  const [first, second] = readdirSync(ownerDir).map(file => file === `${a.binding.storageId}.json` ? a : b)
  const engineId = randomUUID()
  const firstAppId = randomUUID()
  const secondAppId = randomUUID()
  expect(storage.recordSessionIdentity(first.binding, firstAppId, engineId)).toBe(true)
  expect(storage.recordSessionIdentity(second.binding, secondAppId, engineId)).toBe(true)
  const lookup = storage.createBindingRepairLookup()
  if (!lookup) throw new Error('expected a validated managed root')

  // The second cwd is plausible but cannot select the second owner over the first.
  expect(lookup(second.cwd, engineId)?.appSessionId).toBe(firstAppId)
  expect(lookup(second.cwd, randomUUID())).toBeUndefined()
  const ownerPath = join(ownerDir, `${first.binding.storageId}.json`)
  const owner = readFileSync(ownerPath, 'utf8')
  writeFileSync(ownerPath, JSON.stringify({ ...JSON.parse(owner), storageId: second.binding.storageId }))
  expect(lookup(second.cwd, engineId)?.appSessionId).toBe(secondAppId)

  writeFileSync(ownerPath, owner)
  rmSync(first.cwd, { recursive: true })
  // Missing folders can still win, but a symbolic link cannot.
  expect(lookup(second.cwd, engineId)?.appSessionId).toBe(firstAppId)
  symlinkSync(second.cwd, first.cwd)
  expect(lookup(second.cwd, engineId)?.appSessionId).toBe(secondAppId)

  rmSync(first.cwd)
  renameSync(ownerPath, `${ownerPath}.backup`)
  symlinkSync(`${ownerPath}.backup`, ownerPath)
  expect(lookup(second.cwd, engineId)?.appSessionId).toBe(secondAppId)
})

test('only an actually missing managed folder can be explicitly recreated', () => {
  const { root, storage } = setup()
  const created = storage.create()
  expect(created.ok).toBe(true)
  if (!created.ok) return
  rmSync(created.cwd, { recursive: true, force: true })

  expect(storage.resolve(created.binding)).toEqual({ ok: false, reason: 'missing' })
  expect(storage.wasRecreated(created.binding)).toBe(false)
  const recreated = storage.recreate(created.binding)
  expect(recreated.ok).toBe(true)
  if (!recreated.ok) return
  expect(recreated.cwd).toBe(created.cwd)
  expect(storage.wasRecreated(created.binding)).toBe(true)
  expect(new ManagedStorage({
    appDataBase: join(root, 'user-data'),
    ownershipDir: join(root, 'config-home', 'chat-workspaces'),
  }).wasRecreated(created.binding)).toBe(true)

  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'untouched')
  rmSync(created.cwd, { recursive: true, force: true })
  symlinkSync(outside, created.cwd)
  expect(storage.resolve(created.binding)).toEqual({ ok: false, reason: 'invalid' })
  expect(storage.recreate(created.binding)).toEqual({ ok: false, reason: 'invalid' })
})

test('an ownership writer with an older snapshot cannot erase the separate recreation marker', () => {
  const { root, storage } = setup()
  const created = storage.create()
  if (!created.ok) throw new Error('expected managed chat')
  const appId = randomUUID()
  const engineId = randomUUID()
  expect(storage.recordSessionIdentity(created.binding, appId, engineId)).toBe(true)
  const ownerPath = join(root, 'config-home', 'chat-workspaces', 'managed-storage',
    created.binding.storageRootId, `${created.binding.storageId}.json`)
  const stalePath = `${ownerPath}.stale`
  writeFileSync(stalePath, readFileSync(ownerPath))
  rmSync(created.cwd, { recursive: true, force: true })
  expect(storage.recreate(created.binding).ok).toBe(true)
  expect(JSON.parse(readFileSync(ownerPath, 'utf8')).folderRecreated).toBeUndefined()
  // Simulate the final rename of a cross-process identity writer that read its
  // ownership snapshot before recreation. Its replacement cannot remove notice.
  renameSync(stalePath, ownerPath)
  expect(storage.hasSessionIdentity(created.binding, appId, engineId)).toBe(true)
  expect(storage.wasRecreated(created.binding)).toBe(true)
  expect(storage.findByEngineSession(engineId)?.appSessionId).toBe(appId)
})

test('cwd files and malformed ownership-side markers cannot forge a recreation notice', () => {
  const { root, storage } = setup()
  const created = storage.create()
  if (!created.ok) throw new Error('expected managed chat')
  const markerPath = join(root, 'config-home', 'chat-workspaces', 'managed-storage',
    created.binding.storageRootId, `${created.binding.storageId}.recreated.json`)
  writeFileSync(join(created.cwd, 'recreated.json'), '{"version":1}')
  expect(storage.wasRecreated(created.binding)).toBe(false)
  rmSync(created.cwd, { recursive: true, force: true })

  writeFileSync(markerPath, JSON.stringify({
    version: 1,
    storageRootId: created.binding.storageRootId,
    storageId: randomUUID(),
  }))
  expect(() => storage.wasRecreated(created.binding)).toThrow()
  expect(storage.recreate(created.binding)).toEqual({ ok: false, reason: 'invalid' })
  expect(existsSync(created.cwd)).toBe(false)

  rmSync(markerPath)
  symlinkSync(join(root, 'config-home', 'chat-workspaces', 'managed-storage',
    created.binding.storageRootId, `${created.binding.storageId}.json`), markerPath)
  expect(() => storage.wasRecreated(created.binding)).toThrow()
  expect(storage.recreate(created.binding)).toEqual({ ok: false, reason: 'invalid' })
  expect(existsSync(created.cwd)).toBe(false)
})
