import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Host } from '../host/host.js'
import { SessionRegistry } from '../host/registry.js'
import { mintDeliveryTrace, replayDeliveryTrace } from '../shared/deliveryTrace.js'

import {
  MAX_FRAME_BYTES,
  MAX_QUESTION_REPLY_FRAME_BYTES,
  MAX_PENDING_HOST_INPUT_BYTES,
  MAX_PENDING_SESSION_INPUT_BYTES,
  MAX_PROMPT_BYTES,
  PARKED_EXIT_CODE,
} from '../shared/limits.js'
import { PROTOCOL_VERSION } from '../shared/protocol.js'
import type { OperationalFields, OperationalLogLevel } from '../shared/operationalLog.js'
import {
  createPrivateSocketDir,
  SidecarSendError,
  SidecarSupervisor,
  type SupervisorEvent,
  type SupervisorOptions,
} from './supervisor.js'

const supervisors: SidecarSupervisor[] = []
const tempDirs: string[] = []

function readyScript({
  sessionIdExpression = 'process.env.CATCODE_SIDECAR_SESSION_ID',
  engineSessionIdExpression = "'engine-test-session'",
  beforeReady = '',
  afterOpen = '',
  omitEngineSessionId = false,
}: {
  sessionIdExpression?: string
  engineSessionIdExpression?: string
  beforeReady?: string
  afterOpen?: string
  omitEngineSessionId?: boolean
} = {}): string {
  return `
    const socketPath = process.env.CATCODE_SIDECAR_SOCKET
    try { require('node:fs').unlinkSync(socketPath) } catch {}
    const outgoing = new WeakMap()
    function flushFrames(socket) {
      const state = outgoing.get(socket)
      if (!state) return
      while (state.frames.length) {
        const frame = state.frames[0]
        const written = socket.write(frame.subarray(state.offset))
        if (written <= 0) return
        state.offset += written
        if (state.offset < frame.length) return
        state.frames.shift()
        state.offset = 0
      }
    }
    function writeFrame(socket, payload) {
      const json = Buffer.from(JSON.stringify(payload), 'utf8')
      const prefix = Buffer.allocUnsafe(4)
      prefix.writeUInt32BE(json.byteLength, 0)
      let state = outgoing.get(socket)
      if (!state) { state = { frames: [], offset: 0 }; outgoing.set(socket, state) }
      state.frames.push(Buffer.concat([prefix, json]))
      flushFrames(socket)
    }
    Bun.listen({
      unix: socketPath,
      socket: {
        open(socket) {
          ${beforeReady}
          writeFrame(socket, {
            kind: 'ready',
            protocolVersion: ${PROTOCOL_VERSION},
            sessionId: ${sessionIdExpression},
            ${omitEngineSessionId ? '' : `engineSessionId: ${engineSessionIdExpression},`}
            payload: { type: 'app.ready', protocolVersion: 1, inputEnabled: true }
          })
          ${afterOpen}
        },
        drain(socket) { flushFrames(socket) },
        data() {}
      }
    })
    setInterval(() => {}, 1000)
  `
}

test('the socket boundary admits activity v1 and correlated queue snapshots and rejects invalid fields', async () => {
  const activity = { type: 'tool.activity', toolUseId: 'command', phase: 'executing', startedAt: 10000, output: 'raw tail', totalLines: 412000, timeoutMs: 120000 }
  const frames = [
    { kind: 'event', event: activity },
    { kind: 'event', event: { ...activity, phase: 'invented' } },
    { kind: 'event', event: { ...activity, output: 'x'.repeat(2049) } },
    { kind: 'event', event: { ...activity, injected: true } },
    { kind: 'queued-prompts.snapshot', prompts: [{ id: 'engine-id', submitId: 'submit-id', text: 'queued' }] },
    { kind: 'queued-prompts.snapshot', prompts: [{ id: 'active', text: 'queued' }],
      recoveredPrompts: [{ id: 'recovered', text: 'saved preview' }], recoveredPromptCount: 50 },
    { kind: 'queued-prompts.snapshot', prompts: [], recoveredPrompts: null },
    { kind: 'queued-prompts.snapshot', prompts: [], recoveredPrompts: [{ id: 'recovered', text: 'preview', prompt: 'hidden body' }] },
    { kind: 'queued-prompts.snapshot', prompts: [], recoveredPrompts: [{ id: 'recovered', text: 'x'.repeat(2049) }] },
    { kind: 'queued-prompts.snapshot', prompts: [{ id: 'active', text: 'queued' }],
      recoveredPrompts: Array.from({ length: 32 }, (_, index) => ({ id: `saved-${index}`, text: 'saved' })) },
    { kind: 'queued-prompts.snapshot', prompts: [], recoveredPrompts: [{ id: 'saved', text: 'saved' }], recoveredPromptCount: 0 },
    { kind: 'queued-prompts.snapshot', prompts: [], recoveredPrompts: [], recoveredPromptCount: Number.MAX_SAFE_INTEGER + 1 },
    { kind: 'queued-prompts.snapshot', prompts: [{ id: 'engine-id', submitId: 5, text: 'queued' }] },
    { kind: 'queued-prompts.snapshot', prompts: [{ id: 'engine-id', submitId: 'x'.repeat(4097), text: 'queued' }] },
    { kind: 'submit.result', submitId: 'direct', accepted: true, queued: false },
    { kind: 'submit.result', submitId: 'staged', accepted: true, queued: true },
    { kind: 'submit.result', submitId: 'invalid', accepted: true, queued: 'false' },
    { kind: 'submit.result', submitId: 'invalid', accepted: false, queued: true },
    { kind: 'tasks.snapshot', tasks: { items: [], focusedBashJobs: [{ id: 'job', toolUseId: 'command', label: 'Run the suite', status: 'completed', startTime: 10000, endTime: 12000 }] } },
    { kind: 'tasks.snapshot', tasks: { items: [], focusedBashJobs: [{ id: 'job', label: 'job', status: 'failed', startTime: 10000 }] } },
    { kind: 'tasks.snapshot', tasks: { items: [], focusedBashJobs: [{ id: 'job', label: 'x'.repeat(501), status: 'running', startTime: 10000 }] } },
    { kind: 'pong', nonce: 'end' },
  ]
  const events: SupervisorEvent[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', readyScript({ afterOpen: `for (const frame of ${JSON.stringify(frames)}) writeFrame(socket, { ...frame, protocolVersion: ${PROTOCOL_VERSION}, sessionId: process.env.CATCODE_SIDECAR_SESSION_ID })` })],
    socketDir: makeTempDir('catcode-activity-boundary-'), killGraceMs: 100,
  })
  supervisors.push(supervisor)
  supervisor.subscribe(event => events.push(event))
  supervisor.spawnSession('activity-boundary')
  await waitFor(() => events.some(event => event.type === 'frame' && event.frame.kind === 'pong'), 'socket did not finish delivery')
  const delivered = events.flatMap(event => event.type === 'frame' ? [event.frame] : [])
  expect(delivered.filter(frame => frame.kind === 'event')).toEqual([expect.objectContaining({ event: activity })])
  expect(delivered.filter(frame => frame.kind === 'queued-prompts.snapshot')).toHaveLength(2)
  expect(delivered.find(frame => frame.kind === 'queued-prompts.snapshot' && frame.recoveredPrompts?.length)).toMatchObject({
    recoveredPrompts: [{ id: 'recovered', text: 'saved preview' }], recoveredPromptCount: 50,
  })
  expect(delivered.filter(frame => frame.kind === 'submit.result')).toHaveLength(2)
  expect(delivered.filter(frame => frame.kind === 'tasks.snapshot')).toHaveLength(1)
})

