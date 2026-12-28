import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('reading missing saved usage does not load the collector or create cache files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'saved-usage-'));
    try {
        const config = join(root, 'config');
        await mkdir(config);
        const child = spawnSync(process.execPath, ['-e', `
            import assert from 'node:assert/strict';
            import { readSavedUsage } from './savedUsage.ts';
            assert.equal(readSavedUsage(), null);
            const cached = Object.keys(require.cache);
            assert.ok(cached.some(path => path.endsWith('/src/utils/savedUsage.ts')));
            for (const name of ['statsUsageIndex', 'statsUsage', 'statsReader', 'stats', 'sessionStorage', 'config']) {
                assert.ok(!cached.some(path => path.endsWith('/src/utils/' + name + '.ts')), name + ' was loaded');
            }
        `], {
            cwd: import.meta.dir,
            env: { HOME: root, CLAUDE_CONFIG_DIR: config },
            encoding: 'utf8',
            timeout: 10000,
        });
        expect(child.status, child.stderr || String(child.error ?? '')).toBe(0);
        expect(await readdir(config)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
}, 15000);
