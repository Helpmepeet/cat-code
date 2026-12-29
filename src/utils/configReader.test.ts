import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('config-only trust reads defer unrelated modules until needed', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'config-reader-')))
  const configDir = join(root, 'config')
  const trusted = join(root, 'trusted')
  const untrusted = join(root, 'untrusted')
  try {
    mkdirSync(configDir)
    mkdirSync(trusted)
    mkdirSync(untrusted)
    writeFileSync(
      join(configDir, '.config.json'),
      JSON.stringify({ projects: { [trusted]: { hasTrustDialogAccepted: true } } }),
    )
    const child = spawnSync(
      process.execPath,
      ['-e', `
        import assert from 'node:assert/strict'
        import { enableConfigs, getMemoryPath, readFreshTrustedWorkspaceRoots } from './config.ts'
        enableConfigs()
        const trusted = ${JSON.stringify(trusted)}
        const untrusted = ${JSON.stringify(untrusted)}
        assert.deepEqual(readFreshTrustedWorkspaceRoots([trusted, untrusted]), [trusted])
        for (const suffix of ['/src/utils/file.ts', '/src/memdir/paths.ts', '/src/query.ts', '/src/utils/auth.ts']) {
          assert.ok(!Object.keys(require.cache).some(path => path.endsWith(suffix)), suffix)
        }
        assert.ok(getMemoryPath('AutoMem').endsWith('MEMORY.md'))
        assert.ok(Object.keys(require.cache).some(path => path.endsWith('/src/memdir/paths.ts')))
      `],
      {
        cwd: import.meta.dir,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: root,
          CLAUDE_CONFIG_DIR: configDir,
          CLAUDE_CODE_SIMPLE: '1',
          DISABLE_TELEMETRY: '1',
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    expect(child.status, child.stderr).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 15_000)
