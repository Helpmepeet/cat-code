/**
 * macOS, from repo root: bun app/scripts/backend-memory.ts <packaged-sidecar> 10 [mcp]
 * Measurement starts below Electron. The supervisor, local provider and sampler
 * are the driver. Keep every session attached, in its own trusted workspace.
 * Compare the per-run median of the three "active" footprintMiB totals
 * across repeated trials. Record sampled peak, ready, settled, RSS and timings
 * separately. This is an offline tool turn, not an estimate for arbitrary work.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CLAUDE_SONNET_4_6_CONFIG } from '../../src/utils/model/configs.js'
import type { SubmitOptions } from '../shared/protocol.js'
import { SidecarSupervisor } from '../supervisor/supervisor.js'
import { sampleBackend } from './backendMemorySample.js'

const [artifact, countArg, mode = 'read'] = process.argv.slice(2)
const count = Number(countArg)
if (!artifact || !existsSync(artifact) || !Number.isInteger(count) || count < 1 || count > 32 ||
    !['read', 'mcp'].includes(mode) || process.platform !== 'darwin') {
  throw new Error('Usage on macOS: bun app/scripts/backend-memory.ts <packaged-sidecar> <1..32> [read|mcp]')
}
const model = CLAUDE_SONNET_4_6_CONFIG.firstParty
const tool = mode === 'read' ? 'REPL' : 'mcp__memory__ping'
const root = mkdtempSync('/private/tmp/cc-mem-')
const config = join(root, 'config')
const sessions = Array.from({ length: count }, (_, i) => ({
  id: randomUUID(), cwd: join(root, String(i)), marker: randomUUID(), prompt: 'Check the probe ' + randomUUID(),
  engine: '', readyMs: 0, active: false, accepted: false, result: false, requestedMs: 0, toolMs: 0, pingMs: 0,
}))
const now = () => performance.now()
let submitted = 0
let pinged = 0
let failure: Error | undefined
const until = async (check: () => boolean, name: string, sample?: () => Promise<void>) => {
  const deadline = now() + 45_000
  while (!check()) {
    if (failure) throw failure
    if (now() > deadline) throw new Error('Timeout waiting for ' + name)
    await sample?.()
    await Bun.sleep(sample ? 100 : 5)
  }
  if (failure) throw failure
}

// Reply to the first inference with a tool use. Keep the next stream open
// until all engines have executed the tool and returned their own marker.
type Block = { type: string; content?: unknown; tool_use_id?: string; is_error?: boolean }
type RequestBody = { stream?: boolean; tools?: { name: string }[]; messages?: { content: string | Block[] }[] }
const release = Promise.withResolvers<void>()
function stream(call?: { name: string; id: string; input: object }, hold = false) {
  let timer: ReturnType<typeof setInterval> | undefined
  return new Response(new ReadableStream({
    cancel() { clearInterval(timer) },
    async start(controller) {
      const emit = (type: string, payload: object) =>
        controller.enqueue(new TextEncoder().encode('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n'))
      emit('message_start', { message: { type: 'message', role: 'assistant', model, id: 'msg_' + randomUUID(),
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 18, output_tokens: 0 } } })
      emit('content_block_start', { index: 0, content_block: call ? { ...call, type: 'tool_use', input: {} } : { type: 'text', text: '' } })
      emit('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'Checked.' } })
      if (hold) {
        timer = setInterval(() => {
          emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: ' More.' } })
        }, 50)
        try { await release.promise } finally { clearInterval(timer) }
      }
      emit('content_block_stop', { index: 0 })
      emit('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
      emit('message_stop', {})
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

async function handle(request: Request) {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/messages') return new Response(null, { status: 404 })
  const body = await request.json() as RequestBody
  if (!body.stream) return Response.json({ id: 'msg_aux', type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text: 'Memory check' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } })
  const messages = JSON.stringify(body.messages ?? [])
  const session = sessions.find(s => messages.includes(s.prompt))
  if (!session || !body.tools?.length) return stream()
  if (body.tools.every(t => t.name === 'StructuredOutput')) return stream()
  if (sessions.some(s => s !== session && (messages.includes(s.prompt) || messages.includes(s.marker)))) {
    throw new Error('Cross-session content detected')
  }
  const id = 'toolu_' + session.id
  if (!session.requestedMs) {
    if (!body.tools.some(t => t.name === tool)) throw new Error('Missing ' + tool + ' in model tools')
    session.requestedMs = now() - submitted
    return stream({ name: tool, id, input: mode === 'read' ? {
      code: "output(await tools.Read({file_path: 'probe.txt'}))", description: 'Read a workspace marker',
    } : {} })
  }
  const result = body.messages?.flatMap(m => Array.isArray(m.content) ? m.content : [])
    .find(block => block.type === 'tool_result' && block.tool_use_id === id)
  if (!result || session.toolMs || result.is_error || !JSON.stringify(result.content)?.includes(session.marker)) {
    throw new Error('Missing, duplicated or incorrect tool result')
  }
  session.toolMs = now() - submitted
  return stream(undefined, true)
}

async function measure() {
  mkdirSync(config)
  writeFileSync(join(config, '.config.json'), JSON.stringify({ projects: Object.fromEntries(
    sessions.map(s => [s.cwd, { hasTrustDialogAccepted: true }]),
  ) }))
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { allow: [tool] } }))
  for (const s of sessions) {
    mkdirSync(s.cwd)
    writeFileSync(join(s.cwd, 'probe.txt'), s.marker)
    if (mode === 'mcp') {
      mkdirSync(join(s.cwd, '.cat-code'))
      writeFileSync(join(s.cwd, '.cat-code/settings.local.json'), JSON.stringify({ enabledMcpjsonServers: ['memory'] }))
      writeFileSync(join(s.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { memory: {
        command: process.execPath,
        args: [join(import.meta.dir, 'backendMemoryMcp.fixture.ts'), join(s.cwd, 'pid'), s.marker],
      } } }))
    }
  }
  // Supervisor inherits process.env. This dedicated process passes an allowlist.
  for (const key of Object.keys(process.env)) delete process.env[key]
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 60, fetch: handle,
    error(error) { failure = new Error(String(error)); return new Response(null, { status: 500 }) },
  })
  const supervisor = new SidecarSupervisor({
    sidecarCommand: resolve(artifact), sidecarArgs: ['session'], socketDir: join(root, 's'),
    sidecarEnv: {
      HOME: root, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: server.url.origin, ANTHROPIC_API_KEY: 'sk-ant-memory-fixture',
      DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      HTTP_PROXY: server.url.origin, HTTPS_PROXY: server.url.origin, NO_PROXY: '127.0.0.1',
    },
  })
  const began = now()
  const interrupted = () => { failure = new Error('Interrupted') }
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  const fixturePids = new Set<number>()
  const unsubscribe = supervisor.subscribe(event => {
    const s = sessions.find(session => session.id === event.sessionId)
    if (!s) return
    if (event.type === 'exit' || event.type === 'status' && ['disconnected', 'failed', 'exited'].includes(event.status)) {
      failure = new Error('Lost a session')
    }
    if (event.type !== 'frame') return
    const frame = event.frame
    if (frame.kind === 'ready') { s.engine = frame.engineSessionId; s.readyMs = now() - began }
    if (frame.kind === 'submit.result') {
      if (frame.submitId !== s.id || !frame.accepted || frame.queued) failure = new Error('Submit rejected or queued')
      s.accepted = true
    }
    if (frame.kind === 'error') failure = new Error(frame.message)
    if (frame.kind === 'pong' && frame.nonce === s.id) s.pingMs = now() - pinged
    if (frame.kind !== 'event') return
    if (frame.event.type === 'permission.requested') failure = new Error('Unexpected permission prompt')
    if (frame.event.type === 'turn.status') s.active = frame.event.activeTurn
    if (frame.event.type === 'message' && frame.event.message.type === 'result') {
      s.result = frame.event.message.subtype === 'success' && !frame.event.message.is_error
      if (!s.result) failure = new Error('Turn failed')
    }
  })
  try {
    for (const s of sessions) supervisor.spawnSession(s.id, { cwd: s.cwd, model, permissionMode: 'default' })
    const roots = sessions.map(s => {
      const pid = supervisor.getSessionProcessId(s.id)
      if (!pid) throw new Error('Session failed to spawn')
      return pid
    })
    const identities = new Map<number, number>()
    const samples: { phase: string; ms: number; processes: Awaited<ReturnType<typeof sampleBackend>> }[] = []
    const sample = async (phase: string) => {
      const processes = await sampleBackend(roots)
      for (const p of processes) {
        if (!roots.includes(p.pid)) continue
        if (p.ppid !== process.pid || (identities.has(p.pid) && identities.get(p.pid) !== p.startTime)) {
          throw new Error('Session process was replaced')
        }
        identities.set(p.pid, p.startTime)
      }
      samples.push({ phase, ms: now() - began, processes })
    }
    // Serialize samples. Roughly 100 ms resolution can miss shorter lived
    // subprocesses, so the maximum is a sampled peak, never a high water mark.
    await until(() => sessions.every(s => s.engine && (mode !== 'mcp' || existsSync(join(s.cwd, 'pid')))),
      'ready', () => sample('startup'))
    if (new Set(sessions.map(s => s.engine)).size !== count) throw new Error('Duplicated engine identity')
    await Bun.sleep(500)
    await sample('ready')
    submitted = now()
    for (const s of sessions) {
      const options: SubmitOptions = { submitId: s.id }
      supervisor.send(s.id, { type: 'app.submit', requestId: s.id, prompt: s.prompt, options })
    }
    await until(() => sessions.every(s => s.accepted && s.active && s.toolMs), 'concurrent active tool turns', () => sample('turn'))
    pinged = now()
    for (const s of sessions) supervisor.send(s.id, { type: 'app.ping', nonce: s.id })
    await until(() => sessions.every(s => s.pingMs), 'pong')
    for (let i = 0; i < 3; i++) {
      await Bun.sleep(500)
      await sample('active')
      if (sessions.some(s => !s.active || s.result)) throw new Error('Early completion')
    }
    release.resolve()
    await until(() => sessions.every(s => s.result && !s.active), 'successful completion')
    await Bun.sleep(2000)
    await sample('settled')
    if (failure) throw failure
    if (mode === 'mcp') {
      for (const s of sessions) fixturePids.add(Number(readFileSync(join(s.cwd, 'pid'), 'utf8')))
      if (fixturePids.size !== count || samples.some(sample => sample.phase !== 'startup' &&
          sample.processes.filter(p => fixturePids.has(p.pid)).length !== count)) {
        throw new Error('Expected a distinct connected MCP child per session')
      }
    }
    const timings = sessions.map(({ readyMs, requestedMs, toolMs, pingMs }) => ({ readyMs, requestedMs, toolMs, pingMs }))
    const totals = samples.map(({ phase, ms, processes }) => ({
      phase, ms, processes: processes.length,
      footprintMiB: processes.reduce((sum, p) => sum + p.footprintBytes, 0) / 2 ** 20,
      rssMiB: processes.reduce((sum, p) => sum + p.rssBytes, 0) / 2 ** 20,
    }))
    return { count, mode, roots, timings, totals, samples }
  } finally {
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
    unsubscribe()
    release.resolve()
    try {
      if (!(await supervisor.shutdown()).confirmed) throw new Error('Could not confirm shutdown')
      for (const pid of fixturePids) {
        if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid fixture PID')
        try { process.kill(pid, 0) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue
          throw error
        }
        throw new Error('MCP fixture survived sidecar shutdown')
      }
    } finally {
      server.stop(true)
    }
  }
}

try {
  console.log(JSON.stringify(await measure()))
} finally {
  rmSync(root, { recursive: true, force: true })
}
