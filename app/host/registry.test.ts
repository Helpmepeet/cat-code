import { afterEach, expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  defaultRegistryDir,
  defaultTranscriptPath,
  MAX_REGISTRY_SESSIONS,
  REGISTRY_VERSION,
  SessionRegistry,
  type RegistryDocument,
  type RegistryOptions,
  type RegistrySession,
} from './registry.js'

/* ------------------------------------------------------------------------- *
 * Test harness — hermetic storage dir, captured logs, controllable probes.
 * ------------------------------------------------------------------------- */

const tempDirs: string[] = []
const spawnedPids: number[] = []

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'catcode-registry-'))
  tempDirs.push(dir)
  return dir
}

type Harness = {
  registry: SessionRegistry
  storageDir: string
  logs: string[]
  registryPath: string
}

function makeRegistry(overrides: Partial<RegistryOptions> = {}): Harness {
  const storageDir = overrides.storageDir ?? tempDir()
  const logs: string[] = []
  const registry = new SessionRegistry({
    storageDir,
    log: line => logs.push(line),
    // Hermetic transcript resolution unless a test overrides it: every session's
    // transcript is a file under <storageDir>/transcripts/<engineSessionId>.jsonl.
    transcriptPathFor: (_cwd, engineSessionId) =>
      join(storageDir, 'transcripts', `${engineSessionId}.jsonl`),
    ...overrides,
  })
  return { registry, storageDir, logs, registryPath: registry.filePath }
}

