import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('usage file discovery loads independently of legacy stats and session storage', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'stats-usage-files-'))
  try {
    const result = spawnSync(process.execPath, ['-e', `
      import assert from 'node:assert/strict'
      import { mkdirSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'

      const project = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'example')
      const subagents = join(project, 'main', 'subagents')
      mkdirSync(subagents, { recursive: true })
      const main = join(project, 'main.jsonl')
      const agent = join(subagents, 'agent-a.jsonl')
      writeFileSync(main, '')
      writeFileSync(agent, '')
      writeFileSync(join(subagents, 'ignored.jsonl'), '')

      const { getAllSessionFiles } = await import('./statsUsageFiles.ts')
      assert.deepEqual(
        (await getAllSessionFiles({ deadline: Date.now() + 5000, maxSources: 10 })).sort(),
        [main, agent].sort(),
      )
      const loaded = Object.keys(require.cache)
      assert.ok(loaded.some(path => path.endsWith('/src/utils/statsUsageFiles.ts')))
      for (const excluded of ['/src/utils/sessionStorage.ts', '/src/utils/stats.ts', '/src/query.ts']) {
        assert.ok(!loaded.some(path => path.endsWith(excluded)), excluded)
      }
    `], {
      cwd: import.meta.dir,
      env: { HOME: configDir, CLAUDE_CONFIG_DIR: configDir, DISABLE_TELEMETRY: '1' },
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.equal(result.error, undefined, result.stderr || result.error?.message)
    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 15_000)