test('the socket boundary preserves delivery identities across replay and stream changes', async () => {
  const first = mintDeliveryTrace(1)
  const second = mintDeliveryTrace(2, first.streamEpoch, first.sourceProcessInstanceId)
  const replay = replayDeliveryTrace(second)
  const invalid = { ...second, sourceProcessInstanceId: 'invalid-source' }
  const next = mintDeliveryTrace(1, undefined, first.sourceProcessInstanceId)
  const other = mintDeliveryTrace(2, next.streamEpoch)
  const traces = [first, second, replay, invalid, next, other, first]
  const events: SupervisorEvent[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', readyScript({ afterOpen: `
      const traces = ${JSON.stringify(traces)}
      for (let index = 0; index < traces.length; index++) {
        writeFrame(socket, {
          kind: 'sidecar.delivery-envelope', deliveryTrace: traces[index],
          frame: { kind: 'pong', nonce: String(index), protocolVersion: ${PROTOCOL_VERSION}, sessionId: process.env.CATCODE_SIDECAR_SESSION_ID }
        })
      }
      writeFrame(socket, { kind: 'pong', nonce: 'end', protocolVersion: ${PROTOCOL_VERSION}, sessionId: process.env.CATCODE_SIDECAR_SESSION_ID })
    ` })],
    socketDir: makeTempDir('catcode-envelope-'), killGraceMs: 100,
  })
  supervisors.push(supervisor)
  supervisor.subscribe(event => events.push(event))
  supervisor.spawnSession('envelope')
  await waitFor(() => events.some(event => event.type === 'frame' && event.frame.kind === 'pong' && event.frame.nonce === 'end'), 'socket did not finish delivery')
  const delivered = events.flatMap(event => event.type === 'frame' && event.frame.kind === 'pong' ? [event.frame.deliveryTrace] : [])
  expect(delivered).toEqual([first, second, replay, next, other, first, undefined])
})

afterEach(async () => {
  for (const supervisor of supervisors.splice(0)) expect((await supervisor.shutdown()).confirmed).toBe(true)
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message)
    await Bun.sleep(10)
  }
}

test('starts the sidecar process in the configured session cwd', async () => {
  const socketDir = makeTempDir('catcode-supervisor-socket-')
  const sessionCwd = makeTempDir('catcode-supervisor-cwd-')
  const observedCwdPath = join(socketDir, 'observed-cwd.txt')
  const script = [
    "const { writeFileSync } = require('node:fs')",
    'writeFileSync(process.argv[1], process.cwd())',
  ].join(';')

  const options = {
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script, observedCwdPath],
    sidecarCwd: sessionCwd,
    socketDir,
  } as SupervisorOptions & { sidecarCwd: string }
  const supervisor = new SidecarSupervisor(options)
  supervisors.push(supervisor)
  supervisor.spawnSession('cwd-session')

  // Wait for CONTENT, not mere existence: `writeFileSync` creates the file
  // before it finishes writing, so under full-suite load `existsSync` went true
  // while the read still returned '' — and `realpathSync('')` resolves to the
  // test process's own cwd, failing the assertion about once in six runs.
  await waitFor(
    () =>
      existsSync(observedCwdPath) &&
      readFileSync(observedCwdPath, 'utf8').length > 0,
    'sidecar did not report its cwd',
  )
  expect(realpathSync(readFileSync(observedCwdPath, 'utf8'))).toBe(
    realpathSync(sessionCwd),
  )
})

test('the macOS session allocator default stays out of tool environments', async () => {
  for (const override of [undefined, '0', '37']) {
    const socketDir = makeTempDir('catcode-allocator-')
    const path = join(socketDir, 'observed.json')
    const entry = join(import.meta.dir, '../sidecar/restoreAllocatorEnv.ts')
    const toolEnv = join(import.meta.dir, '../../src/utils/subprocessEnv.ts')
    const script = `
      import { writeFileSync } from 'node:fs'
      const before = process.env.MIMALLOC_PURGE_DELAY
      await import(${JSON.stringify(entry)})
      const { subprocessEnv } = await import(${JSON.stringify(toolEnv)})
      const env = subprocessEnv()
      writeFileSync(process.argv[1], JSON.stringify([
        before, process.env.MIMALLOC_PURGE_DELAY, process.env.CATCODE_SIDECAR_PURGE_DEFAULT,
        env.MIMALLOC_PURGE_DELAY, env.CATCODE_SIDECAR_PURGE_DEFAULT,
      ]))
    `
    const supervisor = new SidecarSupervisor({
      sidecarCommand: process.execPath,
      sidecarArgs: ['-e', script, path],
      sidecarEnv: {
        CATCODE_SIDECAR_PURGE_DEFAULT: '1',
        ...(override !== undefined ? { MIMALLOC_PURGE_DELAY: override } : {}),
      },
      socketDir,
    })
    supervisors.push(supervisor)
    supervisor.spawnSession('allocator')
    await waitFor(() => existsSync(path) && readFileSync(path, 'utf8').endsWith(']'), 'missing allocator report')
    const userValue = override ?? process.env.MIMALLOC_PURGE_DELAY ?? null
    const initial = userValue ?? (process.platform === 'darwin' ? '0' : null)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([initial, userValue, null, userValue, null])
  }
})

test('clears an inherited resume id when the session does not request a resume', async () => {
  const socketDir = makeTempDir('catcode-supervisor-resume-')
  const sessionCwd = makeTempDir('catcode-supervisor-cwd-')
  const observedResumePath = join(socketDir, 'observed-resume.txt')
  const script = [
    "const { writeFileSync } = require('node:fs')",
    "writeFileSync(process.argv[1], process.env.CATCODE_SIDECAR_RESUME_SESSION_ID ?? 'missing')",
  ].join(';')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script, observedResumePath],
    sidecarCwd: sessionCwd,
    sidecarEnv: { CATCODE_SIDECAR_RESUME_SESSION_ID: 'inherited-resume-id' },
    socketDir,
  })
  supervisors.push(supervisor)
  supervisor.spawnSession('fresh-session')

  await waitFor(
    () => existsSync(observedResumePath),
    'sidecar did not report its resume environment',
  )
  expect(readFileSync(observedResumePath, 'utf8')).toBe('')
})

test('the child receives the supervisor generation and replacement cannot inherit it', async () => {
  const socketDir = makeTempDir('catcode-supervisor-generation-')
  const observed = join(socketDir, 'generation.txt')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', `require('node:fs').writeFileSync(process.argv[1], process.env.CATCODE_SIDECAR_GENERATION ?? 'missing'); setInterval(() => {}, 1000)`, observed],
    sidecarEnv: { CATCODE_SIDECAR_GENERATION: 'forged-generation' },
    socketDir,
  })
  supervisors.push(supervisor)
  supervisor.spawnSession('generation-session')
  const first = supervisor.getSessionGeneration('generation-session')!
  await waitFor(() => existsSync(observed) && readFileSync(observed, 'utf8').length > 0, 'child did not report generation')
  expect(readFileSync(observed, 'utf8')).toBe(first)
  expect(first).toMatch(/^[0-9a-f-]{36}$/)
  await supervisor.restartSession('generation-session')
  const second = supervisor.getSessionGeneration('generation-session')!
  await waitFor(() => readFileSync(observed, 'utf8') === second, 'replacement did not report generation')
  expect(second).not.toBe(first)
})

test('only a host-marked managed recreation reaches the sidecar spawn environment', async () => {
  const socketDir = makeTempDir('catcode-supervisor-recreated-')
  const sessionCwd = makeTempDir('catcode-supervisor-cwd-')
  const script = [
    "const { writeFileSync } = require('node:fs')",
    "writeFileSync(process.argv[1] + process.env.CATCODE_SIDECAR_SESSION_ID, process.env.CATCODE_SESSION_RECREATED_FOLDER ?? 'missing')",
  ].join(';')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script, join(socketDir, 'observed-')],
    sidecarCwd: sessionCwd,
    sidecarEnv: { CATCODE_SESSION_RECREATED_FOLDER: 'true' },
    socketDir,
  })
  supervisors.push(supervisor)
  supervisor.spawnSession('fresh', { cwd: sessionCwd })
  supervisor.spawnSession('recreated', { cwd: sessionCwd, recreatedFolderNotice: true })
  const freshPath = join(socketDir, 'observed-fresh')
  const recreatedPath = join(socketDir, 'observed-recreated')
  await waitFor(
    () => existsSync(freshPath) && existsSync(recreatedPath),
    'sidecars did not report their recreation notice environment',
  )
  expect(readFileSync(freshPath, 'utf8')).toBe('false')
  expect(readFileSync(recreatedPath, 'utf8')).toBe('true')
})

test('rejects an oversized prompt before writing it and keeps the session usable', async () => {
  const socketDir = makeTempDir('catcode-supervisor-live-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['run', join(import.meta.dir, '..', 'sidecar', 'index.ts')],
    sidecarEnv: { CATCODE_SIDECAR_PROBE: '1' },
    socketDir,
  })
  supervisors.push(supervisor)

  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('oversized-prompt-session')
  await waitFor(
    () =>
      events.some(
        event =>
          event.type === 'status' &&
          event.sessionId === sessionId &&
          event.status === 'ready',
      ),
    'sidecar did not become ready',
  )

  expect(() =>
    supervisor.send(sessionId, {
      type: 'app.submit',
      requestId: 'oversized-request',
      prompt: 'x'.repeat(MAX_PROMPT_BYTES + 1),
    }),
    // The copy is user-visible (main forwards it into an error frame the
    // composer renders), so it names no byte count. The cap itself is asserted
    // by the prompt being MAX_PROMPT_BYTES + 1.
  ).toThrow('That message is too long to send. Shorten it and try again.')

  supervisor.send(sessionId, { type: 'app.ping', nonce: 'still-alive' })
  await waitFor(
    () =>
      events.some(
        event =>
          event.type === 'frame' &&
          event.frame.kind === 'pong' &&
          event.frame.nonce === 'still-alive',
      ),
    'session did not answer after the rejected prompt',
  )
  expect(supervisor.listSessions()).toContainEqual({
    sessionId,
    status: 'ready',
  })
})

// A valid ancillary private PNG chunk adds realistic transport volume without
// changing the tiny image's pixels or asking the probe to decode image data.
function paddedPng(fill: number): string {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')
  const body = Buffer.concat([Buffer.from('raNd'), Buffer.alloc(1024 * 1024, fill)])
  let crc = 0xffffffff
  for (const byte of body) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  }
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length - 4)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([png.subarray(0, -12), length, body, checksum, png.subarray(-12)]).toString('base64')
}

test('real sidecar accepts two MiB-scale PNGs and remains usable', async () => {
  const socketDir = makeTempDir('catcode-supervisor-images-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['run', join(import.meta.dir, '..', 'sidecar', 'index.ts')],
    sidecarEnv: {
      CATCODE_SIDECAR_PROBE: '1',
      CLAUDE_CONFIG_DIR: makeTempDir('catcode-supervisor-image-config-'),
    },
    sidecarCwd: makeTempDir('catcode-supervisor-image-cwd-'),
    socketDir,
  })
  supervisors.push(supervisor)
  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('image-submit-session')
  await waitFor(() => events.some(e => e.type === 'status' && e.status === 'ready'), 'image sidecar did not become ready')
  const prompt = [1, 2].map(fill => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: 'image/png' as const, data: paddedPng(fill) },
  }))
  expect(prompt.every(image => image.source.data.length > 1024 * 1024)).toBe(true)
  // The transport correlation field is consumed before engine options parsing.
  const options = { submitId: 'two-pngs', isMeta: false }
  supervisor.send(sessionId, { type: 'app.submit', requestId: 'two-pngs', options, prompt })
  await waitFor(() => events.some(e => e.type === 'frame'
    && (e.frame.kind === 'submit.result' || e.frame.kind === 'error')), 'sidecar did not answer image submit')
  expect(events.filter(e => e.type === 'frame'
    && (e.frame.kind === 'submit.result' || e.frame.kind === 'error'))).toEqual(
    expect.arrayContaining([expect.objectContaining({
      type: 'frame', frame: expect.objectContaining({ kind: 'submit.result', submitId: 'two-pngs', accepted: true }),
    })]),
  )
  await waitFor(() => events.some(e => e.type === 'frame' && e.frame.kind === 'submit.result'
    && e.frame.submitId === 'two-pngs' && e.frame.accepted), 'two-image submit was not accepted')
  await waitFor(() => events.some(e => e.type === 'frame' && e.frame.kind === 'event'
    && JSON.stringify(e.frame).includes('probe-uuid-1')), 'probe did not produce its assistant output')
  expect(events).toEqual(expect.arrayContaining([expect.objectContaining({
    type: 'frame',
    frame: expect.objectContaining({
      kind: 'event',
      event: expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({
          type: 'user',
          message: expect.objectContaining({ content: prompt }),
        }),
      }),
    }),
  })]))
  const output = events.find(e => e.type === 'frame' && e.frame.kind === 'event'
    && JSON.stringify(e.frame).includes('probe-uuid-1'))
  expect(JSON.stringify(output)).toContain('"name":"Read"')
  expect(JSON.stringify(output)).toContain('"file_path":"/etc/hosts"')
  supervisor.send(sessionId, { type: 'app.ping', nonce: 'after-images' })
  await waitFor(() => events.some(e => e.type === 'frame' && e.frame.kind === 'pong'
    && e.frame.nonce === 'after-images'), 'session stopped answering after images')
  expect(events.some(e => e.type === 'frame' && e.frame.kind === 'error')).toBe(false)
}, 30_000)

function sendTestHarness() {
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    socketDir: makeTempDir('catcode-supervisor-admission-'),
  })
  // No processes or sockets are started: expose only the registry fields send
  // reads, so buffer admission can be tested deterministically before write.
  const registry = (supervisor as unknown as {
    registry: Map<string, { status: string; socket: { writableLength: number; write: (data: Uint8Array) => boolean } }>
  }).registry
  let writes = 0
  const socket = { writableLength: 0, write: () => { writes++; return false } }
  registry.set('target', { status: 'ready', socket })
  return { supervisor, registry, socket, writes: () => writes }
}

test('socket backpressure refuses before write and allows sends after draining', () => {
  const h = sendTestHarness()
  h.socket.writableLength = MAX_PENDING_SESSION_INPUT_BYTES
  expect(() => h.supervisor.send('target', { type: 'app.ping', nonce: 'blocked' })).toThrow('Messages are still being sent.')
  expect(h.writes()).toBe(0)
  h.socket.writableLength = 0
  h.supervisor.send('target', { type: 'app.ping', nonce: 'drained' })
  expect(h.writes()).toBe(1)
})

test('pending bytes across other sessions count toward host admission', () => {
  const h = sendTestHarness()
  for (const id of ['other-a', 'other-b']) {
    h.registry.set(id, {
      status: 'ready',
      socket: { writableLength: MAX_PENDING_HOST_INPUT_BYTES / 2, write: () => { throw new Error('unexpected write') } },
    })
  }
  expect(() => h.supervisor.send('target', { type: 'app.ping', nonce: 'blocked' })).toThrow('Messages are still being sent.')
  expect(h.writes()).toBe(0)
  h.registry.delete('other-a')
  h.supervisor.send('target', { type: 'app.ping', nonce: 'room' })
  expect(h.writes()).toBe(1)
})

test('ordinary oversized controls and image submit metadata are refused before write', () => {
  const h = sendTestHarness()
  expect(() => h.supervisor.send('target', {
    type: 'app.ping', nonce: 'x'.repeat(MAX_FRAME_BYTES),
  })).toThrow('That message is too large to send.')
  expect(() => h.supervisor.send('target', {
    type: 'app.submit',
    requestId: 'x'.repeat(MAX_FRAME_BYTES),
    prompt: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: paddedPng(1) } }],
  })).toThrow('This request is too large to send.')
  expect(h.writes()).toBe(0)
})

test('large browser results require a pending browser request on the same session', () => {
  const h = sendTestHarness()
  const result = { type: 'host.result' as const, requestId: 'capture', ok: true,
    value: { data: 'a'.repeat(200_000), mimeType: 'image/png', width: 800, height: 600 } }
  expect(() => h.supervisor.send('target', result as never)).toThrow('too large')
  const emit = (h.supervisor as unknown as { emit: (event: SupervisorEvent) => void }).emit.bind(h.supervisor)
  emit({ type: 'frame', sessionId: 'target', frame: {
    kind: 'host.request', protocolVersion: PROTOCOL_VERSION, sessionId: 'target',
    requestId: 'capture', verb: 'browser.screenshot', args: {},
  } as never })
  expect(() => h.supervisor.send('target', result as never)).not.toThrow()
  expect(h.writes()).toBe(1)
  expect(() => h.supervisor.send('target', result as never)).toThrow('too large')
})

test('question reply admission retains frame, byte-rate and socket backpressure bounds', () => {
  const h = sendTestHarness()
  const message = {
    type: 'askUserQuestion.reply' as const, requestId: 'close',
    replies: Array.from({ length: 128 }, (_, i) => ({ toolUseId: `call-${i}`, questionIndex: 0,
      answer: { optionIndices: [0], other: 'x'.repeat(20000), notes: [{ optionIndex: 0, text: 'x'.repeat(20000) }] } })),
  }
  h.socket.writableLength = MAX_PENDING_SESSION_INPUT_BYTES
  expect(() => h.supervisor.send('target', message)).toThrow('Messages are still being sent.')
  expect(h.writes()).toBe(0)
  h.socket.writableLength = 0
  for (let i = 0; i < 3; i++) h.supervisor.send('target', message)
  expect(() => h.supervisor.send('target', message)).toThrow('Too many requests')
  h.supervisor.send('target', { type: 'app.ping', nonce: 'still-usable' })
  expect(h.writes()).toBe(4)
  expect(() => h.supervisor.send('target', { ...message, requestId: 'x'.repeat(MAX_QUESTION_REPLY_FRAME_BYTES) })).toThrow('too large')
})

test('default socket allocation uses a private random directory', () => {
  const socketDir = createPrivateSocketDir()
  tempDirs.push(socketDir)
  expect(socketDir).toMatch(/^\/tmp\/cc-[^/]+$/)
  expect(statSync(socketDir).mode & 0o777).toBe(0o700)

  // The sandbox running this suite forbids Unix-domain socket binds, so the
  // filesystem mode on the real listener is verified by the dedicated desktop
  // hardening probe. Pin the sidecar wiring here to keep this essential chmod
  // from being removed without a deliberate test update.
  const sidecarSource = readFileSync(
    new URL('../sidecar/index.ts', import.meta.url),
    'utf8',
  )
  expect(sidecarSource).toContain('chmodSync(args.socketPath, 0o600)')
})

test('remote FIN transitions ready to disconnected and the session can restart', async () => {
  const socketDir = makeTempDir('catcode-supervisor-fin-')
  const script = readyScript({ afterOpen: 'setTimeout(() => socket.end(), 50)' })
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script],
    socketDir,
  })
  supervisors.push(supervisor)

  const statuses: string[] = []
  supervisor.subscribe(event => {
    if (event.type === 'status') statuses.push(event.status)
  })
  const sessionId = supervisor.spawnSession('remote-fin-session')
  const firstGeneration = supervisor.getSessionGeneration(sessionId)
  expect(firstGeneration).toBeDefined()
  await waitFor(() => statuses.includes('disconnected'), 'remote FIN stayed ready')
  expect(statuses).toContain('ready')
  expect(supervisor.listSessions()).toContainEqual({
    sessionId,
    status: 'disconnected',
  })

  const readyCount = statuses.filter(status => status === 'ready').length
  await supervisor.restartSession(sessionId)
  expect(supervisor.getSessionGeneration(sessionId)).not.toBe(firstGeneration)
  await waitFor(
    () => statuses.filter(status => status === 'ready').length > readyCount,
    'restarted session did not reconnect',
  )
})

test('a self-exiting sidecar reports its exit, never a transport failure first', async () => {
  // A socket close and a process death are the SAME event seen twice: a dying
  // child FINs and is reaped a few milliseconds later. Reporting `disconnected`
  // synchronously announced a transport FAILURE for every ordinary exit, and any
  // consumer that classifies on the exit CODE then had to overwrite it. That is
  // what made an intentional idle-park (a gated `process.exit(PARKED_EXIT_CODE)`)
  // flash "This session lost its connection" and a Restart button before settling
  // (IDLE-PARK.md §1a). The ordering is the same mechanism for any self-exit, so
  // this drives it with a genuine crash code: that keeps the coverage assertion
  // below meaningful, since a park deliberately reports no lost coverage. The
  // park half of both properties is pinned in the exit-code test that follows.
  const socketDir = makeTempDir('catcode-supervisor-selfexit-')
  const script = readyScript({
    afterOpen: 'setTimeout(() => { socket.end(); process.exit(139) }, 50)',
  })
  const operationalEvents: string[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script],
    socketDir,
    disconnectSettleMs: 250,
    onOperationalEvent: event => operationalEvents.push(event.event),
  })
  supervisors.push(supervisor)

  const statuses: string[] = []
  let exitCode: number | null | undefined
  supervisor.subscribe(event => {
    if (event.type === 'status') statuses.push(event.status)
    if (event.type === 'exit') exitCode = event.code
  })
  supervisor.spawnSession('self-exit-session')

  await waitFor(() => statuses.includes('exited'), 'self-exit was never reported')
  expect(exitCode).toBe(139)
  // Wait out the settle window: a dropped report must stay dropped.
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(statuses).not.toContain('disconnected')
  expect(operationalEvents).toContain('log.coverage.incomplete')
})

test('a park and a crash are told apart in the record, by code, level, and coverage claim', async () => {
  // The record is the ONLY account of why an engine process died: the child is
  // gone and its stderr dies with the dev terminal. A park is a DESIGNED
  // non-zero exit (`PARKED_EXIT_CODE`, the code `app/host/host.ts` classifies
  // on), so judging it by non-zero-ness alone filed all eleven parks in one real
  // log window as `level: error, expected: false` and minted one false
  // `log.coverage.incomplete` apiece, which is what pinned the diagnostics
  // export's coverage verdict to "incomplete". Both directions are pinned here.
  async function exitReportFor(code: number): Promise<{
    fields: OperationalFields
    level: OperationalLogLevel
    events: string[]
  }> {
    const socketDir = makeTempDir(`catcode-supervisor-exit-${code}-`)
    const script = readyScript({
      afterOpen: `setTimeout(() => { socket.end(); process.exit(${code}) }, 50)`,
    })
    const events: string[] = []
    let fields: OperationalFields | undefined
    let level: OperationalLogLevel | undefined
    const supervisor = new SidecarSupervisor({
      sidecarCommand: process.execPath,
      sidecarArgs: ['-e', script],
      socketDir,
      disconnectSettleMs: 250,
      onOperationalEvent: event => {
        events.push(event.event)
        if (event.event === 'sidecar.exit') {
          fields = event.fields
          level = event.level
        }
      },
    })
    supervisors.push(supervisor)
    supervisor.spawnSession(`exit-code-${code}-session`)
    await waitFor(() => fields !== undefined, `no sidecar.exit record for code ${code}`)
    // The coverage record is emitted synchronously after the exit record, so it
    // is already present or already declined by the time the wait resolves.
    return { fields: fields!, level: level!, events }
  }

  const parked = await exitReportFor(PARKED_EXIT_CODE)
  const crashed = await exitReportFor(139)

  // 1. The code itself, which is the field that survives into the export.
  expect(parked.fields.exitCode).toBe(PARKED_EXIT_CODE)
  expect(crashed.fields.exitCode).toBe(139)
  // A code-carrying exit reports no signal; the signal branch is the other half
  // (`app/main/diagnosticsBundle.test.ts` exports a SIGKILL record).
  expect(parked.fields.signal).toBeUndefined()

  // 2. The park is a designed exit, so it is neither an error nor unexpected.
  expect(parked.fields.expected).toBe(true)
  expect(parked.level).toBe('info')
  expect(crashed.fields.expected).toBe(false)
  expect(crashed.level).toBe('error')

  // 3. A park closes its log stream as deliberately as a zero exit does, so it
  // claims no lost coverage. A real abnormal exit still must.
  expect(parked.events).not.toContain('log.coverage.incomplete')
  expect(crashed.events).toContain('log.coverage.incomplete')
})

test('a socket that drops under a LIVING child still reports disconnected', async () => {
  // The other half of the settle: the grace period must not silence a genuine
  // transport loss. Here the child ends the socket and stays alive, so nothing
  // moves the record to a terminal state and the report survives the re-check.
  const socketDir = makeTempDir('catcode-supervisor-livedrop-')
  const script = readyScript({
    afterOpen: 'setTimeout(() => socket.end(), 50); setInterval(() => {}, 1000)',
  })
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script],
    socketDir,
    disconnectSettleMs: 20,
  })
  supervisors.push(supervisor)

  const statuses: string[] = []
  supervisor.subscribe(event => {
    if (event.type === 'status') statuses.push(event.status)
  })
  supervisor.spawnSession('live-drop-session')

  await waitFor(
    () => statuses.includes('disconnected'),
    'a live child’s socket drop was swallowed by the settle window',
  )
})

test('F7 — spawn error transitions session status to failed without throwing', async () => {
  const socketDir = makeTempDir('catcode-supervisor-err-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: '/no/such/binary/that/exists',
    socketDir,
  })
  supervisors.push(supervisor)

  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('spawn-error-session')

  await waitFor(
    () => events.some(e => e.type === 'status' && e.sessionId === sessionId && e.status === 'failed'),
    'session did not transition to failed on spawn error',
  )

  expect(supervisor.listSessions()).toContainEqual({
    sessionId,
    status: 'failed',
  })
})

test('send to an unknown session throws terminal session_not_found', () => {
  const socketDir = makeTempDir('catcode-supervisor-unknown-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    socketDir,
  })
  supervisors.push(supervisor)

  try {
    supervisor.send('missing-session', { type: 'app.ping', nonce: 'n' })
    throw new Error('send unexpectedly succeeded')
  } catch (error) {
    expect(error).toBeInstanceOf(SidecarSendError)
    expect((error as SidecarSendError).code).toBe('session_not_found')
    expect((error as SidecarSendError).retryable).toBe(false)
  }
})

// Main forwards SidecarSendError.message verbatim into an ErrorFrame, and the
// renderer toasts that text, so §7 applies to it: no session ids on screen.
test('send failure messages carry no session id', async () => {
  const socketDir = makeTempDir('catcode-supervisor-no-id-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    socketDir,
  })
  supervisors.push(supervisor)

  const sessionId = '11111111-2222-3333-4444-555555555555'
  const messages: string[] = []

  try {
    supervisor.send(sessionId, { type: 'app.ping', nonce: 'n' })
  } catch (error) {
    messages.push((error as SidecarSendError).message)
  }

  await supervisor.spawnSession(sessionId, { cwd: socketDir })
  try {
    supervisor.send(sessionId, { type: 'app.ping', nonce: 'n' })
  } catch (error) {
    messages.push((error as SidecarSendError).message)
  }

  expect(messages).toHaveLength(2)
  for (const message of messages) {
    expect(message).not.toContain(sessionId)
    expect(message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i)
  }
})

test('send to a spawning session throws retryable session_not_ready', () => {
  const socketDir = makeTempDir('catcode-supervisor-spawning-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', 'setInterval(() => {}, 1000)'],
    socketDir,
  })
  supervisors.push(supervisor)
  const sessionId = supervisor.spawnSession('spawning-session')

  try {
    supervisor.send(sessionId, { type: 'app.ping', nonce: 'n' })
    throw new Error('send unexpectedly succeeded')
  } catch (error) {
    expect(error).toBeInstanceOf(SidecarSendError)
    expect((error as SidecarSendError).code).toBe('session_not_ready')
    expect((error as SidecarSendError).retryable).toBe(true)
  }
})

test('send to an exited session throws terminal session_disconnected', async () => {
  const socketDir = makeTempDir('catcode-supervisor-exited-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: [
      '-e',
      readyScript({ afterOpen: 'setTimeout(() => process.exit(0), 50)' }),
    ],
    socketDir,
  })
  supervisors.push(supervisor)
  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('exited-session')

  await waitFor(
    () =>
      events.some(
        event =>
          event.type === 'status' &&
          event.sessionId === sessionId &&
          event.status === 'exited',
      ),
    'session did not exit',
  )

  try {
    supervisor.send(sessionId, { type: 'app.ping', nonce: 'n' })
    throw new Error('send unexpectedly succeeded')
  } catch (error) {
    expect(error).toBeInstanceOf(SidecarSendError)
    expect((error as SidecarSendError).code).toBe('session_disconnected')
    expect((error as SidecarSendError).retryable).toBe(false)
  }
})

for (const handshake of [
  { name: 'missing engineSessionId', script: readyScript({ omitEngineSessionId: true }), reason: 'missing engineSessionId' },
  {
    name: 'frame before ready',
    script: readyScript({ beforeReady: "writeFrame(socket, { kind: 'pong', sessionId: process.env.CATCODE_SIDECAR_SESSION_ID, nonce: 'early' })" }),
    reason: 'before a valid ready frame',
  },
]) {
  test(`a ${handshake.name} handshake fails without retaining a live engine`, async () => {
    const socketDir = makeTempDir('catcode-supervisor-ready-schema-')
    const events: SupervisorEvent[] = []
    const logs: string[] = []
    const loggedSupervisor = new SidecarSupervisor({
      sidecarCommand: process.execPath,
      sidecarArgs: ['-e', `process.on('SIGTERM', () => {})\n${handshake.script}`],
      socketDir,
      killGraceMs: 100,
      log: line => logs.push(line),
    })
    supervisors.push(loggedSupervisor)
    loggedSupervisor.subscribe(event => events.push(event))
    const sessionId = loggedSupervisor.spawnSession('bad-ready-session')
    const pid = loggedSupervisor.getSessionProcessId(sessionId)!

    try {
      await waitFor(
        () => events.some(event => event.type === 'status' && event.status === 'failed'),
        'session did not fail on malformed handshake',
      )
      expect(events.some(event => event.type === 'frame')).toBe(false)
      expect(logs.some(line => line.includes(handshake.reason))).toBe(true)
      await waitFor(
        () => !isProcessAlive(pid),
        'failed handshake left an unreachable engine alive',
        1_000,
      )
    } finally {
      if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
    }
  })
}

test('outbound frame sessionId tripwire drops and logs a mis-stamped frame', async () => {
  const socketDir = makeTempDir('catcode-supervisor-tripwire-')
  const logs: string[] = []
  const script = readyScript({
    afterOpen:
      `writeFrame(socket, { kind: 'pong', protocolVersion: ${PROTOCOL_VERSION}, sessionId: 'wrong-session', nonce: 'bad' })`,
  })
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script],
    socketDir,
    log: line => logs.push(line),
  })
  supervisors.push(supervisor)
  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('tripwire-session')

  await waitFor(
    () =>
      events.some(
        event =>
          event.type === 'frame' &&
          event.sessionId === sessionId &&
          event.frame.kind === 'ready',
      ),
    'valid ready frame was not emitted',
  )
  await waitFor(
    () => logs.some(line => line.includes('did not match connection')),
    'mis-stamped frame was not logged',
  )

  expect(
    events.some(
      event =>
        event.type === 'frame' &&
        event.frame.kind === 'pong' &&
        event.frame.nonce === 'bad',
    ),
  ).toBe(false)
})

test('a decoded null frame is dropped without disrupting the ready session', async () => {
  const socketDir = makeTempDir('catcode-supervisor-null-frame-')
  const logs: string[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', readyScript({ afterOpen: 'writeFrame(socket, null)' })],
    socketDir,
    log: line => logs.push(line),
  })
  supervisors.push(supervisor)
  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('null-frame-session')

  await waitFor(
    () =>
      events.some(
        event =>
          event.type === 'frame' &&
          event.sessionId === sessionId &&
          event.frame.kind === 'ready',
      ),
    'valid ready frame was not emitted',
  )
  await waitFor(
    () => logs.some(line => line.includes('frame was not an object')),
    'decoded null frame was not dropped',
  )

  expect(supervisor.listSessions()).toContainEqual({
    sessionId,
    status: 'ready',
  })
})

test('F11 — a stale old-child exit after restart does not mark the new session dead', async () => {
  const socketDir = makeTempDir('catcode-supervisor-stale-')
  const script = readyScript()

  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script],
    socketDir,
  })
  supervisors.push(supervisor)

  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('stale-exit-session')

  await waitFor(
    () => events.some(e => e.type === 'status' && e.sessionId === sessionId && e.status === 'ready'),
    'initial session did not become ready',
  )

  // Clear events to start fresh tracking for restart
  events.length = 0

  // Restart the session
  await supervisor.restartSession(sessionId)

  // Wait for the restarted session to become ready
  await waitFor(
    () => events.some(e => e.type === 'status' && e.sessionId === sessionId && e.status === 'ready'),
    'restarted session did not become ready',
  )

  // Wait for old child to exit after SIGTERM
  await Bun.sleep(200)

  // The new session must still be ready
  expect(supervisor.listSessions()).toContainEqual({
    sessionId,
    status: 'ready',
  })

  // No exit events should mark this session status as exited post-restart
  const hasUnexpectedExit = events.some(
    e => e.type === 'status' && e.sessionId === sessionId && e.status === 'exited',
  )
  expect(hasUnexpectedExit).toBe(false)
})


/**
 * Terminal state after shutdown. Main tears the supervisor down on
 * window-all-closed/before-quit/signal, but an explicit renderer
 * `createSession` can still be waiting on the registry launch gate at that
 * moment. A spawn accepted after shutdown produces a sidecar with no supervisor
 * to reach it, breaking die-with-window (D6).
 */
test('spawnSession after shutdown throws instead of starting an unowned sidecar', async () => {
  const socketDir = makeTempDir('catcode-supervisor-closed-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', 'process.exit(0)'],
    socketDir,
  })
  supervisors.push(supervisor)

  const shutdown = supervisor.shutdown()

  expect(() => supervisor.spawnSession('after-shutdown-session')).toThrow(
    /shut down/,
  )
  expect(supervisor.listSessions()).toHaveLength(0)
  expect((await shutdown).confirmed).toBe(true)
})

function isProcessAlive(pid: number): boolean {
  try {
    // Signal 0 probes for existence; it delivers nothing.
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * D6's die-with-window guarantee is that the child IS dead, not that a polite
 * signal was sent. The real sidecar routes SIGTERM to an async `exitCleanly`
 * (`app/sidecar/index.ts`), so a stalled lease release leaves a child that never
 * exits — and `killSession` deregisters it in the same tick, so nothing owns its
 * pid afterwards. Escalation is what closes that.
 */
test('a sidecar that ignores SIGTERM is force-killed after the grace period', async () => {
  const socketDir = makeTempDir('catcode-supervisor-force-kill-')
  const lines: string[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    // The trap is installed before the socket is listened on, so waiting for
    // 'ready' proves the child is already ignoring SIGTERM.
    sidecarArgs: ['-e', `process.on('SIGTERM', () => {})\n${readyScript()}`],
    socketDir,
    killGraceMs: 100,
    log: line => lines.push(line),
  })
  supervisors.push(supervisor)

  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('sigterm-ignoring-session')
  await waitFor(
    () => events.some(e => e.type === 'status' && e.sessionId === sessionId && e.status === 'ready'),
    'sigterm-ignoring session did not become ready',
  )

  const pid = supervisor.getSessionProcessId(sessionId)
  expect(typeof pid).toBe('number')

  try {
    supervisor.killSession(sessionId)
    await waitFor(
      () => !isProcessAlive(pid as number),
      'a sidecar that ignored SIGTERM was never force-killed',
      3_000,
    )
    expect(lines.some(line => line.includes('SIGKILL'))).toBe(true)
  } finally {
    if (isProcessAlive(pid as number)) process.kill(pid as number, 'SIGKILL')
  }
})

test.each([
  { replace: false, rawKill: false },
  { replace: true, rawKill: false },
  { replace: false, rawKill: true },
  { replace: true, rawKill: true },
])('stop confirms exact child exit and protects replacement: %j', async ({ replace, rawKill }) => {
  const lines: string[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', `process.on('SIGTERM', () => {})\n${readyScript()}`],
    socketDir: makeTempDir('catcode-stop-confirm-'),
    killGraceMs: 300,
    log: line => lines.push(line),
  })
  supervisors.push(supervisor)
  const id = supervisor.spawnSession('stop-confirm')
  await waitFor(() => supervisor.listSessions().some(s => s.sessionId === id && s.status === 'ready'), 'child not ready')
  const pid = supervisor.getSessionProcessId(id)!
  let replacementPid: number | undefined
  try {
    if (rawKill) {
      expect(supervisor.killSession(id)).toBeUndefined()
      expect(supervisor.getSessionProcessId(id)).toBeUndefined()
      expect(supervisor.listSessions()).toEqual([])
      expect(isProcessAlive(pid)).toBe(true)
    }
    // Socket destruction and deregistration must not count as process exit.
    expect(await supervisor.stopSession(id, 10)).toBe(false)
    expect(isProcessAlive(pid)).toBe(true)
    expect(supervisor.listSessions()).toEqual([{ sessionId: id, status: 'disconnected' }])
    let settled = false
    const retry = supervisor.stopSession(id).then(result => { settled = true; return result })
    expect(settled).toBe(false)
    expect(isProcessAlive(pid)).toBe(true)
    if (replace) {
      expect(() => supervisor.spawnSession(id)).toThrow('already exists')
    }
    expect(await retry).toBe(true)
    if (replace) {
      supervisor.spawnSession(id)
      replacementPid = supervisor.getSessionProcessId(id)!
      expect(replacementPid).not.toBe(pid)
      await waitFor(() => supervisor.listSessions().some(s => s.sessionId === id && s.status === 'ready'), 'replacement not ready')
    }
    expect(isProcessAlive(pid)).toBe(false)
    expect(lines.some(line => line.includes('SIGKILL'))).toBe(true)
    if (replace) {
      expect(isProcessAlive(replacementPid!)).toBe(true)
      expect(supervisor.getSessionProcessId(id)).toBe(replacementPid)
      expect(supervisor.listSessions()).toEqual([{ sessionId: id, status: 'ready' }])
      expect(await supervisor.stopSession(id)).toBe(true)
    } else {
      expect(supervisor.listSessions()).toEqual([])
      expect(await supervisor.stopSession(id)).toBe(true)
    }
  } finally {
    for (const ownedPid of [pid, replacementPid]) {
      if (ownedPid !== undefined && isProcessAlive(ownedPid)) process.kill(ownedPid, 'SIGKILL')
    }
  }
})

test('Host close keeps the real registry live until the synthetic socket child exits', async () => {
  const storageDir = makeTempDir('catcode-host-stop-composition-')
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', `process.on('SIGTERM', () => {})\n${readyScript({
      engineSessionIdExpression: 'process.env.CATCODE_SIDECAR_SESSION_ID',
    })}`],
    socketDir: makeTempDir('catcode-host-stop-socket-'),
    killGraceMs: 300,
    log: () => {},
  })
  supervisors.push(supervisor)
  const registry = new SessionRegistry({
    storageDir, log: () => {},
    transcriptPathFor: (_cwd, engineId) => join(storageDir, `${engineId}.jsonl`),
  })
  const evicted: string[] = []
  const host = new Host({
    supervisor, registry,
    validateCwd: cwd => ({ ok: true, realpath: cwd }),
    evictReplay: id => evicted.push(id),
    log: () => {},
  })
  const created = await host.createSession({ cwd: storageDir })
  expect(created.ok).toBe(true)
  if (!created.ok) return
  const id = created.value.appSessionId
  const pid = supervisor.getSessionProcessId(id)!
  try {
    await waitFor(() => registry.findSession(id)?.engineSessionId === id, 'Host did not observe socket readiness')
    const closing = host.closeSession(id)
    await waitFor(() => supervisor.listSessions().some(s => s.status === 'disconnected'), 'Host did not start stopping')
    expect(supervisor.getSessionStatus(id)).toBe('disconnected')
    expect(host.getListedSession(id)).toEqual(host.listSessions().find(s => s.appSessionId === id))
    expect(isProcessAlive(pid)).toBe(true)
    expect(registry.findSession(id)?.shutdown).not.toBe('clean')
    expect(evicted).toEqual([])
    expect(host.listSessions().find(s => s.appSessionId === id)?.status).not.toBe('exited')
    expect((await host.restoreSession(id)).ok).toBe(false)
    expect((await closing).ok).toBe(true)
    expect(supervisor.getSessionStatus(id)).toBeUndefined()
    expect(isProcessAlive(pid)).toBe(false)
    expect(evicted).toEqual([id])
    // A blank synthetic conversation is removed only after confirmed exit.
    expect(registry.findSession(id)).toBeUndefined()
  } finally {
    if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
  }
})

test('failed escalation stays unconfirmed and retry signals the deregistered child', async () => {
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', `process.on('SIGTERM', () => {})\n${readyScript()}`],
    socketDir: makeTempDir('catcode-stop-failed-escalation-'),
    killGraceMs: 50,
    log: () => {},
  })
  supervisors.push(supervisor)
  const id = supervisor.spawnSession('failed-escalation')
  await waitFor(() => supervisor.listSessions().some(s => s.status === 'ready'), 'child not ready')
  const pid = supervisor.getSessionProcessId(id)!
  // Inject a failed OS signal without touching a foreign process. Everything
  // else, including child exit observation and the socket, remains real.
  const { child } = (supervisor as unknown as {
    registry: Map<string, { child: import('node:child_process').ChildProcess }>
  }).registry.get(id)!
  const kill = child.kill.bind(child)
  let escalations = 0
  child.kill = signal => {
    if (signal === 'SIGKILL') { escalations++; return false }
    return kill(signal)
  }
  try {
    expect(await supervisor.stopSession(id, 150)).toBe(false)
    expect(escalations).toBe(1)
    expect(isProcessAlive(pid)).toBe(true)
    expect(supervisor.getSessionProcessId(id)).toBeUndefined()
    expect(supervisor.listSessions()).toEqual([{ sessionId: id, status: 'disconnected' }])
    child.kill = kill
    expect(await supervisor.stopSession(id)).toBe(true)
    expect(isProcessAlive(pid)).toBe(false)
    expect(supervisor.listSessions()).toEqual([])
  } finally {
    child.kill = kill
    if (isProcessAlive(pid)) process.kill(pid, 'SIGKILL')
  }
})

/**
 * The escalation must stay invisible on the ordinary path: a sidecar that honors
 * SIGTERM is never SIGKILLed, and its pending force-kill timer is cleared rather
 * than left to fire at a recycled pid.
 */
test('a sidecar that exits on SIGTERM is never force-killed', async () => {
  const socketDir = makeTempDir('catcode-supervisor-graceful-kill-')
  const lines: string[] = []
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', readyScript()],
    socketDir,
    killGraceMs: 100,
    log: line => lines.push(line),
  })
  supervisors.push(supervisor)

  const events: SupervisorEvent[] = []
  supervisor.subscribe(event => events.push(event))
  const sessionId = supervisor.spawnSession('sigterm-honoring-session')
  await waitFor(
    () => events.some(e => e.type === 'status' && e.sessionId === sessionId && e.status === 'ready'),
    'sigterm-honoring session did not become ready',
  )

  const pid = supervisor.getSessionProcessId(sessionId) as number
  supervisor.killSession(sessionId)
  await waitFor(() => !isProcessAlive(pid), 'sidecar did not exit on SIGTERM')

  // Well past the grace period: a live timer would have fired by now.
  await Bun.sleep(400)
  expect(lines.filter(line => line.includes('SIGKILL'))).toEqual([])
})

test('carries the peer spawn-env keys and CLEARS the ones the host did not supply', async () => {
  // PEER-SESSIONS §2/§5 + HOST-REQUEST-PLANE §5. The spawn environment is main's
  // only contact with a sidecar before its socket exists, and the sidecar needs
  // its name and creator at CONSTRUCTION (its system prompt is fixed then), so
  // these cannot arrive as a frame.
  //
  // The poisoning is the point. This object spreads the parent environment and
  // then `sidecarEnv` BEFORE the peer keys, so a key merely left unset would be
  // INHERITED, letting a process outside main name a session. `sidecarEnv` is
  // the LATER of the two spreads, so a fix that defeats a poisoned `sidecarEnv`
  // necessarily defeats a poisoned `process.env` too; the next test covers the
  // literal parent-environment case as well. Same guard the resume id above has.
  const socketDir = makeTempDir('catcode-supervisor-peer-')
  const sessionCwd = makeTempDir('catcode-supervisor-cwd-')
  const observedPath = join(socketDir, 'observed-peer.json')
  const keys = [
    'CATCODE_SIDECAR_NAME',
    'CATCODE_SIDECAR_CREATED_BY',
    'CATCODE_SIDECAR_CREATED_BY_NAME',
    'CATCODE_SIDECAR_MODEL',
    'CATCODE_SIDECAR_ACCOUNT_SELECTION',
    'CATCODE_SIDECAR_EFFORT',
    'CATCODE_SIDECAR_UNUSABLE_PROVIDERS',
  ]
  const script = [
    "const { writeFileSync } = require('node:fs')",
    `const keys = ${JSON.stringify(keys)}`,
    'const seen = {}',
    "for (const key of keys) seen[key] = key in process.env ? process.env[key] : 'ABSENT'",
    'writeFileSync(process.argv[1], JSON.stringify(seen))',
  ].join(';')

  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath,
    sidecarArgs: ['-e', script, observedPath],
    sidecarCwd: sessionCwd,
    // Every peer key poisoned, so an unwritten key would arrive as this value.
    sidecarEnv: {
      CATCODE_SIDECAR_NAME: 'InheritedName',
      CATCODE_SIDECAR_CREATED_BY: 'inherited-creator-id',
      CATCODE_SIDECAR_CREATED_BY_NAME: 'InheritedCreator',
      CATCODE_SIDECAR_MODEL: 'inherited-model',
      CATCODE_SIDECAR_ACCOUNT_SELECTION: '{"openai":"another-chat"}',
      CATCODE_SIDECAR_EFFORT: 'inherited-effort',
      CATCODE_SIDECAR_UNUSABLE_PROVIDERS: '{"openai":"unavailable"}',
    },
    socketDir,
  })
  supervisors.push(supervisor)
  supervisor.spawnSession('peer-session', {
    cwd: sessionCwd,
    name: 'Bear',
    createdBy: 'creator-app-session-id',
    createdByName: 'Quartz',
    // model / effort deliberately omitted: they must arrive EMPTY, never
    // carrying the poisoned inherited value.
  })

  await waitFor(
    () => existsSync(observedPath) && readFileSync(observedPath, 'utf8').length > 0,
    'sidecar did not report its peer environment',
  )
  expect(JSON.parse(readFileSync(observedPath, 'utf8'))).toEqual({
    CATCODE_SIDECAR_NAME: 'Bear',
    CATCODE_SIDECAR_CREATED_BY: 'creator-app-session-id',
    CATCODE_SIDECAR_CREATED_BY_NAME: 'Quartz',
    CATCODE_SIDECAR_MODEL: '',
    CATCODE_SIDECAR_ACCOUNT_SELECTION: '{}',
    CATCODE_SIDECAR_EFFORT: '',
    CATCODE_SIDECAR_UNUSABLE_PROVIDERS: '',
  })
  supervisor.spawnSession('restored-account-session', {
    cwd: sessionCwd,
    accountSelection: { anthropic: 'claude-chat', anthropicLoginGeneration: 3, openai: 'codex-chat' },
  })
  await waitFor(() => {
    const observed = JSON.parse(readFileSync(observedPath, 'utf8'))
    return observed.CATCODE_SIDECAR_ACCOUNT_SELECTION !== '{}'
  }, 'replacement did not receive its saved account selection')
  expect(JSON.parse(JSON.parse(readFileSync(observedPath, 'utf8')).CATCODE_SIDECAR_ACCOUNT_SELECTION))
    .toEqual({ anthropic: 'claude-chat', anthropicLoginGeneration: 3, openai: 'codex-chat' })
})

test('project names follow the saved folder mapping and never leak into plain Chats or unnamed folders', async () => {
  const socketDir = makeTempDir('catcode-supervisor-project-')
  const sessionCwd = makeTempDir('catcode-project-folder-')
  const observed = join(socketDir, 'project-')
  const script = `require('node:fs').writeFileSync(process.argv[1] + process.env.CATCODE_SIDECAR_SESSION_ID, process.env.CATCODE_SIDECAR_PROJECT_NAME ?? 'ABSENT')`
  const supervisor = new SidecarSupervisor({
    sidecarCommand: process.execPath, sidecarArgs: ['-e', script, observed], socketDir,
    sidecarEnv: { CATCODE_SIDECAR_PROJECT_NAME: 'Inherited project' },
    projectNameForCwd: cwd => cwd === sessionCwd ? 'P1_gaming' : undefined,
  })
  supervisors.push(supervisor)
  supervisor.spawnSession('project', { cwd: sessionCwd })
  supervisor.spawnSession('chat', { cwd: sessionCwd,
    binding: { kind: 'managed', storageId: crypto.randomUUID(), storageRootId: crypto.randomUUID() } })
  supervisor.spawnSession('legacy', { cwd: socketDir })
  await waitFor(() => ['project', 'chat', 'legacy'].every(id => existsSync(observed + id)), 'project environment was not reported')
  expect(readFileSync(observed + 'project', 'utf8')).toBe('P1_gaming')
  expect(readFileSync(observed + 'chat', 'utf8')).toBe('')
  expect(readFileSync(observed + 'legacy', 'utf8')).toBe('')
})

test('a session spawned without a name does not inherit one from the parent process', async () => {
  // The literal `...process.env` case: a `CATCODE_SIDECAR_NAME` in main's own
  // environment must not name a session main never named. This is the
  // `CATCODE_SIDECAR_RESUME_SESSION_ID` lesson applied to identity.
  const socketDir = makeTempDir('catcode-supervisor-peer-inherit-')
  const sessionCwd = makeTempDir('catcode-supervisor-cwd-')
  const observedPath = join(socketDir, 'observed-name.txt')
  const script = [
    "const { writeFileSync } = require('node:fs')",
    "writeFileSync(process.argv[1], JSON.stringify(process.env.CATCODE_SIDECAR_NAME ?? 'ABSENT'))",
  ].join(';')

  const previous = process.env.CATCODE_SIDECAR_NAME
  process.env.CATCODE_SIDECAR_NAME = 'InheritedName'
  try {
    const supervisor = new SidecarSupervisor({
      sidecarCommand: process.execPath,
      sidecarArgs: ['-e', script, observedPath],
      sidecarCwd: sessionCwd,
      socketDir,
    })
    supervisors.push(supervisor)
    supervisor.spawnSession('unnamed-session', { cwd: sessionCwd })

    await waitFor(
      () => existsSync(observedPath) && readFileSync(observedPath, 'utf8').length > 0,
      'sidecar did not report its name environment',
    )
    expect(JSON.parse(readFileSync(observedPath, 'utf8'))).toBe('')
  } finally {
    if (previous === undefined) delete process.env.CATCODE_SIDECAR_NAME
    else process.env.CATCODE_SIDECAR_NAME = previous
  }
})
