import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseContext } from '../Tool.js'
import type { HookCommand } from '../schemas/hooks.js'
import type { Attachment } from './attachments.js'

const fixture = mkdtempSync(join(tmpdir(), 'pre-tool-hooks-'))
const previousEnv = { ...process.env }
process.env.CLAUDE_CONFIG_DIR = fixture
process.env.DISABLE_TELEMETRY = '1'
process.env.NO_PROXY = '127.0.0.1'
delete process.env.CLAUDE_CODE_SIMPLE
const state = await import('../bootstrap/state.js')
const wasInteractive = state.getIsInteractive()
state.setIsInteractive(false)
await import('../tools.js')
const { executePreToolHooks } = await import('./hooks.js')
const { getDefaultAppState } = await import('../state/AppStateStore.js')
const { addSessionHook } = await import('./hooks/sessionHooks.js')
const { HookCommandSchema } = await import('../schemas/hooks.js')

afterAll(() => {
  state.setIsInteractive(wasInteractive)
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key]
  Object.assign(process.env, previousEnv)
  rmSync(fixture, { recursive: true, force: true })
})

async function run(hooks: HookCommand[], options: {
  child?: boolean
  name?: string
  controller?: AbortController
} = {}) {
  let app = getDefaultAppState()
  const name = options.name ?? 'Read'
  const abortController = options.controller ?? new AbortController()
  for (const hook of hooks) {
    addSessionHook(update => { app = update(app) }, state.getSessionId(), 'PreToolUse', name,
      HookCommandSchema().parse(hook))
  }
  const context = {
    getAppState: () => app,
    abortController,
    getCodeModeDispatchFence: options.child === false ? undefined : () => undefined,
  } as ToolUseContext
  return Array.fromAsync(executePreToolHooks(
    name, 'test-hook-use', {}, context, 'default', abortController.signal,
  ))
}

const command = (command: string, onFailure?: 'continue' | 'block'): HookCommand =>
  ({ type: 'command', command: `read -r input; ${command}`, onFailure })
const blocked = (results: Awaited<ReturnType<typeof run>>) =>
  results.find(result => result.blockingError)?.blockingError?.blockingError
const cancelled = (results: Awaited<ReturnType<typeof run>>) =>
  results.some(result => result.message?.type === 'attachment' && (result.message.attachment as Attachment).type === 'hook_cancelled')

test('ordinary nonzero is non-blocking by default, but can be configured to block', async () => {
  expect(blocked(await run([command('exit 7')]))).toBeUndefined()
  expect(blocked(await run([command('exit 7', 'block')]))).toContain('status 7')
})

test('exit 2 blocks even with JSON-shaped output and onFailure continue', async () => {
  for (const stdout of ['{"decision":"approve"}', '{bad']) {
    const results = await run([command(`printf '%s' '${stdout}'; echo refused >&2; exit 2`, 'continue')])
    expect(blocked(results)).toContain('refused')
    expect(results.some(result => result.permissionBehavior === 'allow')).toBe(false)
  }
})

for (const [label, script, reason] of [
  ['not executable', 'exit 126', 'status 126'],
  ['not found', 'cat_code_test_missing_hook_executable', 'status 127'],
  ['signal', 'kill -TERM $$', 'SIGTERM'],
  ['malformed JSON', "printf '%s' '{bad'", 'not valid JSON'],
  ['malformed decision', "printf '%s' '{\"decision\":\"made-up\"}'", 'JSON validation failed'],
] as const) {
  test(`${label} fails closed for a Script child unless configured to continue`, async () => {
    expect(blocked(await run([command(script)]))).toContain(reason)
    expect(blocked(await run([command(script, 'continue')]))).toBeUndefined()
  })
}

test('tool name is not authority, and explicit configuration works outside Script', async () => {
  const options = { name: 'Script', child: false }
  expect(blocked(await run([command('exit 127')], options))).toBeUndefined()
  expect(blocked(await run([command('exit 127', 'block')], options))).toContain('status 127')
})

test('a command that cannot start is not treated as an ordinary exit 1', async () => {
  const original = state.getOriginalCwd()
  const cwd = state.getCwdState()
  const missing = join(fixture, 'missing-cwd')
  state.setOriginalCwd(missing)
  state.setCwdState(missing)
  try {
    expect(blocked(await run([command('exit 0')]))).toMatch(/ENOENT|spawn/i)
    expect(blocked(await run([command('exit 0', 'continue')]))).toBeUndefined()
  } finally {
    state.setCwdState(cwd)
    state.setOriginalCwd(original)
  }
})

test('a later allow cannot override an execution failure', async () => {
  const results = await run([
    command('exit 127'),
    command(`sleep 0.1; printf '%s' '{"decision":"approve"}'`),
  ])
  const denial = results.findIndex(result => result.blockingError)
  expect(denial).toBeGreaterThanOrEqual(0)
  expect(results.slice(denial + 1).some(result => result.permissionBehavior === 'allow')).toBe(false)
})

test('command deadline blocks by default, but parent cancellation is not a denial', async () => {
  const slow = { type: 'command', command: 'exec sleep 2', timeout: 0.05 } as const
  expect(blocked(await run([slow]))).toContain('timed out')
  expect(blocked(await run([{ ...slow, onFailure: 'continue' }]))).toBeUndefined()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 50)
  try {
    const results = await run([{ ...slow, timeout: 1, onFailure: 'block' }], { controller })
    expect(blocked(results)).toBeUndefined()
    expect(cancelled(results)).toBe(true)
  } finally {
    clearTimeout(timer)
  }
})

test('HTTP errors, malformed replies and timeouts differ from an explicit JSON denial', async () => {
  let requestStarted: (() => void) | undefined
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case '/error': return new Response('{"decision":"approve"}', { status: 503 })
        case '/malformed': return new Response('{bad')
        case '/deny': return Response.json({ decision: 'block', reason: 'refused' })
        case '/slow':
          requestStarted?.()
          await Bun.sleep(300)
          return Response.json({})
        default: return Response.json({})
      }
    },
  })
  const http = (path: string, onFailure?: 'continue' | 'block') => ({
    type: 'http' as const, url: new URL(path, server.url).href, onFailure,
    timeout: path === '/slow' ? 0.05 : 2,
  })
  try {
    for (const [path, reason] of [['/error', 'HTTP 503'], ['/malformed', 'JSON validation failed'], ['/slow', 'timed out']]) {
      expect(blocked(await run([http(path)]))).toContain(reason)
      expect(blocked(await run([http(path, 'continue')]))).toBeUndefined()
    }
    expect(blocked(await run([http('/deny', 'continue')]))).toContain('refused')
    expect(blocked(await run([http('/ok', 'block')]))).toBeUndefined()
    const controller = new AbortController()
    requestStarted = () => controller.abort()
    const results = await run([{ ...http('/slow', 'block'), timeout: 2 }], { controller })
    expect(blocked(results)).toBeUndefined()
    expect(cancelled(results)).toBe(true)
  } finally {
    void server.stop(true)
  }
})