function writeTranscript(storageDir: string, engineSessionId: string): void {
  const dir = join(storageDir, 'transcripts')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${engineSessionId}.jsonl`), '{"type":"user","message":{"role":"user","content":"Saved conversation"}}\n')
}

function readDoc(registryPath: string): RegistryDocument {
  return JSON.parse(readFileSync(registryPath, 'utf8')) as RegistryDocument
}

test.each([null, 'clean', 'crashed', 'parked'] as const)('foreign ownership respects lifecycle %s and permits dead-owner recovery', async shutdown => {
  const h = makeRegistry()
  await h.registry.launch()
  await h.registry.upsertOnSpawn({ appSessionId: 'foreign', cwd: '/workspace', engineSessionId: 'saved' })
  writeTranscript(h.storageDir, 'saved')
  const doc = readDoc(h.registryPath)
  doc.sessions[0]!.ownerHostPid = 424242
  doc.sessions[0]!.shutdown = shutdown
  writeFileSync(h.registryPath, JSON.stringify(doc))
  let ownerAlive = true
  const restored = makeRegistry({
    storageDir: h.storageDir,
    isProcessAlive: pid => pid === 424242 && ownerAlive,
  }).registry
  await restored.launch()
  expect(restored.hasLiveForeignOwner('foreign')).toBe(shutdown === null || shutdown === 'parked')
  expect(restored.findSession('foreign')?.shutdown).toBe(shutdown)
  ownerAlive = false
  expect(restored.hasLiveForeignOwner('foreign')).toBe(false)
  expect(restored.hasTranscript('foreign')).toBe(true)
  expect(restored.hasLiveForeignOwner('missing')).toBe(false)
})

test.each([null, 'parked', 'clean', 'crashed'] as const)('atomic close preserves saved sessions with own lifecycle %s', async shutdown => {
  const h = makeRegistry()
  await h.registry.launch()
  writeTranscript(h.storageDir, 'saved')
  await h.registry.upsertOnSpawn({ appSessionId: 'saved', cwd: '/workspace', engineSessionId: 'saved' })
  if (shutdown === 'parked') await h.registry.markParked('saved')
  if (shutdown === 'clean') await h.registry.markClean('saved')
  if (shutdown === 'crashed') await h.registry.markCrashed('saved')
  const before = h.registry.findSession('saved')!
  expect(await h.registry.closeOwnedSession('saved')).toBe('closed')
  expect(h.registry.findSession('saved')).toEqual({ ...before, shutdown: 'clean' })
  expect(readDoc(h.registryPath).sessions[0]).toEqual({ ...before, shutdown: 'clean' })
  expect(h.registry.hasTranscript('saved')).toBe(true)
  expect(await h.registry.closeOwnedSession('saved')).toBe('closed')
})

test('atomic close removes proven-empty rows and reports missing without writing', async () => {
  const h = makeRegistry()
  await h.registry.launch()
  await h.registry.upsertOnSpawn({ appSessionId: 'empty', cwd: '/workspace' })
  expect(await h.registry.closeOwnedSession('empty')).toBe('closed')
  expect(h.registry.findSession('empty')).toBeUndefined()
  expect(h.registry.lastRemovedEmptySessionIds).toEqual(['empty'])
  const before = readFileSync(h.registryPath, 'utf8')
  expect(await h.registry.closeOwnedSession('empty')).toBe('missing')
  expect(readFileSync(h.registryPath, 'utf8')).toBe(before)
})

test('atomic close preserves saved state on lock and read failures and can retry', async () => {
  let failLock = false
  const h = makeRegistry({
    acquireLock: async () => {
      if (failLock) throw new Error('controlled close lock failure')
      return async () => {}
    },
  })
  await h.registry.launch()
  writeTranscript(h.storageDir, 'saved')
  await h.registry.upsertOnSpawn({ appSessionId: 'saved', cwd: '/workspace', engineSessionId: 'saved' })
  const before = readFileSync(h.registryPath, 'utf8')
  failLock = true
  expect(await h.registry.closeOwnedSession('saved')).toBe('unavailable')
  expect(readFileSync(h.registryPath, 'utf8')).toBe(before)
  expect(h.registry.findSession('saved')?.shutdown).toBe(null)
  failLock = false
  writeFileSync(h.registryPath, '{invalid')
  expect(await h.registry.closeOwnedSession('saved')).toBe('unavailable')
  expect(readFileSync(h.registryPath, 'utf8')).toBe('{invalid')
  writeFileSync(h.registryPath, before)
  expect(await h.registry.closeOwnedSession('saved')).toBe('closed')
  expect(h.registry.findSession('saved')?.shutdown).toBe('clean')
  expect(h.registry.hasTranscript('saved')).toBe(true)
})

test('peer snapshots refresh foreign park and close transitions without a local write', async () => {
  const h = makeRegistry({ isProcessAlive: () => true })
  await h.registry.launch()
  await h.registry.upsertOnSpawn({ appSessionId: 'foreign', cwd: '/workspace', engineSessionId: 'saved' })
  writeTranscript(h.storageDir, 'saved')
  await h.registry.markClean('foreign')
  const foreign = makeRegistry({ storageDir: h.storageDir, isProcessAlive: () => true }).registry
  await foreign.launch()
  await foreign.upsertOnSpawn({ appSessionId: 'foreign', cwd: '/workspace' })
  await foreign.markParked('foreign')
  const doc = readDoc(h.registryPath)
  doc.sessions[0]!.ownerHostPid = 424242
  writeFileSync(h.registryPath, JSON.stringify(doc))
  const parked = readFileSync(h.registryPath, 'utf8')
  expect(h.registry.findSession('foreign')?.shutdown).toBe('clean')
  expect(h.registry.readCurrentSessions()[0]?.shutdown).toBe('parked')
  expect(h.registry.hasLiveForeignOwner('foreign')).toBe(true)
  expect(readFileSync(h.registryPath, 'utf8')).toBe(parked)
  doc.sessions[0]!.shutdown = 'clean'
  writeFileSync(h.registryPath, JSON.stringify(doc))
  expect(h.registry.readCurrentSessions()[0]?.shutdown).toBe('clean')
  expect(h.registry.hasLiveForeignOwner('foreign')).toBe(false)
})

test('restore claims serialize competing app processes and retain a parked winner', async () => {
  const h = makeRegistry()
  await h.registry.launch()
  await h.registry.upsertOnSpawn({ appSessionId: 'race', cwd: '/workspace', engineSessionId: 'saved' })
  writeTranscript(h.storageDir, 'saved')
  await h.registry.markClean('race')
  const expected = h.registry.findSession('race')!
  const child = spawn(process.execPath, ['-e', `
    const { SessionRegistry } = await import(${JSON.stringify(new URL('./registry.ts', import.meta.url).href)});
    const registry = new SessionRegistry({
      storageDir: ${JSON.stringify(h.storageDir)},
      transcriptPathFor: () => ${JSON.stringify(join(h.storageDir, 'transcripts', 'saved.jsonl'))},
      log() {},
    });
    await registry.launch();
    const start = new Promise(resolve => process.stdin.once('data', resolve));
    const stop = new Promise(resolve => process.stdin.once('end', resolve));
    process.stdin.resume();
    console.log('ready');
    await start;
    const result = await registry.claimForRestore('race', ${JSON.stringify(expected)});
    if (result === 'claimed') await registry.markParked('race');
    console.log(result);
    await stop;
  `], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: h.storageDir, CLAUDE_CONFIG_DIR: join(h.storageDir, 'config') },
  })
  if (!child.pid) throw new Error('fixture child did not start')
  spawnedPids.push(child.pid)
  const closed = new Promise(resolve => child.once('close', resolve))
  const reader = createInterface({ input: child.stdout! })
  const lines = reader[Symbol.asyncIterator]()
  try {
    expect((await lines.next()).value).toBe('ready')
    child.stdin!.write('claim\n')
    const local = await h.registry.claimForRestore('race', expected)
    const remote = (await lines.next()).value
    expect([local, remote].sort()).toEqual(['claimed', 'foreign_owner'])
    const winner = readDoc(h.registryPath).sessions[0]!
    expect(winner.ownerHostPid).toBe(local === 'claimed' ? process.pid : child.pid)
    expect(winner.shutdown).toBe(local === 'claimed' ? null : 'parked')
  } finally {
    child.stdin!.end()
    await closed
    reader.close()
    spawnedPids.splice(spawnedPids.indexOf(child.pid), 1)
  }
}, 30000)

test('restore claims reject changed identity and unavailable persistence without claiming', async () => {
  let locked = false
  const h = makeRegistry({
    acquireLock: async () => {
      if (locked) throw new Error('fixture ownership lock unavailable')
      return async () => {}
    },
  })
  await h.registry.launch()
  await h.registry.upsertOnSpawn({ appSessionId: 'saved', cwd: '/workspace', engineSessionId: 'saved' })
  writeTranscript(h.storageDir, 'saved')
  await h.registry.markClean('saved')
  const expected = h.registry.findSession('saved')!
  expect(await h.registry.claimForRestore('saved', { ...expected, cwd: '/different' })).toBe('changed')
  locked = true
  expect(await h.registry.claimForRestore('saved', expected)).toBe('unavailable')
  expect(readDoc(h.registryPath).sessions[0]?.shutdown).toBe('clean')
  expect(h.registry.findSession('saved')?.shutdown).toBe('clean')
})

test.each([false, true])('a claim that overtakes this instance\'s own pending engine id write refuses only a foreign change: %s', async foreignEdit => {
  let hold: Promise<void> | undefined
  const h = makeRegistry({
    acquireLock: async () => {
      const held = hold
      hold = undefined
      await held
      return async () => {}
    },
  })
  await h.registry.launch()
  await h.registry.upsertOnSpawn({ appSessionId: 'fresh', cwd: '/workspace' })
  let release!: () => void
  hold = new Promise<void>(resolve => { release = resolve })
  const filling = h.registry.fillEngineSessionId('fresh', 'engine-fresh')
  const onDisk = readDoc(h.registryPath)
  expect(onDisk.sessions[0]?.engineSessionId).toBeNull()
  if (foreignEdit) {
    onDisk.sessions[0]!.engineSessionId = 'engine-foreign'
    writeFileSync(h.registryPath, JSON.stringify(onDisk))
  }
  const claim = await h.registry.claimForRestore('fresh', h.registry.findSession('fresh')!)
  expect(claim).toBe(foreignEdit ? 'changed' : 'claimed')
  expect(readDoc(h.registryPath).sessions[0]?.engineSessionId).toBe(foreignEdit ? 'engine-foreign' : 'engine-fresh')
  release()
  await filling
  expect(readDoc(h.registryPath).sessions[0]?.engineSessionId).toBe('engine-fresh')
})

test('scope notice survives park, persisted reload and restore, but not close or reopen', async () => {
  const { registry, storageDir, registryPath } = makeRegistry()
  await registry.launch()
  await registry.upsertOnSpawn({ appSessionId: 'notice', cwd: '/workspace', engineSessionId: 'notice-engine' })
  writeTranscript(storageDir, 'notice-engine')
  const notice = await registry.setPeerNotice('notice', { doing: 'Editing', touches: ['../opaque', 'app/sidecar'], note: 'Standing context' })
  if (!notice) throw new Error('notice was not accepted')
  expect(notice?.postedAt).toBeGreaterThan(0)
  await registry.markParked('notice')
  expect(registry.sessions[0]?.peerNotice).toEqual(notice)
  expect(readDoc(registryPath).sessions[0]?.peerNotice).toEqual(notice)
  const restored = makeRegistry({ storageDir }).registry
  await restored.launch()
  expect(restored.sessions[0]?.peerNotice).toEqual(notice)
  await restored.upsertOnSpawn({ appSessionId: 'notice', cwd: '/workspace' })
  expect(restored.sessions[0]?.peerNotice).toEqual(notice)
  await restored.markClean('notice')
  expect(restored.sessions[0]?.peerNotice).toBeUndefined()
  expect(readDoc(registryPath).sessions[0]?.peerNotice).toBeUndefined()
  expect(await restored.setPeerNotice('notice', { doing: 'Too late' })).toBeNull()
  await restored.upsertOnSpawn({ appSessionId: 'notice', cwd: '/workspace' })
  expect(restored.sessions[0]?.peerNotice).toBeUndefined()
  expect(await restored.setPeerNotice('notice', { doing: 'New scope after reopening' })).not.toBeNull()
})

test('an unrelated stale registry writer cannot erase a notice or resurrect it after close', async () => {
  const { registry, storageDir, registryPath } = makeRegistry()
  await registry.launch()
  await registry.upsertOnSpawn({ appSessionId: 'notice', cwd: '/workspace', engineSessionId: 'notice-engine' })
  writeTranscript(storageDir, 'notice-engine')
  const stale = makeRegistry({ storageDir, isProcessAlive: () => true }).registry
  await stale.launch()
  const notice = await registry.setPeerNotice('notice', { doing: 'New scope' })
  if (!notice) throw new Error('notice was not accepted')
  await stale.setTitle('notice', 'Unrelated title')
  expect(readDoc(registryPath).sessions[0]?.peerNotice).toEqual(notice)
  await registry.markClean('notice')
  await stale.setTitle('notice', 'Another title')
  expect(readDoc(registryPath).sessions[0]?.peerNotice).toBeUndefined()
})

test('a failed notice write keeps the in-memory notice but reports that it was not saved', async () => {
  let fail = false
  const { registry, registryPath } = makeRegistry({
    acquireLock: async () => {
      if (fail) throw new Error('fixture lock failure')
      return async () => {}
    },
  })
  await registry.launch()
  await registry.upsertOnSpawn({ appSessionId: 'notice', cwd: '/workspace' })
  const before = readFileSync(registryPath, 'utf8')
  fail = true
  const result = await registry.setPeerNotice('notice', { doing: 'New scope' })
  expect(result?.saved).toBe(false)
  expect(registry.sessions[0]?.peerNotice?.doing).toBe('New scope')
  expect(registry.sessions[0]?.peerNotice).not.toHaveProperty('saved')
  expect(readFileSync(registryPath, 'utf8')).toBe(before)
  fail = false
  await registry.markParked('notice')
  expect(readDoc(registryPath).sessions[0]?.peerNotice?.doing).toBe('New scope')
})

test('synchronous quit drops notices from both live and parked rows', async () => {
  const { registry, storageDir, registryPath } = makeRegistry()
  await registry.launch()
  for (const id of ['live', 'parked']) {
    await registry.upsertOnSpawn({ appSessionId: id, cwd: '/workspace', engineSessionId: id })
    writeTranscript(storageDir, id)
    await registry.setPeerNotice(id, { doing: 'Editing' })
  }
  await registry.markParked('parked')
  registry.markLiveCleanSync()
  expect(registry.sessions.every(row => row.peerNotice === undefined)).toBe(true)
  expect(readDoc(registryPath).sessions.every(row => row.peerNotice === undefined)).toBe(true)
})

test('another app launch and quit cannot close a running host’s live or parked sessions', async () => {
  const killed: number[] = []
  const { registry, storageDir, registryPath } = makeRegistry()
  const socketPath = join(storageDir, 'live.sock')
  writeFileSync(socketPath, '')
  await registry.launch()
  for (const id of ['live', 'parked']) {
    await registry.upsertOnSpawn({ appSessionId: id, cwd: '/workspace', engineSessionId: id, enginePid: 12345, socketPath })
    writeTranscript(storageDir, id)
    await registry.setPeerNotice(id, { doing: `Working on ${id}` })
  }
  await registry.markParked('parked')
  const observer = makeRegistry({
    storageDir,
    isProcessAlive: () => true,
    processCommand: () => 'matching-sidecar',
    sidecarCommandMarker: 'matching-sidecar',
    killProcess: pid => { killed.push(pid) },
  }).registry
  await observer.launch()
  expect(observer.findSession('live')?.shutdown).toBeNull()
  expect(observer.findSession('parked')?.shutdown).toBe('parked')
  await observer.upsertOnSpawn({ appSessionId: 'other', cwd: '/other' })
  expect(observer.markLiveCleanSync()).toEqual(['other'])
  await registry.setTitle('live', 'Still working')
  expect(registry.findSession('live')?.shutdown).toBeNull()
  expect(registry.findSession('parked')?.shutdown).toBe('parked')
  expect(await registry.setPeerNotice('live', { doing: 'Updated scope' })).not.toBeNull()
  expect(readDoc(registryPath).sessions.find(row => row.appSessionId === 'live')?.peerNotice?.doing).toBe('Updated scope')
  expect(killed).toEqual([])
})

test('a dead host still leaves its sessions eligible for crash recovery', async () => {
  const { registry, storageDir } = makeRegistry()
  await registry.launch()
  for (const id of ['live', 'parked']) {
    await registry.upsertOnSpawn({ appSessionId: id, cwd: '/workspace', engineSessionId: id })
    writeTranscript(storageDir, id)
  }
  await registry.markParked('parked')
  const relaunched = makeRegistry({ storageDir, isProcessAlive: () => false }).registry
  await relaunched.launch()
  expect(relaunched.findSession('live')?.shutdown).toBe('crashed')
  expect(relaunched.findSession('parked')?.shutdown).toBe('crashed')
})

test('a stale writer cannot resurrect a park after the owning host closes it', async () => {
  const { registry, storageDir, registryPath } = makeRegistry()
  await registry.launch()
  await registry.upsertOnSpawn({ appSessionId: 'parked', cwd: '/workspace', engineSessionId: 'parked' })
  writeTranscript(storageDir, 'parked')
  await registry.markParked('parked')
  const observer = makeRegistry({ storageDir, isProcessAlive: () => true }).registry
  await observer.launch()
  await registry.markClean('parked')
  await observer.upsertOnSpawn({ appSessionId: 'other', cwd: '/other' })
  expect(observer.findSession('parked')?.shutdown).toBe('clean')
  expect(readDoc(registryPath).sessions.find(row => row.appSessionId === 'parked')?.shutdown).toBe('clean')
})

/** Seed an on-disk registry document directly (pre-launch state). */
function seed(registryPath: string, sessions: RegistrySession[]): void {
  const doc: RegistryDocument = {
    registryVersion: REGISTRY_VERSION,
    hostPid: 999999,
    updatedAt: Date.now(),
    sessions,
  }
  writeFileSync(registryPath, `${JSON.stringify(doc, null, 2)}\n`)
}

function baseRow(overrides: Partial<RegistrySession>): RegistrySession {
  return {
    appSessionId: overrides.appSessionId ?? `app-${Math.random().toString(36).slice(2)}`,
    // Preserve an explicit `null` engineSessionId — `?? 'engine-x'` would mangle it.
    engineSessionId: 'engineSessionId' in overrides ? overrides.engineSessionId! : 'engine-x',
    cwd: overrides.cwd ?? '/Users/pt/cat-code',
    binding: overrides.binding ?? { kind: 'project' },
    forked: overrides.forked ?? false,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    lastAttachedAt: overrides.lastAttachedAt ?? 1_700_000_000_000,
    lastMessageSentAt: overrides.lastMessageSentAt ?? null,
    ...(overrides.hasAcceptedInput !== undefined ? { hasAcceptedInput: overrides.hasAcceptedInput } : {}),
    // Preserve an explicit `null` (orphan/live row) — `?? 'clean'` would mangle it.
    shutdown: 'shutdown' in overrides ? overrides.shutdown! : 'clean',
    ...(overrides.title !== undefined ? { title: overrides.title } : {}),
    ...(overrides.enginePid !== undefined ? { enginePid: overrides.enginePid } : {}),
    ...(overrides.socketPath !== undefined ? { socketPath: overrides.socketPath } : {}),
    ...(overrides.restartCount !== undefined ? { restartCount: overrides.restartCount } : {}),
    ...(overrides.peerWakeBlocked !== undefined
      ? { peerWakeBlocked: overrides.peerWakeBlocked }
      : {}),
  }
}

/** Spawn a long-lived child so the sweep can probe a REAL live pid + cmdline. */
function spawnDummy(marker: string): number {
  // The marker rides on argv so `ps -o command=` shows it — this is the identity
  // signal the sweep matches on (§9-A3). A blocking `setInterval` keeps the
  // process alive for the test; node keeps the trailing marker arg in its argv.
  const child = spawn('node', ['-e', 'setInterval(() => {}, 1e9)', marker], {
    stdio: 'ignore',
  })
  const pid = child.pid
  if (pid === undefined) throw new Error('failed to spawn dummy process')
  spawnedPids.push(pid)
  return pid
}

/* ------------------------------------------------------------------------- *
 * (1) read + validate — corrupt / unknown-version handling (§4.1, A2)
 * ------------------------------------------------------------------------- */

test('corrupt (unparseable) file is moved aside, launch starts empty, logs loudly', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeFileSync(registryPath, '{ this is not valid json ')

  const { registry, logs } = makeRegistry({ storageDir })
  const restorable = await registry.launch()

  expect(restorable).toEqual([])
  // The bad file was moved aside as registry.json.corrupt-<ts>.
  const movedAside = readdirSync(storageDir).filter(f => f.startsWith('registry.json.corrupt-'))
  expect(movedAside.length).toBe(1)
  // A fresh empty registry now exists.
  expect(existsSync(registryPath)).toBe(true)
  expect(readDoc(registryPath).sessions).toEqual([])
  // Loud log.
  expect(logs.some(l => l.includes('CORRUPT'))).toBe(true)
})

test('unknown registryVersion is moved aside and launch starts empty', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeFileSync(
    registryPath,
    JSON.stringify({ registryVersion: 999, hostPid: 1, updatedAt: 1, sessions: [] }),
  )

  const { registry, logs } = makeRegistry({ storageDir })
  const restorable = await registry.launch()

  expect(restorable).toEqual([])
  expect(readdirSync(storageDir).some(f => f.startsWith('registry.json.corrupt-'))).toBe(true)
  expect(logs.some(l => l.includes('CORRUPT'))).toBe(true)
})

test('a valid document round-trips through launch unchanged (live rows survive)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-a')
  seed(registryPath, [
    baseRow({ appSessionId: 'app-a', engineSessionId: 'engine-a', shutdown: 'clean' }),
  ])

  const { registry } = makeRegistry({ storageDir })
  const restorable = await registry.launch()

  expect(restorable.map(r => r.appSessionId)).toEqual(['app-a'])
  expect(restorable[0]!.engineSessionId).toBe('engine-a')
})

/* ------------------------------------------------------------------------- *
 * (2) liveness sweep — pid + identity (§9-A3)
 * ------------------------------------------------------------------------- */

test('sweep KILLS a real orphaned process when pid AND identity both match', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const marker = `catcode-sidecar-${Math.random().toString(36).slice(2)}`
  const pid = spawnDummy(marker)

  // The row's socketPath must still exist for the identity check to pass.
  const socketPath = join(storageDir, 'live.sock')
  writeFileSync(socketPath, '')
  writeTranscript(storageDir, 'engine-live')

  seed(registryPath, [
    baseRow({
      appSessionId: 'app-live',
      engineSessionId: 'engine-live',
      shutdown: null, // orphaned: host died without marking it
      enginePid: pid,
      socketPath,
    }),
  ])

  const killed: number[] = []
  const { registry } = makeRegistry({
    storageDir,
    sidecarCommandMarker: marker,
    killProcess: p => {
      killed.push(p)
    },
  })
  const restorable = await registry.launch()

  // Killed exactly this pid (identity matched: alive + socket exists + cmdline marker).
  expect(killed).toEqual([pid])
  // Row is now flagged crashed and offered for restore, but the advisory identity
  // hints are retained so restore can refuse while the old writer is still alive.
  const row = restorable.find(r => r.appSessionId === 'app-live')!
  expect(row.shutdown).toBe('crashed')
  expect(row.enginePid).toBe(pid)
  expect(row.socketPath).toBe(socketPath)
  expect(existsSync(socketPath)).toBe(true)
  expect(registry.hasLiveAdvisorySidecar('app-live')).toBe(true)
})

test('sweep SPARES a recycled-pid impostor (pid alive but identity mismatch)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  // Spawn a live process whose cmdline does NOT contain the expected marker —
  // the classic PID-recycling case: same pid, different (innocent) process.
  const impostorPid = spawnDummy('some-unrelated-process')
  const socketPath = join(storageDir, 'live.sock')
  writeFileSync(socketPath, '')
  writeTranscript(storageDir, 'engine-live')

  seed(registryPath, [
    baseRow({
      appSessionId: 'app-live',
      engineSessionId: 'engine-live',
      shutdown: null,
      enginePid: impostorPid,
      socketPath,
    }),
  ])

  const killed: number[] = []
  const { registry } = makeRegistry({
    storageDir,
    sidecarCommandMarker: 'catcode-sidecar-EXPECTED', // never matches the impostor
    killProcess: p => {
      killed.push(p)
    },
  })
  const restorable = await registry.launch()

  // Never killed the innocent recycled-pid process.
  expect(killed).toEqual([])
  // Still marked crashed (host died) and offered for restore.
  const row = restorable.find(r => r.appSessionId === 'app-live')!
  expect(row.shutdown).toBe('crashed')
})

test('sweep does NOT kill on pid-match alone when the socket file is gone', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const marker = `catcode-sidecar-${Math.random().toString(36).slice(2)}`
  const pid = spawnDummy(marker) // cmdline WOULD match…
  writeTranscript(storageDir, 'engine-live')

  seed(registryPath, [
    baseRow({
      appSessionId: 'app-live',
      engineSessionId: 'engine-live',
      shutdown: null,
      enginePid: pid,
      socketPath: join(storageDir, 'does-not-exist.sock'), // …but socket is gone
    }),
  ])

  const killed: number[] = []
  const { registry } = makeRegistry({
    storageDir,
    sidecarCommandMarker: marker,
    killProcess: p => {
      killed.push(p)
    },
  })
  await registry.launch()

  expect(killed).toEqual([]) // identity signal 1 (socket) missing → never kill
})

test('sweep marks a dead-pid orphan crashed and kills nothing', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-live')

  seed(registryPath, [
    baseRow({
      appSessionId: 'app-live',
      engineSessionId: 'engine-live',
      shutdown: null,
      enginePid: 2, // effectively never a live sidecar
      socketPath: join(storageDir, 'gone.sock'),
    }),
  ])

  const killed: number[] = []
  const { registry } = makeRegistry({
    storageDir,
    isProcessAlive: () => false,
    sidecarCommandMarker: 'anything',
    killProcess: p => {
      killed.push(p)
    },
  })
  const restorable = await registry.launch()

  expect(killed).toEqual([])
  expect(restorable.find(r => r.appSessionId === 'app-live')!.shutdown).toBe('crashed')
})

/* ------------------------------------------------------------------------- *
 * (3) reap — missing transcript, null engineSessionId, over-bound
 * ------------------------------------------------------------------------- */

test('reap drops a row whose transcript is gone (never offer an impossible restore)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-present')
  // engine-absent has NO transcript file.

  seed(registryPath, [
    baseRow({ appSessionId: 'app-present', engineSessionId: 'engine-present', shutdown: 'clean' }),
    baseRow({ appSessionId: 'app-absent', engineSessionId: 'engine-absent', shutdown: 'clean' }),
  ])

  const { registry, logs } = makeRegistry({ storageDir })
  const restorable = await registry.launch()

  expect(restorable.map(r => r.appSessionId)).toEqual(['app-present'])
  expect(logs.some(l => l.includes('transcript is gone'))).toBe(true)
})

test('reap drops a clean row that never acquired an engineSessionId (§9-A5)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-real')

  seed(registryPath, [
    baseRow({ appSessionId: 'app-real', engineSessionId: 'engine-real', shutdown: 'clean' }),
    baseRow({ appSessionId: 'app-empty', engineSessionId: null, shutdown: 'clean' }),
  ])

  const { registry, logs } = makeRegistry({ storageDir })
  const restorable = await registry.launch()

  expect(restorable.map(r => r.appSessionId)).toEqual(['app-real'])
  expect(logs.some(l => l.includes('never acquired content'))).toBe(true)
})

test('a crashed row that never acquired an engineSessionId is reaped, not kept forever', async () => {
  // A session whose process died before its first ready frame leaves this row:
  // named, crashed, and holding an address for content that was never written.
  // It has no transcript, so `hasTranscript` is false, so the host's
  // `isRestorable` refuses it and it reaches NO surface — not the sidebar, not
  // the palette, not the peer roster — while every open path refuses it too.
  // The old rule reaped only `clean` + null, so this shape accumulated for the
  // life of the file: 13 of them in the operator's registry on 2026-09-04.
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-real')

  // shutdown: null + enginePid gone → the sweep marks it crashed first, which is
  // the state that used to survive the reap.
  seed(registryPath, [
    baseRow({ appSessionId: 'app-real', engineSessionId: 'engine-real', shutdown: 'clean' }),
    baseRow({
      appSessionId: 'app-crashed-empty',
      engineSessionId: null,
      shutdown: null,
      enginePid: 2,
      socketPath: join(storageDir, 'gone.sock'),
    }),
    // A park before the first turn is the same dead end by a different route.
    // It arrives here as `crashed`: reading a `parked` row at launch means the
    // app died while it was parked, which `normalizeShutdown` calls a crash.
    baseRow({
      appSessionId: 'app-parked-empty',
      engineSessionId: null,
      shutdown: 'parked',
    }),
  ])

  const { registry, logs } = makeRegistry({ storageDir, isProcessAlive: () => false })
  const restorable = await registry.launch()

  expect(restorable.map(r => r.appSessionId)).toEqual(['app-real'])
  expect(
    logs.filter(l => l.includes('row with no engineSessionId')).length,
  ).toBe(2)
  // …and it is gone from the FILE, not just from this run's memory.
  const persisted = JSON.parse(readFileSync(registryPath, 'utf8')) as {
    sessions: { appSessionId: string }[]
  }
  expect(persisted.sessions.map(r => r.appSessionId)).toEqual(['app-real'])
})

test('reap enforces MAX_REGISTRY_SESSIONS, dropping oldest terminal rows first', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  const rows: RegistrySession[] = []
  // MAX + 5 terminal rows, each with a present transcript, distinct lastAttachedAt.
  const total = MAX_REGISTRY_SESSIONS + 5
  for (let i = 0; i < total; i++) {
    const engineSessionId = `engine-${i}`
    writeTranscript(storageDir, engineSessionId)
    rows.push(
      baseRow({
        appSessionId: `app-${i}`,
        engineSessionId,
        shutdown: 'clean',
        lastAttachedAt: 1_700_000_000_000 + i, // higher i = more recent
      }),
    )
  }
  seed(registryPath, rows)

  const { registry } = makeRegistry({ storageDir })
  const restorable = await registry.launch()

  expect(restorable.length).toBe(MAX_REGISTRY_SESSIONS)
  // The 5 oldest (i = 0..4) were reaped; the newest survive.
  const survivingIds = new Set(restorable.map(r => r.appSessionId))
  expect(survivingIds.has('app-0')).toBe(false)
  expect(survivingIds.has('app-4')).toBe(false)
  expect(survivingIds.has('app-5')).toBe(true)
  expect(survivingIds.has(`app-${total - 1}`)).toBe(true)
})

/**
 * The 2026-07-26 ruling (decisions/REGISTRY.md §3): browsing must not destroy
 * restorable state. Opening a session from history mints a registry row, so at
 * the bound a READ action evicted a genuinely-restorable session — the operator's
 * live registry sat permanently at 32/32.
 *
 * The literal 32 is the HISTORICAL bound, deliberately not `MAX_REGISTRY_SESSIONS`
 * — writing the symbol here would make the assertion vacuous at any bound. This
 * test fails at the old value (the 33rd open reaps a restorable row) and is the
 * tripwire against silently regressing the bound back toward it.
 */
const HISTORICAL_REGISTRY_BOUND = 32

test('opening a session with 32 restorable rows evicts nothing (a READ must not destroy state)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // Exactly the historical bound's worth of closed-but-restorable rows.
  const rows: RegistrySession[] = []
  for (let i = 0; i < HISTORICAL_REGISTRY_BOUND; i++) {
    writeTranscript(storageDir, `engine-r-${i}`)
    rows.push(
      baseRow({
        appSessionId: `app-r-${i}`,
        engineSessionId: `engine-r-${i}`,
        shutdown: 'clean',
        lastAttachedAt: 1_700_000_000_000 + i,
      }),
    )
  }
  seed(registryPath, rows)

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()
  expect(registry.sessions.length).toBe(HISTORICAL_REGISTRY_BOUND)

  // Open one from history: mints a live row. Nothing may be reaped for it.
  const reaped = await registry.upsertOnSpawn({
    appSessionId: 'app-opened-from-history',
    cwd: '/Users/pt/cat-code',
    enginePid: 4242,
  })

  expect(reaped).toEqual([])
  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(HISTORICAL_REGISTRY_BOUND + 1)
  // Every restorable row that existed before the open still exists after it.
  const ids = new Set(doc.sessions.map(r => r.appSessionId))
  for (let i = 0; i < HISTORICAL_REGISTRY_BOUND; i++) {
    expect(ids.has(`app-r-${i}`)).toBe(true)
  }
  // Tripwire: the assertions above only bite while the bound exceeds the
  // historical value. Regressing it back to 32 must fail loudly here too.
  expect(MAX_REGISTRY_SESSIONS).toBeGreaterThan(HISTORICAL_REGISTRY_BOUND)
})

test('spawn over the bound reaps a terminal row, never the new LIVE row', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // Seed exactly MAX terminal rows (all clean, all with transcripts), then let
  // the registry load them and spawn one MORE — the live spawn pushes us over
  // the bound, and enforceBound must drop the oldest TERMINAL row, not the new
  // live one. This is the real mid-run invariant (§3: the bound only reaps
  // `shutdown != null` rows; a `shutdown == null` live row is never eligible).
  const rows: RegistrySession[] = []
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) {
    writeTranscript(storageDir, `engine-t-${i}`)
    rows.push(
      baseRow({
        appSessionId: `app-t-${i}`,
        engineSessionId: `engine-t-${i}`,
        shutdown: 'clean',
        lastAttachedAt: 1_700_000_000_000 + i, // app-t-0 is the oldest
      }),
    )
  }
  seed(registryPath, rows)

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)

  // Spawn one more — a live row. This is now MAX+1 rows.
  await registry.upsertOnSpawn({
    appSessionId: 'app-new-live',
    cwd: '/Users/pt/cat-code',
    enginePid: 4242,
  })

  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  // The new live row survived…
  const live = doc.sessions.find(r => r.appSessionId === 'app-new-live')!
  expect(live).toBeDefined()
  expect(live.shutdown).toBeNull()
  // …and the OLDEST terminal row (app-t-0) was the one reaped.
  expect(doc.sessions.some(r => r.appSessionId === 'app-t-0')).toBe(false)
})

test('IDLE-PARK — a parked row is EXCLUDED from the over-bound reap (an open tab must not dangle)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // Seed MAX clean rows with FUTURE lastAttachedAt, so the (to-be) parked row —
  // upserted at ~now — is the OLDEST row of all. Without the reap-exclusion it
  // would therefore be the FIRST terminal row dropped; with it, it is spared and
  // a clean row is dropped instead.
  const future = Date.now() + 10_000_000
  const rows: RegistrySession[] = []
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) {
    writeTranscript(storageDir, `engine-clean-${i}`)
    rows.push(
      baseRow({
        appSessionId: `app-clean-${i}`,
        engineSessionId: `engine-clean-${i}`,
        shutdown: 'clean',
        lastAttachedAt: future + i, // all NEWER than the parked row below
      }),
    )
  }
  seed(registryPath, rows)

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)

  // Spawn a live row (lastAttachedAt ~now → the oldest of all). This first upsert
  // pushes over the bound and reaps the oldest CLEAN row (app-clean-0), leaving us
  // at MAX with the new row live.
  await registry.upsertOnSpawn({
    appSessionId: 'app-parked',
    cwd: '/Users/pt/cat-code',
    enginePid: 4242,
  })
  // Park it — now an OPEN tab whose engine was reclaimed, and the oldest row.
  await registry.markParked('app-parked')
  expect(registry.findSession('app-parked')?.shutdown).toBe('parked')

  // Spawn ANOTHER live row → over the bound again. The reap must drop the oldest
  // CLEAN row (app-clean-1), NOT the parked open tab (even though it is older).
  await registry.upsertOnSpawn({
    appSessionId: 'app-extra',
    cwd: '/Users/pt/cat-code',
    enginePid: 4343,
  })

  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  // The parked open tab SURVIVED, still parked…
  expect(doc.sessions.find(r => r.appSessionId === 'app-parked')?.shutdown).toBe('parked')
  // …and an older-than-nothing-but-parked CLEAN row was the one reaped instead.
  expect(doc.sessions.some(r => r.appSessionId === 'app-clean-1')).toBe(false)
})

test('PEER-SESSIONS §6 — the over-bound reap discards a wake-blocked row LAST', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // The blocked row is the OLDEST of all, so the plain oldest-first order would
  // pick it first. It carries the one field on a row that is the USER's standing
  // decision rather than an allocator artifact, and the transcript it protects
  // outlives the row — so reaping it silently turns a recorded "no" into a "yes"
  // the next time the operator opens that transcript by hand.
  writeTranscript(storageDir, 'engine-blocked')
  const rows: RegistrySession[] = [
    baseRow({
      appSessionId: 'app-blocked',
      engineSessionId: 'engine-blocked',
      shutdown: 'clean',
      peerWakeBlocked: true,
      lastAttachedAt: 1_700_000_000_000,
    }),
  ]
  for (let i = 0; i < MAX_REGISTRY_SESSIONS - 1; i++) {
    writeTranscript(storageDir, `engine-clean-${i}`)
    rows.push(
      baseRow({
        appSessionId: `app-clean-${i}`,
        engineSessionId: `engine-clean-${i}`,
        shutdown: 'clean',
        lastAttachedAt: 1_700_000_100_000 + i, // all NEWER than the blocked row
      }),
    )
  }
  seed(registryPath, rows)

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)

  await registry.upsertOnSpawn({
    appSessionId: 'app-new-live',
    cwd: '/Users/pt/cat-code',
    enginePid: 4242,
  })

  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  // The blocked row survived, block intact…
  expect(doc.sessions.find(r => r.appSessionId === 'app-blocked')?.peerWakeBlocked).toBe(
    true,
  )
  // …and the oldest UNBLOCKED terminal row went instead.
  expect(doc.sessions.some(r => r.appSessionId === 'app-clean-0')).toBe(false)
})

test('PEER-SESSIONS §6 — a registry of only wake-blocked rows still enforces the bound', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // Last, not exempt. An exemption would leak into `atBoundWithNothingReapable`
  // — the SAME predicate HR4 uses to refuse `peer.create` — so a user who
  // blocked enough rows would find peer creation refused by a row-menu toggle.
  const rows: RegistrySession[] = []
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) {
    writeTranscript(storageDir, `engine-blocked-${i}`)
    rows.push(
      baseRow({
        appSessionId: `app-blocked-${i}`,
        engineSessionId: `engine-blocked-${i}`,
        shutdown: 'clean',
        peerWakeBlocked: true,
        lastAttachedAt: 1_700_000_000_000 + i, // app-blocked-0 is the oldest
      }),
    )
  }
  seed(registryPath, rows)

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  // Blocked rows stay REAPABLE, so the churn refusal reads them as it always did.
  expect(registry.atBoundWithNothingReapable()).toBe(false)

  await registry.upsertOnSpawn({
    appSessionId: 'app-new-live',
    cwd: '/Users/pt/cat-code',
    enginePid: 4242,
  })

  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  expect(doc.sessions.some(r => r.appSessionId === 'app-blocked-0')).toBe(false)
})

test("IDLE-PARK — a persisted 'parked' shutdown normalises to 'crashed' on disk read", async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // A 'parked' row that survived to disk (the app crashed while a session was
  // parked). On the next launch it must become an ordinary crashed restore-offer,
  // never a live 'parked' state — a parked engine has no process to reattach to.
  writeTranscript(storageDir, 'engine-was-parked')
  seed(registryPath, [
    baseRow({
      appSessionId: 'app-was-parked',
      engineSessionId: 'engine-was-parked',
      shutdown: 'parked',
    }),
  ])

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()

  expect(registry.findSession('app-was-parked')?.shutdown).toBe('crashed')
})

test('evict-reap SIGTERMs a matching over-bound orphan and SPARES a recycled-pid impostor (CC-3)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const marker = `catcode-sidecar-${Math.random().toString(36).slice(2)}`

  // Two REAL live processes: one whose cmdline carries the sidecar marker (a
  // genuine orphan that the eviction would otherwise leave unreachable — the O1
  // leak), and one whose cmdline does NOT (a recycled pid — innocent).
  const matchPid = spawnDummy(marker)
  const impostorPid = spawnDummy('some-unrelated-process')

  // Both need an existing socket file for identity signal 1 (§9-A3).
  const matchSocket = join(storageDir, 'match.sock')
  const impostorSocket = join(storageDir, 'impostor.sock')
  writeFileSync(matchSocket, '')
  writeFileSync(impostorSocket, '')

  const rows: RegistrySession[] = []
  // The two live-pid orphans are the OLDEST terminal rows, so the bound evicts
  // exactly them. Seeded `crashed` (terminal) so the liveness sweep skips them —
  // isolating the EVICT-reap path, not the launch sweep.
  writeTranscript(storageDir, 'engine-match')
  rows.push(
    baseRow({
      appSessionId: 'app-match',
      engineSessionId: 'engine-match',
      shutdown: 'crashed',
      enginePid: matchPid,
      socketPath: matchSocket,
      lastAttachedAt: 1,
    }),
  )
  writeTranscript(storageDir, 'engine-impostor')
  rows.push(
    baseRow({
      appSessionId: 'app-impostor',
      engineSessionId: 'engine-impostor',
      shutdown: 'crashed',
      enginePid: impostorPid,
      socketPath: impostorSocket,
      lastAttachedAt: 2,
    }),
  )
  // Fill to MAX+2 with newer clean rows so exactly the 2 oldest are doomed.
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) {
    writeTranscript(storageDir, `engine-keep-${i}`)
    rows.push(
      baseRow({
        appSessionId: `app-keep-${i}`,
        engineSessionId: `engine-keep-${i}`,
        shutdown: 'clean',
        lastAttachedAt: 1_000 + i,
      }),
    )
  }
  seed(registryPath, rows)

  const killed: number[] = []
  const { registry } = makeRegistry({
    storageDir,
    sidecarCommandMarker: marker,
    killProcess: p => {
      killed.push(p)
    },
  })
  const restorable = await registry.launch()

  // The matching orphan was SIGTERM'd before eviction; the impostor (identity
  // mismatch) was spared — never kill on pid-match alone.
  expect(killed).toEqual([matchPid])
  // A successful TERM request is not exit confirmation. Retain the matching
  // writer; evict the impostor and the next eligible terminal row instead.
  const ids = new Set(restorable.map(r => r.appSessionId))
  expect(ids.has('app-match')).toBe(true)
  expect(ids.has('app-impostor')).toBe(false)
  expect(restorable.length).toBe(MAX_REGISTRY_SESSIONS)
})

/* ------------------------------------------------------------------------- *
 * (4) restore-offer ordering
 * ------------------------------------------------------------------------- */

test('restorable rows are ordered by lastAttachedAt desc with crashed flagged', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-old')
  writeTranscript(storageDir, 'engine-new')
  writeTranscript(storageDir, 'engine-mid')

  seed(registryPath, [
    baseRow({
      appSessionId: 'app-old',
      engineSessionId: 'engine-old',
      shutdown: 'clean',
      lastAttachedAt: 100,
    }),
    baseRow({
      appSessionId: 'app-new',
      engineSessionId: 'engine-new',
      shutdown: 'clean',
      lastAttachedAt: 300,
    }),
    baseRow({
      appSessionId: 'app-mid',
      engineSessionId: 'engine-mid',
      shutdown: null, // will be marked crashed
      enginePid: 2,
      socketPath: join(storageDir, 'gone.sock'),
      lastAttachedAt: 200,
    }),
  ])

  const { registry } = makeRegistry({ storageDir, isProcessAlive: () => false })
  const restorable = await registry.launch()

  expect(restorable.map(r => r.appSessionId)).toEqual(['app-new', 'app-mid', 'app-old'])
  expect(restorable.find(r => r.appSessionId === 'app-mid')!.shutdown).toBe('crashed')
})

/* ------------------------------------------------------------------------- *
 * (5) write points — each updates the right fields
 * ------------------------------------------------------------------------- */

test('upsertOnSpawn creates a live row with null engineSessionId', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({
    appSessionId: 'app-1',
    cwd: '/Users/pt/cat-code',
    title: 'first session',
    enginePid: 4321,
    socketPath: '/tmp/catcode/s0.sock',
  })

  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(1)
  const row = doc.sessions[0]!
  expect(row.appSessionId).toBe('app-1')
  expect(row.engineSessionId).toBeNull()
  expect(row.shutdown).toBeNull()
  expect(row.title).toBe('first session')
  expect(row.forked).toBe(false)
  expect(row.enginePid).toBe(4321)
  expect(row.socketPath).toBe('/tmp/catcode/s0.sock')
  expect(row.restartCount).toBe(0)
})

// A resume spawn seeds the engine id immediately instead of waiting for the
// ready frame to echo it. Without this the row spends the whole spawn window
// unable to be joined to its own transcript, and an opened history session
// renders as a second brand-new row at the top of the sidebar before collapsing
// back into place — the operator-visible "jump to top, then move back".
test('upsertOnSpawn seeds engineSessionId when the spawn is a resume', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({
    appSessionId: 'app-1',
    cwd: '/Users/pt/cat-code',
    engineSessionId: 'engine-42',
  })

  const row = readDoc(registryPath).sessions[0]!
  expect(row.engineSessionId).toBe('engine-42')
  // Still a fresh spawn in every other respect — seeding the id must not fake
  // send-recency (CC-2: only a real turn bumps `lastMessageSentAt`).
  expect(row.lastMessageSentAt).toBeNull()
  expect(row.shutdown).toBeNull()
  expect(row.restartCount).toBe(0)
})

test('forked provenance defaults false, persists true, and changes only when explicitly supplied', async () => {
  const { registry, registryPath, storageDir } = makeRegistry()
  writeTranscript(storageDir, 'engine-fork')

  await registry.upsertOnSpawn({
    appSessionId: 'app-fork',
    cwd: '/Users/pt/cat-code',
    engineSessionId: 'engine-fork',
    forked: true,
  })
  expect(readDoc(registryPath).sessions[0]!.forked).toBe(true)

  // Restore/restart callers may omit provenance; that must retain the row's
  // durable value rather than resetting it to the new-row default.
  await registry.upsertOnSpawn({
    appSessionId: 'app-fork',
    cwd: '/Users/pt/cat-code',
  })
  expect(readDoc(registryPath).sessions[0]!.forked).toBe(true)

  await registry.markClean('app-fork')
  const reloaded = makeRegistry({ storageDir })
  await reloaded.registry.launch()
  expect(reloaded.registry.findSession('app-fork')?.forked).toBe(true)

  await reloaded.registry.upsertOnSpawn({
    appSessionId: 'app-fork',
    cwd: '/Users/pt/cat-code',
    forked: false,
  })
  expect(reloaded.registry.findSession('app-fork')?.forked).toBe(false)
})

test('pre-forked-field registry rows migrate in place as ordinary sessions', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-legacy')
  const legacy = baseRow({
    appSessionId: 'app-legacy',
    engineSessionId: 'engine-legacy',
    shutdown: 'clean',
  })
  const { forked: _forked, ...legacyWithoutForked } = legacy
  writeFileSync(
    registryPath,
    `${JSON.stringify({
      registryVersion: REGISTRY_VERSION,
      hostPid: 999999,
      updatedAt: Date.now(),
      sessions: [legacyWithoutForked],
    }, null, 2)}\n`,
  )

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()

  expect(registry.findSession('app-legacy')?.forked).toBe(false)
  expect(readDoc(registryPath).registryVersion).toBe(REGISTRY_VERSION)
})

test('merge preserves a concurrent forked update across an unrelated stale-row write', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-shared')
  seed(registryPath, [
    baseRow({
      appSessionId: 'app-shared',
      engineSessionId: 'engine-shared',
      shutdown: 'clean',
      forked: false,
    }),
  ])

  const first = makeRegistry({ storageDir }).registry
  const stale = makeRegistry({ storageDir }).registry
  await first.launch()
  await stale.launch()

  await first.upsertOnSpawn({
    appSessionId: 'app-shared',
    cwd: '/Users/pt/cat-code',
    forked: true,
  })
  // This registry still has the pre-update false value. Its unrelated attach
  // timestamp write must not roll back the trusted provenance written above.
  await stale.touchAttached('app-shared')

  expect(readDoc(registryPath).sessions[0]!.forked).toBe(true)
})

test('upsertOnSpawn on an existing appSessionId refreshes advisory fields + bumps restartCount', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', enginePid: 1, socketPath: '/s0' })
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', enginePid: 2, socketPath: '/s1' })

  const doc = readDoc(registryPath)
  expect(doc.sessions.length).toBe(1)
  const row = doc.sessions[0]!
  expect(row.enginePid).toBe(2)
  expect(row.socketPath).toBe('/s1')
  expect(row.restartCount).toBe(1)
  expect(row.shutdown).toBeNull()
})

test('fillEngineSessionId bridges the two ids on the ready frame', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })
  await registry.fillEngineSessionId('app-1', 'engine-42')

  expect(readDoc(registryPath).sessions[0]!.engineSessionId).toBe('engine-42')
})

test('setTitle and touchAttached update only their fields', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })
  const before = readDoc(registryPath).sessions[0]!.lastAttachedAt

  await registry.setTitle('app-1', 'renamed')
  await new Promise(r => setTimeout(r, 2))
  await registry.touchAttached('app-1')

  const row = readDoc(registryPath).sessions[0]!
  expect(row.title).toBe('renamed')
  expect(row.lastAttachedAt).toBeGreaterThanOrEqual(before)
})

// `titleUpdatedAt` is the app's half of the title-precedence rule the renderer
// applies (`app/renderer/src/sessionsCatalogState.ts` pickTitle). It must move ONLY
// on a real change of intent: a restore replays the row's own title back through
// upsertOnSpawn (`app/host/host.ts:332`), and re-stamping there would let an
// untouched title outrank a newer terminal `/rename` on every reopen.
test('titleUpdatedAt stamps on a real title change and NOT on a restore replay', async () => {
  const { registry, registryPath } = makeRegistry()

  // A spawn with no title records no intent at all.
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })
  expect(readDoc(registryPath).sessions[0]!.titleUpdatedAt).toBeUndefined()

  await registry.setTitle('app-1', 'renamed')
  const stamped = readDoc(registryPath).sessions[0]!.titleUpdatedAt
  expect(typeof stamped).toBe('number')

  // Restore feeds the SAME title straight back in — the stamp must not move.
  await new Promise(r => setTimeout(r, 2))
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', title: 'renamed' })
  expect(readDoc(registryPath).sessions[0]!.titleUpdatedAt).toBe(stamped)

  // A genuinely different title IS a new intent.
  await new Promise(r => setTimeout(r, 2))
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', title: 'renamed again' })
  const restamped = readDoc(registryPath).sessions[0]!.titleUpdatedAt!
  expect(restamped).toBeGreaterThan(stamped!)
  expect(readDoc(registryPath).sessions[0]!.title).toBe('renamed again')
})

test('a fresh row created WITH a title stamps titleUpdatedAt, and it survives a reload', async () => {
  const { registry, registryPath, storageDir } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', title: 'Seeded at open' })
  // The row has to reach the reload with content behind it: a row that never
  // acquired an engineSessionId is reaped at launch whatever its title says.
  await registry.fillEngineSessionId('app-1', 'engine-1')
  writeTranscript(storageDir, 'engine-1')
  const stamped = readDoc(registryPath).sessions[0]!.titleUpdatedAt
  expect(typeof stamped).toBe('number')

  const reloaded = makeRegistry({ storageDir })
  await reloaded.registry.launch()
  expect(reloaded.registry.sessions[0]!.titleUpdatedAt).toBe(stamped)
})

test('markClean sets shutdown clean, keeps advisory fields and the row', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({
    appSessionId: 'app-1',
    cwd: '/a',
    enginePid: 111,
    socketPath: '/s0',
  })
  await registry.fillEngineSessionId('app-1', 'engine-1')
  await registry.markClean('app-1')

  const row = readDoc(registryPath).sessions[0]!
  expect(row.shutdown).toBe('clean')
  expect(row.enginePid).toBe(111)
  expect(row.socketPath).toBe('/s0')
  expect(row.engineSessionId).toBe('engine-1') // durable field preserved
})

test('write points that reference an unknown appSessionId are no-ops that log', async () => {
  const { registry, logs } = makeRegistry()
  await registry.fillEngineSessionId('nope', 'engine-x')
  await registry.setTitle('nope', 't')
  await registry.markClean('nope')
  await registry.markMessageSent('nope')
  expect(registry.sessions.length).toBe(0)
  expect(logs.filter(l => l.includes('no row for')).length).toBe(4)
})

test('markMessageSent is the ONLY write point that touches lastMessageSentAt (CC-2)', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })
  // A fresh spawn has SENT nothing — attach/open must never fabricate recency.
  expect(readDoc(registryPath).sessions[0]!.lastMessageSentAt).toBeNull()

  // None of attach, the two-id bridge, advisory refresh, or a re-spawn/restore
  // (upsertOnSpawn on an existing id) may stamp it.
  await registry.touchAttached('app-1')
  await registry.fillEngineSessionId('app-1', 'engine-1')
  await registry.setAdvisoryRuntime('app-1', { enginePid: 9, socketPath: '/s9' })
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', enginePid: 7 })
  expect(readDoc(registryPath).sessions[0]!.lastMessageSentAt).toBeNull()

  // Only markMessageSent stamps it.
  const before = Date.now()
  await registry.markMessageSent('app-1')
  const stamped = readDoc(registryPath).sessions[0]!.lastMessageSentAt
  expect(typeof stamped).toBe('number')
  expect(stamped as number).toBeGreaterThanOrEqual(before)

  // A LATER attach / re-spawn (restore) must NOT clobber the stamp back to null.
  await registry.touchAttached('app-1')
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a', enginePid: 8 })
  expect(readDoc(registryPath).sessions[0]!.lastMessageSentAt).toBe(stamped)
})

test('lastMessageSentAt persists across restart and defaults null for pre-field rows (CC-2)', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  writeTranscript(storageDir, 'engine-stamped')
  writeTranscript(storageDir, 'engine-legacy')

  const stamped = baseRow({
    appSessionId: 'app-stamped',
    engineSessionId: 'engine-stamped',
    shutdown: 'clean',
    lastMessageSentAt: 1_700_000_500_000,
  })
  // A legacy row whose on-disk JSON omits the field entirely (written before it
  // existed) — validateRow must default it to null, not drop the row.
  const legacyRaw = {
    appSessionId: 'app-legacy',
    engineSessionId: 'engine-legacy',
    cwd: '/Users/pt/cat-code',
    createdAt: 1_700_000_000_000,
    lastAttachedAt: 1_700_000_000_000,
    shutdown: 'clean',
  }
  const doc = {
    registryVersion: REGISTRY_VERSION,
    hostPid: 999999,
    updatedAt: Date.now(),
    sessions: [stamped, legacyRaw],
  }
  writeFileSync(registryPath, `${JSON.stringify(doc, null, 2)}\n`)

  const { registry } = makeRegistry({ storageDir })
  await registry.launch()

  expect(registry.findSession('app-stamped')?.lastMessageSentAt).toBe(1_700_000_500_000)
  expect(registry.findSession('app-legacy')?.lastMessageSentAt).toBeNull()
})

/* ------------------------------------------------------------------------- *
 * §5 — atomic write under a simulated concurrent writer (no torn JSON)
 * ------------------------------------------------------------------------- */

test('atomic writes under a simulated concurrent writer never produce torn JSON', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')

  // Two registries pointed at the SAME file — the DR-2 shared-file scenario.
  const logsA: string[] = []
  const logsB: string[] = []
  const a = new SessionRegistry({ storageDir, log: l => logsA.push(l) })
  const b = new SessionRegistry({ storageDir, log: l => logsB.push(l) })

  // Interleave many writes from both. The advisory lock + atomic rename keeps
  // reads untorn, and the merge-under-lock preserves both writers' rows.
  // (upsertOnSpawn returns reaped ids since F5; this test ignores them.)
  const work: Promise<string[]>[] = []
  for (let i = 0; i < 25; i++) {
    work.push(a.upsertOnSpawn({ appSessionId: `a-${i}`, cwd: '/a' }))
    work.push(b.upsertOnSpawn({ appSessionId: `b-${i}`, cwd: '/b' }))
  }
  await Promise.all(work)

  // The file is always parseable (never torn) and is a valid registry document.
  const doc = readDoc(registryPath)
  expect(doc.registryVersion).toBe(REGISTRY_VERSION)
  expect(Array.isArray(doc.sessions)).toBe(true)
  expect(doc.sessions).toHaveLength(50)
  // Every row is a well-formed row (no partial write bled through).
  for (const row of doc.sessions) {
    expect(typeof row.appSessionId).toBe('string')
    expect(row.appSessionId.length).toBeGreaterThan(0)
    expect(typeof row.cwd).toBe('string')
  }
})

test('a failed registry read preserves the existing document and disables writes', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const seededRow = baseRow({ appSessionId: 'app-preserved' })
  seed(registryPath, [seededRow])

  const { registry, logs } = makeRegistry({
    storageDir,
    readRegistryFile: () => {
      throw new Error('EACCES (simulated)')
    },
  })

  await registry.launch()

  expect(readDoc(registryPath).sessions).toEqual([seededRow])
  expect(registry.lastWriteFailed).toBe(true)
  expect(logs.some(line => line.includes('disabling registry writes'))).toBe(
    true,
  )
})

test('a held lock fails the WRITE, not the session (in-memory doc still advances)', async () => {
  const storageDir = tempDir()
  const logs: string[] = []
  const registry = new SessionRegistry({
    storageDir,
    log: l => logs.push(l),
    // Simulate a permanently-held lock: acquire always rejects.
    acquireLock: async () => {
      throw new Error('ELOCKED (simulated held lock)')
    },
  })

  // The call resolves (does not throw) even though the write can't happen.
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })

  // In-memory state advanced (the session is unaffected)…
  expect(registry.sessions.map(r => r.appSessionId)).toEqual(['app-1'])
  // …and the failure was logged, not thrown.
  expect(logs.some(l => l.includes('could not acquire lock'))).toBe(true)
  // Nothing was written to disk.
  expect(existsSync(join(storageDir, 'registry.json'))).toBe(false)
})

/* ------------------------------------------------------------------------- *
 * default transcript-path encoding matches the engine's (simple-path case)
 * ------------------------------------------------------------------------- */

test('default transcript path resolves and reaps against the real engine encoding', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const configDir = tempDir()

  // Point config-home at a hermetic dir and lay down a transcript the way the
  // engine does: <config>/projects/<sanitizePath(cwd)>/<engineSessionId>.jsonl.
  const priorConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    const cwd = '/Users/pt/some-project'
    const sanitized = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const projectDir = join(configDir, 'projects', sanitized)
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'engine-real.jsonl'), '{}\n')

    seed(registryPath, [
      baseRow({ appSessionId: 'app-real', engineSessionId: 'engine-real', cwd, shutdown: 'clean' }),
      baseRow({
        appSessionId: 'app-missing',
        engineSessionId: 'engine-missing',
        cwd,
        shutdown: 'clean',
      }),
    ])

    // NOTE: no transcriptPathFor override — exercises defaultTranscriptPath.
    const registry = new SessionRegistry({ storageDir, log: () => {} })
    const restorable = await registry.launch()
    expect(restorable.map(r => r.appSessionId)).toEqual(['app-real'])
  } finally {
    if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = priorConfig
  }
})

test('default registry dir honors CLAUDE_CONFIG_DIR and NFC-normalizes like the engine config home', () => {
  const configDir = join(tempDir(), 'café-config')
  const priorConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    expect(defaultRegistryDir()).toBe(join(configDir.normalize('NFC'), 'desktop'))
  } finally {
    if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = priorConfig
  }
})

test('default transcript path finds long-path project dirs by sanitized prefix', () => {
  const configDir = tempDir()
  const priorConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    const cwd = `/tmp/${'very-long-project-name-'.repeat(12)}`
    const sanitized = cwd.normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-')
    const projectDir = join(configDir, 'projects', `${sanitized.slice(0, 200)}-enginehash`)
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'engine-long.jsonl'), '{}\n')

    expect(defaultTranscriptPath(cwd, 'engine-long')).toBe(join(projectDir, 'engine-long.jsonl'))
  } finally {
    if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = priorConfig
  }
})

/* ------------------------------------------------------------------------- *
 * Host-plane review LOW fixes (2026-07-05): F4 advisory split · F3 markCrashed
 * · F6 NFC parity
 * ------------------------------------------------------------------------- */

test('F4: setAdvisoryRuntime refreshes pid/socketPath WITHOUT bumping restartCount or lastAttachedAt', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })
  const before = readDoc(registryPath).sessions[0]!

  await registry.setAdvisoryRuntime('app-1', { enginePid: 777, socketPath: '/s7' })

  const row = readDoc(registryPath).sessions[0]!
  expect(row.enginePid).toBe(777)
  expect(row.socketPath).toBe('/s7')
  // The hint refresh is not a re-spawn: the counter and recency are untouched.
  expect(row.restartCount).toBe(0)
  expect(row.lastAttachedAt).toBe(before.lastAttachedAt)
  expect(row.shutdown).toBeNull()
})

test('F3: markCrashed flips a LIVE row to crashed + retains advisory fields, but never relabels a terminal row', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.upsertOnSpawn({ appSessionId: 'app-live', cwd: '/a', enginePid: 1, socketPath: '/s0' })
  await registry.upsertOnSpawn({ appSessionId: 'app-closed', cwd: '/a' })
  await registry.markClean('app-closed')

  await registry.markCrashed('app-live')
  await registry.markCrashed('app-closed') // terminal — must be a no-op

  const doc = readDoc(registryPath)
  const live = doc.sessions.find(r => r.appSessionId === 'app-live')!
  const closed = doc.sessions.find(r => r.appSessionId === 'app-closed')!
  expect(live.shutdown).toBe('crashed')
  expect(live.enginePid).toBe(1)
  expect(live.socketPath).toBe('/s0')
  expect(closed.shutdown).toBe('clean')
})

test('F6: defaultTranscriptPath NFC-normalizes the cwd so a decomposed-Unicode path finds the engine-written transcript', () => {
  const configDir = tempDir()
  const priorConfig = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = configDir
  try {
    // The engine canonicalizes realpath+NFC before sanitizing
    // (sessionStoragePortable.ts canonicalizePath), so its project dir comes
    // from the NFC form: 'café' = 'café' → sanitize → 'caf-'. The NFD form
    // 'café' would sanitize to 'cafe-' — a DIFFERENT dir.
    const cwdNfc = '/tmp/café-proj'
    const cwdNfd = '/tmp/café-proj'
    expect(cwdNfc).not.toBe(cwdNfd) // distinct code points…
    expect(cwdNfd.normalize('NFC')).toBe(cwdNfc) // …same canonical path

    const sanitizedNfc = cwdNfc.replace(/[^a-zA-Z0-9]/g, '-')
    const projectDir = join(configDir, 'projects', sanitizedNfc)
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'engine-nfc.jsonl'), '{}\n')

    // A registry row minted before the F6 fix may carry the NFD spelling; the
    // resolver must still land on the engine's NFC-derived dir.
    const resolved = defaultTranscriptPath(cwdNfd, 'engine-nfc')
    expect(resolved).toBe(join(projectDir, 'engine-nfc.jsonl'))
    expect(existsSync(resolved)).toBe(true)
  } finally {
    if (priorConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = priorConfig
  }
})

/* ------------------------------------------------------------------------- *
 * user-visible text rule — registry diagnostics carry no em dash
 * ------------------------------------------------------------------------- */

// CLAUDE.md §7 bans the em dash from text a user reads. These lines are
// main-process diagnostics rather than a rendered surface, but they are the
// only prose this file emits and they sit outside the renderer text guard's
// scan root, which is how four of them survived the repo-wide sweep. Drive the
// paths that assemble a message from more than one fragment, so a REWRITTEN
// message is checked too rather than only today's spelling.
test('registry diagnostics carry no em dash (user-visible text rule)', async () => {
  const corruptDir = tempDir()
  writeFileSync(join(corruptDir, 'registry.json'), '{ this is not valid json ')
  const corrupt = makeRegistry({ storageDir: corruptDir })
  await corrupt.registry.launch()

  const reapDir = tempDir()
  writeTranscript(reapDir, 'engine-real')
  seed(join(reapDir, 'registry.json'), [
    baseRow({
      appSessionId: 'app-real',
      engineSessionId: 'engine-real',
      shutdown: 'clean',
    }),
    baseRow({
      appSessionId: 'app-empty',
      engineSessionId: null,
      shutdown: 'clean',
    }),
  ])
  const reap = makeRegistry({ storageDir: reapDir })
  await reap.registry.launch()

  const lockLogs: string[] = []
  const locked = new SessionRegistry({
    storageDir: tempDir(),
    log: line => lockLogs.push(line),
    acquireLock: async () => {
      throw new Error('ELOCKED (simulated held lock)')
    },
  })
  await locked.upsertOnSpawn({ appSessionId: 'app-1', cwd: '/a' })

  // A storage dir that cannot be created: its parent is a regular file.
  const blockedParent = join(tempDir(), 'not-a-dir')
  writeFileSync(blockedParent, 'x')
  const dirLogs: string[] = []
  const blocked = new SessionRegistry({
    storageDir: join(blockedParent, 'registry'),
    log: line => dirLogs.push(line),
  })
  await blocked.upsertOnSpawn({ appSessionId: 'app-2', cwd: '/b' })

  const lines = [...corrupt.logs, ...reap.logs, ...lockLogs, ...dirLogs]
  // Pin that each message actually ran, so an empty sweep cannot pass.
  expect(lines.some(l => l.includes('CORRUPT'))).toBe(true)
  expect(lines.some(l => l.includes('never acquired content'))).toBe(true)
  expect(lines.some(l => l.includes('could not acquire lock'))).toBe(true)
  expect(lines.some(l => l.includes('could not ensure'))).toBe(true)
  for (const line of lines) {
    expect(line).not.toContain('—')
  }
})

/* ------------------------------------------------------------------------- *
 * Peer fields — name / createdBy / peerWakeBlocked (PEER-SESSIONS §2, §6;
 * HOST-REQUEST-PLANE §5, HR4)
 * ------------------------------------------------------------------------- */

test('a row written before peer names existed gains one on its next spawn, and keeps it', async () => {
  // The whole additive-migration claim in PEER-SESSIONS §2: no migration step,
  // no schema bump — the row simply has no `name` on disk and the spawn fills it.
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  seed(registryPath, [
    baseRow({ appSessionId: 'app-old', engineSessionId: 'engine-old', shutdown: 'clean' }),
  ])
  writeTranscript(storageDir, 'engine-old')
  const { registry } = makeRegistry({ storageDir })
  await registry.launch()
  expect(registry.findSession('app-old')?.name).toBeUndefined()

  await registry.upsertOnSpawn({
    appSessionId: 'app-old',
    cwd: '/Users/pt/cat-code',
    name: 'Bear',
    createdBy: 'app-creator',
  })
  expect(registry.findSession('app-old')?.name).toBe('Bear')
  expect(registry.findSession('app-old')?.createdBy).toBe('app-creator')

  // Write-once: a later spawn replays whatever the caller has and must NOT
  // rename the session or re-parent it. Restore takes this exact path.
  await registry.upsertOnSpawn({
    appSessionId: 'app-old',
    cwd: '/Users/pt/cat-code',
    name: 'Quartz',
    createdBy: 'app-someone-else',
  })
  expect(registry.findSession('app-old')?.name).toBe('Bear')
  expect(registry.findSession('app-old')?.createdBy).toBe('app-creator')

  // …and it is the DISK that carries it, not just the in-memory doc.
  expect(readDoc(registryPath).sessions[0]?.name).toBe('Bear')
})

test('peerWakeBlocked survives a relaunch, clears to absent, and is gone once the row is reaped', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const first = makeRegistry({ storageDir })
  await first.registry.launch()
  await first.registry.upsertOnSpawn({
    appSessionId: 'app-blocked',
    cwd: '/Users/pt/cat-code',
    name: 'Bear',
  })
  await first.registry.fillEngineSessionId('app-blocked', 'engine-blocked')
  writeTranscript(storageDir, 'engine-blocked')
  expect(await first.registry.setPeerWakeBlocked('app-blocked', true)).toBe(true)
  await first.registry.markClean('app-blocked')

  // Relaunch: a fresh registry over the same file (the process-restart case).
  const second = makeRegistry({ storageDir })
  await second.registry.launch()
  expect(second.registry.findSession('app-blocked')?.peerWakeBlocked).toBe(true)
  expect(second.registry.findSession('app-blocked')?.name).toBe('Bear')

  // Only the user clears it, and clearing leaves no residue on disk: a cleared
  // row must be byte-identical to one that never carried the flag.
  expect(await second.registry.setPeerWakeBlocked('app-blocked', false)).toBe(true)
  expect(
    Object.prototype.hasOwnProperty.call(
      readDoc(registryPath).sessions[0] ?? {},
      'peerWakeBlocked',
    ),
  ).toBe(false)

  // Gone with the row: the reap drops rows whose transcript vanished, and the
  // flag has no life of its own after that.
  await second.registry.setPeerWakeBlocked('app-blocked', true)
  rmSync(join(storageDir, 'transcripts', 'engine-blocked.jsonl'))
  const third = makeRegistry({ storageDir })
  await third.registry.launch()
  expect(third.registry.findSession('app-blocked')).toBeUndefined()
  expect(readDoc(registryPath).sessions).toEqual([])
})

test('setPeerWakeBlocked reports an unknown id rather than silently succeeding', async () => {
  const { registry, logs } = makeRegistry()
  await registry.launch()
  expect(await registry.setPeerWakeBlocked('app-nobody', true)).toBe(false)
  expect(logs.some(line => line.includes('setPeerWakeBlocked: no row'))).toBe(true)
})

test('atBoundWithNothingReapable is true only when the registry is full of rows the reap cannot touch', async () => {
  // HOST-REQUEST-PLANE HR4. The eligibility test must be the SAME one
  // `enforceBound` uses: live and parked rows are exempt, so a registry full of
  // them has nothing to give back and a create must be refused rather than grow
  // the file.
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const parked = Array.from({ length: MAX_REGISTRY_SESSIONS }, (_, i) =>
    baseRow({
      appSessionId: `app-${i}`,
      engineSessionId: `engine-${i}`,
      shutdown: 'clean',
    }),
  )
  seed(registryPath, parked)
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) writeTranscript(storageDir, `engine-${i}`)
  const { registry } = makeRegistry({ storageDir, acquireLock: async () => async () => {} })
  await registry.launch()

  // Full, but every row is a closed row the reap may drop.
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  expect(registry.atBoundWithNothingReapable()).toBe(false)

  // Park every row (IDLE-PARK: an open tab whose engine was reclaimed). Parked
  // rows leave the live count AND are exempt from the reap, which is the exact
  // hole HR4 closes.
  for (let i = 0; i < MAX_REGISTRY_SESSIONS; i++) {
    await registry.upsertOnSpawn({ appSessionId: `app-${i}`, cwd: '/Users/pt/cat-code' })
    await registry.markParked(`app-${i}`)
  }
  expect(registry.atBoundWithNothingReapable()).toBe(true)

  // HR4 is opt-in. Operator admission may exceed the parked-tab bound without
  // removing existing tabs when there is no retained live writer identity.
  await registry.upsertOnSpawn({ appSessionId: 'operator-new', cwd: '/Users/pt/cat-code' })
  await registry.markParked('operator-new')
  expect(registry.sessions.length).toBe(MAX_REGISTRY_SESSIONS + 1)
  expect(registry.sessions.filter(row => row.shutdown === 'parked').length).toBe(MAX_REGISTRY_SESSIONS + 1)
  writeTranscript(storageDir, 'managed-operator-engine')
  await registry.registerManagedHistorySession({
    appSessionId: 'managed-operator', engineSessionId: 'managed-operator-engine',
    cwd: '/managed', binding: managedBinding,
  })
  expect(registry.sessions.filter(row => row.shutdown === 'parked').length).toBe(MAX_REGISTRY_SESSIONS + 1)

  // One reapable row is enough to allow a create again.
  await registry.upsertOnSpawn({ appSessionId: 'app-0', cwd: '/Users/pt/cat-code' })
  await registry.markClean('app-0')
  expect(registry.atBoundWithNothingReapable()).toBe(false)
})

test('a concurrent writer never rolls back a name or a wake block it did not change', async () => {
  // The merge rule for the three peer fields, in the shape the registry's own
  // concurrent-writer tests use: two instances over one file, each holding a
  // stale snapshot of the other's row.
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  const a = makeRegistry({ storageDir })
  const b = makeRegistry({ storageDir })
  await a.registry.launch()
  await a.registry.upsertOnSpawn({
    appSessionId: 'app-shared',
    cwd: '/Users/pt/cat-code',
    name: 'Bear',
  })
  await b.registry.launch()

  // A writes the wake block; B, which never touched that field, then writes an
  // unrelated change to the SAME row.
  await a.registry.setPeerWakeBlocked('app-shared', true)
  await b.registry.touchAttached('app-shared')

  const persisted = readDoc(registryPath).sessions.find(
    row => row.appSessionId === 'app-shared',
  )
  expect(persisted?.name).toBe('Bear')
  expect(persisted?.peerWakeBlocked).toBe(true)
})


test('pending input protects a pre-ready row through launch until recovery is dismissed', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  seed(registryPath, [baseRow({ appSessionId: 'pending-chat', engineSessionId: null, shutdown: 'clean' })])
  const protectedRegistry = new SessionRegistry({ storageDir, retainSession: id => id === 'pending-chat', log: () => {} })
  await protectedRegistry.launch()
  expect(protectedRegistry.findSession('pending-chat')?.engineSessionId).toBeNull()
  const nextLaunch = new SessionRegistry({ storageDir, log: () => {} })
  await nextLaunch.launch()
  expect(nextLaunch.findSession('pending-chat')).toBeUndefined()
})

const managedBinding = {
  kind: 'managed' as const,
  storageRootId: '11111111-1111-4111-8111-111111111111',
  storageId: '22222222-2222-4222-8222-222222222222',
}

test('explicit empty cleanup removes closed project and managed rows without touching files', async () => {
  for (const binding of [{ kind: 'project' as const }, managedBinding]) {
    const { registry, storageDir, registryPath } = makeRegistry()
    await registry.launch()
    await registry.upsertOnSpawn({ appSessionId: 'empty', cwd: storageDir, binding })
    await registry.fillEngineSessionId('empty', 'empty-engine')
    writeTranscript(storageDir, 'empty-engine')
    const path = join(storageDir, 'transcripts', 'empty-engine.jsonl')
    writeFileSync(path, '{"type":"summary"}\n')
    const sentinel = join(storageDir, 'keep.txt')
    writeFileSync(sentinel, 'managed work')
    expect(await registry.discardEmptySession('empty')).toBe(false)
    await registry.markParked('empty')
    expect(await registry.discardEmptySession('empty')).toBe(false)
    await registry.markClean('empty')
    expect(await registry.discardEmptySession('empty')).toBe(true)
    expect(await registry.discardEmptySession('empty')).toBe(false)
    expect(registry.sessions).toEqual([])
    expect(readDoc(registryPath).sessions).toEqual([])
    expect(readFileSync(path, 'utf8')).toBe('{"type":"summary"}\n')
    expect(readFileSync(sentinel, 'utf8')).toBe('managed work')
  }
})

test('startup removes metadata-only legacy and missing never-used managed identities', async () => {
  const { registry, storageDir, registryPath } = makeRegistry()
  writeTranscript(storageDir, 'metadata')
  writeFileSync(join(storageDir, 'transcripts', 'metadata.jsonl'), '{"type":"summary"}\n')
  seed(registryPath, [
    baseRow({ appSessionId: 'legacy', engineSessionId: 'metadata' }),
    baseRow({ appSessionId: 'managed', engineSessionId: 'missing', binding: managedBinding, hasAcceptedInput: false }),
  ])
  expect(await registry.launch()).toEqual([])
  expect(registry.lastRemovedEmptySessionIds.sort()).toEqual(['legacy', 'managed'])
  expect(readDoc(registryPath).sessions).toEqual([])
})

test('accepted aborted input, sent messages, forks, and pending recovery retain empty rows', async () => {
  let retained = true
  const { registry, storageDir, registryPath } = makeRegistry({
    retainSession: id => id === 'pending' && retained,
  })
  const rows = [
    baseRow({ appSessionId: 'accepted', engineSessionId: null, hasAcceptedInput: true }),
    baseRow({ appSessionId: 'sent', engineSessionId: null, lastMessageSentAt: 123 }),
    baseRow({ appSessionId: 'fork', engineSessionId: null, forked: true }),
    baseRow({ appSessionId: 'pending', engineSessionId: null }),
  ]
  seed(registryPath, rows)
  await registry.launch()
  for (const row of rows) expect(await registry.discardEmptySession(row.appSessionId)).toBe(false)
  retained = false
  expect(await registry.discardEmptySession('pending')).toBe(true)
  const relaunched = makeRegistry({ storageDir }).registry
  expect((await relaunched.launch()).map(row => row.appSessionId).sort()).toEqual(['accepted', 'fork', 'sent'])
})

test('malformed, oversized, nonregular, symlink and conversation transcripts survive cleanup', async () => {
  const { registry, storageDir, registryPath } = makeRegistry()
  const dir = join(storageDir, 'transcripts')
  mkdirSync(dir)
  const contents = {
    malformed: '{"type":"summary"}\nnot json',
    oversized: ' '.repeat(1024 * 1024 + 1),
    user: '{"type":"user"}\n',
    assistant: '{"type":"assistant"}\n',
  }
  for (const [id, text] of Object.entries(contents)) writeFileSync(join(dir, `${id}.jsonl`), text)
  mkdirSync(join(dir, 'directory.jsonl'))
  symlinkSync(join(dir, 'user.jsonl'), join(dir, 'symlink.jsonl'))
  symlinkSync(join(dir, 'missing.jsonl'), join(dir, 'dangling.jsonl'))
  const ids = [...Object.keys(contents), 'directory', 'symlink', 'dangling']
  seed(registryPath, ids.map(id => baseRow({ appSessionId: id, engineSessionId: id })))
  await registry.launch()
  for (const id of ids) expect(await registry.discardEmptySession(id)).toBe(false)
  expect(registry.sessions).toHaveLength(ids.length)
})

test('quit cleans newly closed empty live and parked rows but retains crashed rows and return semantics', async () => {
  const { registry, registryPath } = makeRegistry()
  await registry.launch()
  for (const id of ['live', 'parked', 'crashed', 'accepted']) {
    await registry.upsertOnSpawn({ appSessionId: id, cwd: '/test' })
  }
  await registry.markParked('parked')
  await registry.markCrashed('crashed')
  await registry.markInputAccepted('accepted')
  expect(registry.markLiveCleanSync().sort()).toEqual(['accepted', 'live', 'parked'])
  expect(registry.lastRemovedEmptySessionIds.sort()).toEqual(['live', 'parked'])
  expect(registry.sessions.map(row => row.appSessionId).sort()).toEqual(['accepted', 'crashed'])
  expect(readDoc(registryPath).sessions).toEqual(registry.sessions)
})

test('cleanup evaluates accepted-input evidence written before acquiring its lock', async () => {
  const storageDir = tempDir()
  const registryPath = join(storageDir, 'registry.json')
  let addEvidence = false
  const { registry } = makeRegistry({
    storageDir,
    acquireLock: async () => {
      if (addEvidence) {
        const current = readDoc(registryPath)
        current.sessions[0]!.hasAcceptedInput = true
        writeFileSync(registryPath, JSON.stringify(current))
      }
      return async () => {}
    },
  })
  await registry.launch()
  await registry.upsertOnSpawn({ appSessionId: 'race', cwd: storageDir })
  await registry.markClean('race')
  addEvidence = true
  expect(await registry.discardEmptySession('race')).toBe(false)
  expect(registry.findSession('race')?.hasAcceptedInput).toBe(true)
  expect(readDoc(registryPath).sessions[0]?.hasAcceptedInput).toBe(true)
})

test('moving and unreadable relocation records protect empty rows at startup and explicit cleanup', async () => {
  const storageDir = tempDir()
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = storageDir
  try {
    const engineId = '33333333-3333-4333-8333-333333333333'
    const appId = '44444444-4444-4444-8444-444444444444'
    const { registry, registryPath } = makeRegistry({ storageDir })
    const records = join(storageDir, 'session-relocations')
    mkdirSync(records)
    const recordPath = join(records, `${engineId}.json`)
    const source = { cwd: '/managed', binding: managedBinding }
    writeFileSync(recordPath, JSON.stringify({
      version: 1, engineSessionId: engineId, appSessionId: appId,
      phase: 'moving', original: source, source,
      target: { cwd: '/project', binding: { kind: 'project' } },
      controls: { mode: 'default' }, backup: '/backup', movedAt: 1,
    }))
    seed(registryPath, [baseRow({
      appSessionId: appId, engineSessionId: engineId, cwd: '/managed',
      binding: managedBinding, hasAcceptedInput: false,
    })])
    await registry.launch()
    expect(await registry.discardEmptySession(appId)).toBe(false)
    writeFileSync(recordPath, 'broken record')
    expect(await registry.discardEmptySession(appId)).toBe(false)
    expect((await makeRegistry({ storageDir }).registry.launch())).toHaveLength(1)
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  }
})

test('peerOpenedAt replaces on each spawn that carries it and survives a reload', async () => {
  const storageDir = mkdtempSync(join(tmpdir(), 'registry-peer-opened-'))
  const { registry, registryPath } = makeRegistry({ storageDir })
  await registry.launch()
  await registry.upsertOnSpawn({ appSessionId: 'app-a', cwd: '/isolated', peerOpenedAt: 100 })
  await registry.upsertOnSpawn({ appSessionId: 'app-a', cwd: '/isolated' })
  expect(registry.findSession('app-a')?.peerOpenedAt).toBe(100)
  await registry.upsertOnSpawn({ appSessionId: 'app-a', cwd: '/isolated', peerOpenedAt: 200 })
  expect(readDoc(registryPath).sessions[0]?.peerOpenedAt).toBe(200)
})

test('unconfirmed injected writers survive launch, empty pruning and full admission until late exit', async () => {
  const storageDir = tempDir()
  const socketPath = join(storageDir, 'owned.sock')
  writeFileSync(socketPath, '')
  let alive = true
  const killed: number[] = []
  const probes: Partial<RegistryOptions> = {
    storageDir, sidecarCommandMarker: 'owned-fixture',
    isProcessAlive: pid => alive && pid === 812345,
    processCommand: () => 'owned-fixture',
    killProcess: pid => { killed.push(pid) }, // successful TERM, deliberately no exit
  }
  seed(join(storageDir, 'registry.json'), Array.from({ length: MAX_REGISTRY_SESSIONS }, (_, i) => baseRow({
    appSessionId: `writer-${i}`, engineSessionId: i % 2 ? 'missing-transcript' : null,
    enginePid: 812345, socketPath, shutdown: null,
  })))
  const first = makeRegistry(probes).registry
  await first.launch()
  expect(killed.length).toBe(MAX_REGISTRY_SESSIONS)
  expect(await first.discardEmptySession('writer-0')).toBe(false)
  const relaunched = makeRegistry(probes).registry
  await relaunched.launch()
  expect(relaunched.restorable().length).toBe(MAX_REGISTRY_SESSIONS)
  expect(relaunched.atBoundWithNothingReapable()).toBe(true)
  await expect(relaunched.upsertOnSpawn({ appSessionId: 'new', cwd: '/fixture' })).rejects.toThrow('registry is full')
  await expect(relaunched.registerManagedHistorySession({
    appSessionId: 'managed-new', engineSessionId: 'managed-engine', cwd: '/managed', binding: managedBinding,
  })).rejects.toThrow('registry is full')
  expect(readDoc(join(storageDir, 'registry.json')).sessions.length).toBe(MAX_REGISTRY_SESSIONS)
  alive = false
  const afterExit = makeRegistry(probes).registry
  await afterExit.launch()
  expect(afterExit.restorable()).toEqual([])
  await afterExit.upsertOnSpawn({ appSessionId: 'new', cwd: '/fixture' })
  expect(afterExit.findSession('new')).toBeDefined()
})

test.each(['recycled-command', 'missing-socket'])('empty pruning does not retain invalid writer identity: %s', async invalid => {
  const storageDir = tempDir()
  const socketPath = join(storageDir, 'owned.sock')
  if (invalid !== 'missing-socket') writeFileSync(socketPath, '')
  const killed: number[] = []
  seed(join(storageDir, 'registry.json'), [baseRow({ appSessionId: 'invalid', engineSessionId: null,
    shutdown: null, enginePid: 812345, socketPath })])
  const { registry } = makeRegistry({ storageDir, sidecarCommandMarker: 'owned-fixture',
    isProcessAlive: pid => pid === 812345,
    processCommand: () => invalid === 'recycled-command' ? 'innocent-fixture' : 'owned-fixture',
    killProcess: pid => { killed.push(pid) },
  })
  await registry.launch()
  expect(registry.restorable()).toEqual([])
  expect(killed).toEqual([])
})

test('account selection survives registry reload and old rows migrate without selection', async () => {
  const h = makeRegistry()
  await h.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: '/workspace' })
  await h.registry.upsertOnSpawn({ appSessionId: 'legacy', cwd: '/workspace' })
  await h.registry.setAccountSelection('selected', { anthropic: 'claude-a', anthropicLoginGeneration: 3, openai: 'codex-b' })
  await h.registry.setAccountSelection('selected', { openai: 'codex-c' })
  const reloaded = makeRegistry({ storageDir: h.storageDir }).registry
  await reloaded.launch()
  expect(reloaded.findSession('selected')?.accountSelection).toEqual({ anthropic: 'claude-a', anthropicLoginGeneration: 3, openai: 'codex-c' })
  expect(reloaded.findSession('legacy')?.accountSelection).toBeUndefined()
})

test('concurrent registry writers preserve independent provider selections', async () => {
  const first = makeRegistry()
  await first.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: '/workspace' })
  const second = makeRegistry({ storageDir: first.storageDir })
  await second.registry.launch()
  await first.registry.setAccountSelection('selected', { anthropic: 'claude-a', anthropicLoginGeneration: 3 })
  await second.registry.setAccountSelection('selected', { openai: 'codex-b' })
  expect(readDoc(first.registryPath).sessions.find(row => row.appSessionId === 'selected')?.accountSelection)
    .toEqual({ anthropic: 'claude-a', anthropicLoginGeneration: 3, openai: 'codex-b' })
})

test('an older OpenAI writer cannot roll back a newer Claude login generation', async () => {
  const first = makeRegistry()
  await first.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: '/workspace' })
  await first.registry.setAccountSelection('selected', { anthropic: 'claude-a', anthropicLoginGeneration: 1 })
  const stale = makeRegistry({ storageDir: first.storageDir })
  await stale.registry.launch()
  await first.registry.setAccountSelection('selected', { anthropic: 'claude-a', anthropicLoginGeneration: 2 })
  await stale.registry.setAccountSelection('selected', { openai: 'codex-b' })
  expect(stale.registry.getAccountSelection('selected'))
    .toEqual({ anthropic: 'claude-a', anthropicLoginGeneration: 2, openai: 'codex-b' })
  expect(readDoc(first.registryPath).sessions.find(row => row.appSessionId === 'selected')?.accountSelection)
    .toEqual({ anthropic: 'claude-a', anthropicLoginGeneration: 2, openai: 'codex-b' })
})

test('account authority survives an older registry writer and follows the saved engine conversation', async () => {
  const h = makeRegistry()
  await h.registry.upsertOnSpawn({ appSessionId: 'selected', engineSessionId: 'saved-engine', cwd: h.storageDir })
  writeTranscript(h.storageDir, 'saved-engine')
  const selection = { anthropic: 'claude-a', openai: 'codex-b' }
  expect(await h.registry.setAccountSelection('selected', selection)).toBe(true)
  await h.registry.markClean('selected')
  // The installed cc5d0291 validator was observed rebuilding rows without this
  // field. Its rewrite must not erase the separately owned routing authority.
  const oldWriter = readDoc(h.registryPath)
  for (const row of oldWriter.sessions) delete row.accountSelection
  writeFileSync(h.registryPath, JSON.stringify(oldWriter))

  const restored = makeRegistry({ storageDir: h.storageDir }).registry
  await restored.launch()
  expect(restored.findSession('selected')?.accountSelection).toBeUndefined()
  expect(restored.getAccountSelection('selected')).toEqual(selection)
  await restored.upsertOnSpawn({
    appSessionId: 'reopened-history-row', engineSessionId: 'saved-engine', cwd: h.storageDir,
  })
  expect(restored.getAccountSelection('reopened-history-row')).toEqual(selection)
})

test('an identical authoritative pin retries failed persistence after the lock recovers', async () => {
  let fail = false
  const h = makeRegistry({
    acquireLock: async () => {
      if (fail) throw new Error('synthetic lock failure')
      return async () => {}
    },
  })
  await h.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: h.storageDir })
  expect(await h.registry.setAccountSelection('selected', { openai: 'codex-a' })).toBe(true)
  fail = true
  expect(await h.registry.setAccountSelection('selected', { openai: 'codex-b' })).toBe(false)
  expect(h.registry.hasUnsavedAccountSelection('selected')).toBe(true)
  expect(readDoc(h.registryPath).sessions[0]?.accountSelection?.openai).toBe('codex-a')
  fail = false
  expect(await h.registry.setAccountSelection('selected', { openai: 'codex-b' })).toBe(true)
  expect(h.registry.hasUnsavedAccountSelection('selected')).toBe(false)
  const restored = makeRegistry({ storageDir: h.storageDir }).registry
  await restored.launch()
  expect(restored.getAccountSelection('selected')?.openai).toBe('codex-b')
})

test('visible pin publication remains unsaved when directory durability fails', async () => {
  const h = makeRegistry()
  await h.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: h.storageDir })
  await h.registry.setAccountSelection('selected', { openai: 'codex-a' })
  const fs = await import('node:fs')
  const sync = fs.fsyncSync
  let fail = true
  const spy = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fail && fs.fstatSync(fd).isDirectory()) {
      throw Object.assign(new Error('synthetic directory durability failure'), { code: 'EIO' })
    }
    return sync(fd)
  })
  try {
    expect(await h.registry.setAccountSelection('selected', { openai: 'codex-b' })).toBe(false)
    expect(h.registry.hasUnsavedAccountSelection('selected')).toBe(true)
    fail = false
    expect(await h.registry.setAccountSelection('selected', { openai: 'codex-b' })).toBe(true)
    expect(h.registry.hasUnsavedAccountSelection('selected')).toBe(false)
  } finally {
    spy.mockRestore()
  }
})

test('corrupt account authority fails closed instead of falling back to cached defaults', async () => {
  const h = makeRegistry()
  await h.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: h.storageDir })
  await h.registry.setAccountSelection('selected', { openai: 'codex-a' })
  const folder = join(h.storageDir, 'account-selections')
  const file = join(folder, readdirSync(folder)[0]!)
  writeFileSync(file, '{broken')
  expect(() => h.registry.getAccountSelection('selected')).toThrow('could not be read')
  expect(await h.registry.setAccountSelection('selected', { openai: 'codex-b' })).toBe(false)
  expect(h.registry.hasUnsavedAccountSelection('selected')).toBe(true)
})

test('malformed saved Claude generation fails closed rather than dropping its fence', async () => {
  const h = makeRegistry()
  await h.registry.upsertOnSpawn({ appSessionId: 'selected', cwd: h.storageDir })
  await h.registry.setAccountSelection('selected', { anthropic: 'claude-a', anthropicLoginGeneration: 1 })
  const folder = join(h.storageDir, 'account-selections')
  const file = join(folder, readdirSync(folder)[0]!)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.accountSelection.anthropicLoginGeneration = -1
  writeFileSync(file, JSON.stringify(saved))
  expect(() => h.registry.getAccountSelection('selected')).toThrow('could not be read')
})
