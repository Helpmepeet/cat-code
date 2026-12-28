import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('sidecar defers the terminal renderer until static rendering', async () => {
  const home = mkdtempSync(join(tmpdir(), 'catcode-terminal-loading-'))
  try {
    const source = `
      await import('./app/sidecar/sessionActionsDomain.ts')
      const ink = await import('./src/ink.ts')
      const loaded = () => Object.keys(require.cache).some(path =>
        path.endsWith('/utils/exportRenderer.tsx') || path.includes('/react-reconciler/'))
      const before = loaded()
      const React = await import('react')
      const { renderToString } = await import('./src/utils/staticRender.tsx')
      const text = await renderToString(React.createElement(ink.Text, null, 'fixture-text'))
      console.log(JSON.stringify([before, text.trim(), loaded()]))
      process.exit(0)
    `
    const child = Bun.spawn([process.execPath, '-e', source], {
      cwd: join(import.meta.dir, '../..'),
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        NODE_ENV: 'test',
        DISABLE_TELEMETRY: '1',
        PATH: process.env.PATH ?? '',
      },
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
    expect(JSON.parse(stdout)).toEqual([false, 'fixture-text', true])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 15_000)
