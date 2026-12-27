import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildElectronBundles } from '../scripts/build-electron.js'

test('packaged preload strips debug-state sender while dev preload contains it', async () => {
  // Exercise all three JS bundles without compiling or signing the native
  // helper alongside the native configuration tests.
  const outdir = mkdtempSync(join(tmpdir(), 'cat-preload-'))
  try {
    const assets = join(outdir, 'native/lid-closed/dist')
    mkdirSync(assets, { recursive: true })
    const names = ['helper', 'install.sh', 'uninstall.sh']
    for (const name of names) writeFileSync(join(assets, name), name)
    await buildElectronBundles(outdir)
    const main = readFileSync(join(outdir, 'main', 'main.js'), 'utf8')
    for (const name of names) expect(main).toContain(createHash('sha256').update(name).digest('hex'))
    const packaged = readFileSync(join(outdir, 'preload', 'preload.cjs'), 'utf8')
    const dev = readFileSync(join(outdir, 'preload', 'preload.dev.cjs'), 'utf8')
    expect(packaged).toContain('exposeInMainWorld')
    expect(dev).toContain('exposeInMainWorld')
    expect(packaged).not.toContain('catcode:debug:')
    expect(dev).toContain('catcode:debug:shell-state')
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
})
