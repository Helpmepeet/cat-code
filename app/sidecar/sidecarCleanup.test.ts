import { afterAll, afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  connectToServer,
  disposeServerConnection,
  resetMcpConnectionAcquisitionStateForTest,
} from '../../src/services/mcp/client.js'
import type { ScopedMcpServerConfig } from '../../src/services/mcp/types.js'
import { runCleanupFunctionsSettled } from '../../src/utils/cleanupRegistry.js'
import {
  createSidecarCleanup,
  SIDECAR_CLEANUP_DEADLINE_MS,
} from './sidecarCleanup.js'

const tempDirs: string[] = []
const macroState = globalThis as typeof globalThis & {
  MACRO?: { VERSION: string; FEEDBACK_CHANNEL: string }
}
const originalMacro = macroState.MACRO
macroState.MACRO = {
  VERSION: 'test',
  FEEDBACK_CHANNEL: 'test',
}

afterEach(async () => {
  await resetMcpConnectionAcquisitionStateForTest()
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

afterAll(() => {
  macroState.MACRO = originalMacro
})

async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 5_000
  while (!existsSync(path)) {
    if (Date.now() >= deadline) {
      throw new Error(`fixture did not create ${path}`)
    }
    await Bun.sleep(10)
  }
  return await Bun.file(path).text()
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (true) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    if (Date.now() >= deadline) {
      throw new Error(`owned fixture process ${pid} did not exit`)
    }
    await Bun.sleep(10)
  }
}

test('runs lifecycle disposal before lease release and exits once for repeated triggers', async () => {
  const calls: string[] = []
  const exits: number[] = []
  const cleanup = createSidecarCleanup({
    disposeMcpLifecycle: async () => {
      calls.push('lifecycle')
    },
    closeSocket: () => {
      calls.push('socket')
    },
    runRegisteredCleanup: async () => {
      calls.push('registry')
      return { rejected: 0 }
    },
    releaseTranscriptLease: async () => {
      calls.push('lease')
    },
    onDiagnostic: () => {
      calls.push('diagnostic')
    },
    exit: code => {
      exits.push(code)
    },
  })

  await Promise.all([cleanup.exit(12), cleanup.exit(0)])

  expect(calls).toEqual(['lifecycle', 'socket', 'registry', 'lease'])
  expect(exits).toEqual([12])
})

test('exits at the internal deadline when registered cleanup hangs', async () => {
  const diagnostics: string[] = []
  const exits: number[] = []
  const cleanup = createSidecarCleanup({
    disposeMcpLifecycle: async () => {},
    closeSocket: () => {},
    runRegisteredCleanup: () => new Promise(() => {}),
    releaseTranscriptLease: async () => {},
    onDiagnostic: diagnostic => {
      diagnostics.push(diagnostic.reason)
    },
    exit: code => {
      exits.push(code)
    },
  })

  const startedAt = Date.now()
  await cleanup.exit(0)
  const elapsedMs = Date.now() - startedAt

  expect(elapsedMs).toBeGreaterThanOrEqual(SIDECAR_CLEANUP_DEADLINE_MS - 100)
  expect(elapsedMs).toBeLessThan(2_000)
  expect(diagnostics).toEqual(['cleanup_timeout'])
  expect(exits).toEqual([0])
})

test('does not let a hung transcript-lease release outlive the cleanup deadline', async () => {
  const diagnostics: string[] = []
  const exits: number[] = []
  const cleanup = createSidecarCleanup({
    disposeMcpLifecycle: async () => {},
    closeSocket: () => {},
    runRegisteredCleanup: async () => ({ rejected: 0 }),
    releaseTranscriptLease: () => new Promise(() => {}),
    onDiagnostic: diagnostic => {
      diagnostics.push(diagnostic.reason)
    },
    exit: code => {
      exits.push(code)
    },
  })

  const startedAt = Date.now()
  await cleanup.exit(0)
  const elapsedMs = Date.now() - startedAt

  expect(elapsedMs).toBeGreaterThanOrEqual(SIDECAR_CLEANUP_DEADLINE_MS - 100)
  expect(elapsedMs).toBeLessThan(2_000)
  expect(diagnostics).toEqual(['cleanup_timeout'])
  expect(exits).toEqual([0])
})

test('disposes a pending MCP child through the sidecar cleanup path', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'catcode-sidecar-cleanup-'))
  tempDirs.push(directory)
  const pidPath = join(directory, 'mcp.pid')
  const name = 'sidecar-cleanup-pending'
  const config = {
    type: 'stdio',
    command: process.execPath,
    args: [
      '-e',
      `await Bun.write(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000)`,
    ],
    scope: 'local',
  } satisfies ScopedMcpServerConfig
  const connection = connectToServer(name, config)
  const pid = Number(await waitForFile(pidPath))
  const cleanup = createSidecarCleanup({
    disposeMcpLifecycle: () => disposeServerConnection(name, config),
    closeSocket: () => {},
    runRegisteredCleanup: async () => ({ rejected: 0 }),
    releaseTranscriptLease: async () => {},
    onDiagnostic: () => {},
    exit: () => {},
  })

  await cleanup.exit(0)
  await connection
  await waitForProcessExit(pid)
})

test('engine shutdown joins sidecar cleanup of a connected implicit stdio child', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'catcode-sidecar-cleanup-'))
  tempDirs.push(directory)
  const pidPath = join(directory, 'mcp.pid')
  const terminated = join(directory, 'terminated')
  const name = 'sidecar-cleanup-implicit'
  // Keep running after EOF and the first signal, as a busy server can.
  // The fallback timer keeps the fixture bounded even on a regression.
  const config = {
    command: process.execPath,
    args: ['-e', `
      import { writeFileSync } from 'node:fs'
      import { Server } from '@modelcontextprotocol/sdk/server/index.js'
      import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
      setTimeout(() => process.exit(1), 6000)
      process.on('SIGINT', () => {})
      process.on('SIGTERM', () => {
        writeFileSync(${JSON.stringify(terminated)}, 'stopped')
        process.exit(0)
      })
      writeFileSync(${JSON.stringify(pidPath)}, String(process.pid))
      const server = new Server({ name: 'fixture', version: '1' }, { capabilities: {} })
      await server.connect(new StdioServerTransport())
    `],
    scope: 'local',
  } satisfies ScopedMcpServerConfig
  const client = await connectToServer(name, config)
  expect(client.type).toBe('connected')
  const pid = Number(await waitForFile(pidPath))
  const diagnostics: string[] = []
  const cleanup = createSidecarCleanup({
    disposeMcpLifecycle: () => disposeServerConnection(name, config),
    closeSocket: () => {},
    releaseTranscriptLease: async () => {},
    onDiagnostic: diagnostic => diagnostics.push(diagnostic.reason),
    exit: () => {},
  })

  const stopping = cleanup.exit(0)
  // Both the sidecar and the engine register handlers for the same signal.
  await runCleanupFunctionsSettled()
  const stoppedBeforeEngineExit = existsSync(terminated)
  await stopping
  await waitForProcessExit(pid)
  expect(diagnostics).toEqual([])
  expect(stoppedBeforeEngineExit).toBe(true)
}, 15_000)
