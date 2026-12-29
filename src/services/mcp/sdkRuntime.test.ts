import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('MCP client defers SDK loading and shares its runtime error class', async () => {
  const home = mkdtempSync(join(tmpdir(), 'catcode-mcp-sdk-'))
  try {
    const source = `
      const sdkLoaded = () => Object.keys(require.cache).some(path => path.includes('/@modelcontextprotocol/sdk/'))
      await import('./client.ts')
      const before = sdkLoaded()
      const runtime = await import('./sdkRuntime.ts')
      const after = sdkLoaded()
      const sdk = await import('@modelcontextprotocol/sdk/types.js')
      console.log(JSON.stringify([before, after, runtime.McpError === sdk.McpError]))
    `
    const child = Bun.spawn([process.execPath, '-e', source], {
      cwd: import.meta.dir,
      env: { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: process.env.PATH ?? '' },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 10_000,
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exitCode, stderr).toBe(0)
    expect(JSON.parse(stdout)).toEqual([false, true, true])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 15_000)
