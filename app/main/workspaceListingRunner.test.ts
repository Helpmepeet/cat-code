import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkspaceListingRunner } from './workspaceListingRunner.js'
import type { WorkerTiming } from '../shared/workerTiming.js'
import { MAX_WORKSPACE_LISTING_BYTES, parseWorkspaceListingRequest, parseWorkspaceListingResult, type WorkspaceListingRequest, type WorkspaceMetadata } from '../shared/workspaceListingWorker.js'

const directories: string[] = []
const runners: ReturnType<typeof createWorkspaceListingRunner>[] = []
const workerPath = fileURLToPath(new URL('../sidecar/workspaceListingWorker.ts', import.meta.url))
function createListing(...args: Parameters<typeof createWorkspaceListingRunner>) {
  const runner = createWorkspaceListingRunner(...args)
  runners.push(runner)
  return runner
}
function request(roots: string[], metadataOffset?: number): WorkspaceListingRequest {
  return { type: 'workspace-list', version: 1, roots, ...(metadataOffset === undefined ? {} : { metadataOffset }) }
}
async function inspectOnce(options: Parameters<typeof createWorkspaceListingRunner>[0] & {
  request: WorkspaceListingRequest; onTiming?: (timing: WorkerTiming) => void; onMetadata?: (value: WorkspaceMetadata[]) => void
}) {
  const result = await createListing(options).inspect(options.request, options.onTiming)
  if (result.metadata) options.onMetadata?.(result.metadata)
  return result.trustedRoots
}
afterEach(async () => {
  await Promise.all(runners.splice(0).map(runner => runner.dispose()))
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function isolated() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-listing-')))
  directories.push(dir)
  const config = join(dir, 'config')
  const trusted = join(dir, 'trusted')
  const untrusted = join(dir, 'untrusted')
  for (const path of [config, trusted, untrusted]) mkdirSync(path)
  return { dir, config, trusted, untrusted }
}

test.skipIf(process.platform !== 'darwin')('macOS Electron Node runner invokes the real Bun worker for trusted metadata', async () => {
  const h = isolated()
  const electron = fileURLToPath(new URL('../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', import.meta.url))
  expect(existsSync(electron)).toBe(true)
  writeFileSync(join(h.config, '.config.json'), JSON.stringify({ projects: { [h.trusted]: { hasTrustDialogAccepted: true } } }))
  for (const root of [h.trusted, h.untrusted]) mkdirSync(join(root, '.cat-code'))
  writeFileSync(join(h.trusted, '.cat-code', 'project.json'), JSON.stringify({ aliases: ['  Cafe\u0301  ', 'Workspace'], description: 'Trusted workspace description' }))
  writeFileSync(join(h.untrusted, '.cat-code', 'project.json'), JSON.stringify({ aliases: ['untrusted-secret'], description: 'Must not be returned' }))
  const entry = join(h.dir, 'entry.ts')
  const bundle = join(h.dir, 'entry.cjs')
  const runner = fileURLToPath(new URL('./workspaceListingRunner.ts', import.meta.url))
  const worker = fileURLToPath(new URL('../sidecar/workspaceListingWorker.ts', import.meta.url))
  writeFileSync(entry, `
    import { createWorkspaceListingRunner } from ${JSON.stringify(runner)};
    async function main() {
      if (process.versions.bun || !process.versions.electron) throw new Error('Expected Electron Node runtime');
      const listing = createWorkspaceListingRunner({
        command: ${JSON.stringify(process.execPath)},
        args: [${JSON.stringify(worker)}],
        cwd: ${JSON.stringify(h.trusted)},
        env: {
          NODE_ENV: 'production', CLAUDE_CONFIG_DIR: ${JSON.stringify(h.config)},
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
          ANTHROPIC_API_KEY: '', OPENAI_API_KEY: ''
        },
      });
      try {
        const { trustedRoots: roots, metadata } = await listing.inspect({ type: 'workspace-list', version: 1, roots: ${JSON.stringify([h.untrusted, h.trusted])}, metadataOffset: 0 });
        console.log(JSON.stringify({ roots, metadata, electron: process.versions.electron }));
      } finally { await listing.dispose(); }
    }
    main().catch(error => { console.error(error); process.exitCode = 1; });
  `)
  const build = await Bun.build({ entrypoints: [entry], target: 'node', format: 'cjs' })
  expect(build.success).toBe(true)
  if (!build.success) throw new Error(build.logs.map(String).join('\n'))
  await Bun.write(bundle, build.outputs[0]!)
  const child = Bun.spawn([electron, bundle], {
    cwd: h.dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_CONFIG_DIR: h.config },
    stdout: 'pipe', stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(`Electron Node regression exited ${code}: ${stderr}`)
  expect(code).toBe(0)
  const result = JSON.parse(stdout)
  expect(result.electron).toBeString()
  expect(result.roots).toEqual([h.trusted])
  expect(result.metadata).toEqual([{ path: h.trusted, aliases: ['Café', 'Workspace'], description: 'Trusted workspace description' }])
}, 25_000)

test('real observation worker lists only saved-trusted roots without executing candidate hooks', async () => {
  const h = isolated()
  const marker = join(h.dir, 'hook-executed')
  writeFileSync(join(h.config, '.config.json'), JSON.stringify({ projects: { [h.trusted]: { hasTrustDialogAccepted: true } } }))
  mkdirSync(join(h.trusted, '.claude'))
  writeFileSync(join(h.trusted, 'CLAUDE.md'), 'Project instructions must never enter a workspace listing result.\n')
  writeFileSync(join(h.trusted, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: `touch '${marker}'` }] }],
  } }))
  const timings: WorkerTiming[] = []
  const roots = await inspectOnce({ command: process.execPath,
    onTiming: timing => { timings.push(timing) },
    args: [fileURLToPath(new URL('../sidecar/workspaceListingWorker.ts', import.meta.url))], cwd: h.trusted,
    env: { NODE_ENV: 'production', CLAUDE_CONFIG_DIR: h.config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' },
    request: { type: 'workspace-list', version: 1, roots: [h.trusted, h.untrusted] },
  })
  expect(roots).toEqual([h.trusted])
  expect(existsSync(marker)).toBe(false)
  expect(timings.map(timing => timing.phase).sort()).toEqual([
    'build_metadata', 'build_provenance_git', 'configuration_prepare', 'trust_evaluation', 'worker_bootstrap_imports',
  ])
  expect(timings.every(timing => timing.outcome === 'completed' && timing.durationMs >= 0)).toBe(true)
}, 20_000)

test('real worker reads only requested saved-trusted metadata without loading project instructions', async () => {
  const h = isolated()
  const malformed = join(h.dir, 'malformed')
  const linked = join(h.dir, 'linked')
  const missing = join(h.dir, 'missing')
  for (const root of [h.trusted, h.untrusted, malformed, linked, missing]) mkdirSync(join(root, '.cat-code'), { recursive: true })
  writeFileSync(join(h.config, '.config.json'), JSON.stringify({ projects: Object.fromEntries([h.trusted, malformed, linked, missing].map(root => [root, { hasTrustDialogAccepted: true }])) }))
  writeFileSync(join(h.trusted, '.cat-code', 'project.json'), JSON.stringify({ aliases: ['  Cafe\u0301  '], description: 'A workspace', unrelated: true }))
  writeFileSync(join(h.untrusted, '.cat-code', 'project.json'), '{"aliases":["private"]}')
  writeFileSync(join(malformed, '.cat-code', 'project.json'), '{"aliases":[42]}')
  symlinkSync(join(h.untrusted, '.cat-code', 'project.json'), join(linked, '.cat-code', 'project.json'))
  const marker = join(h.dir, 'executed')
  writeFileSync(join(h.trusted, 'CLAUDE.md'), 'SECRET instructions')
  mkdirSync(join(h.trusted, '.claude'))
  writeFileSync(join(h.trusted, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch '${marker}'` }] }] } }))
  let metadata: WorkspaceMetadata[] | undefined
  const roots = await inspectOnce({
    command: process.execPath, args: [fileURLToPath(new URL('../sidecar/workspaceListingWorker.ts', import.meta.url))], cwd: h.trusted,
    env: { NODE_ENV: 'production', CLAUDE_CONFIG_DIR: h.config, DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' },
    request: { type: 'workspace-list', version: 1, roots: [h.untrusted, h.trusted, malformed, linked, missing], metadataOffset: 0 },
    onMetadata: value => { metadata = value },
  })
  expect(roots).toEqual([h.trusted, malformed, linked, missing])
  expect(metadata?.[0]).toEqual({ path: h.trusted, aliases: ['Café'], description: 'A workspace' })
  for (const row of metadata!.slice(1, 3)) {
    expect(row.aliases).toEqual([])
    expect(row.description).toBe('')
    expect(row.metadataWarning).toBeString()
  }
  expect(metadata?.[3]).toEqual({ path: missing, aliases: [], description: '' })
  expect(JSON.stringify(metadata)).not.toContain('SECRET')
  expect(metadata!.flatMap(row => row.aliases)).not.toContain('private')
  expect(existsSync(marker)).toBe(false)
}, 20_000)

test('metadata request and nested response schemas are closed and bounded', () => {
  const request = { type: 'workspace-list', version: 1, roots: ['/known'] }
  for (const metadataOffset of [-1, 128, 1.5, '0', null]) expect(parseWorkspaceListingRequest({ ...request, metadataOffset })).toBeNull()
  expect(parseWorkspaceListingRequest({ ...request, roots: ['/known', '/known'] })).toBeNull()
  const row = { path: '/known', aliases: ['work'], description: '' }
  const result = { type: 'workspace-list-result', version: 1, trustedRoots: ['/known'] }
  for (const metadata of [
    [row, row], [{ ...row, path: '/unknown' }], [{ ...row, extra: true }],
    [{ ...row, aliases: [''] }], [{ ...row, aliases: [42] }], [{ ...row, aliases: Array(13).fill('x') }],
    [{ ...row, description: 'x'.repeat(321) }], [{ ...row, metadataWarning: 42 }],
    Array(9).fill(row),
  ]) expect(parseWorkspaceListingResult({ ...result, metadata })).toBeNull()
})


function fakeListing(h: ReturnType<typeof isolated>, code: string, limits?: Parameters<typeof createWorkspaceListingRunner>[1]) {
  return createListing({ command: process.execPath, cwd: h.dir,
    args: ['-e', 'import { createInterface } from "node:readline"; for await (const line of createInterface({input: process.stdin})) { const {id,request} = JSON.parse(line); ' + code + ' }'],
    env: { HOME: h.dir, CLAUDE_CONFIG_DIR: h.config },
  }, limits)
}

const known = { type: 'workspace-list-result', version: 1, trustedRoots: ['/known'] }
const row = { path: '/known', aliases: [], description: '' }
const reply = (result: unknown) => 'JSON.stringify({id, result: ' + JSON.stringify(result) + ', timings: []})'

test.each([
  ['malformed JSON', 'console.log("{")', undefined],
  ['unexpected root', 'console.log(' + reply({ ...known, trustedRoots: ['/unexpected'] }) + ')', undefined],
  ['extra field', 'console.log(' + reply({ ...known, extra: true }) + ')', undefined],
  ['uncorrelated reply', 'console.log(JSON.stringify({id: crypto.randomUUID(), result: ' + JSON.stringify(known) + ', timings: []}))', undefined],
  ['duplicate records', 'console.log(' + reply(known) + ' + "\n" + ' + reply(known) + ')', undefined],
  ['missing metadata', 'console.log(' + reply(known) + ')', 0],
  ['unsolicited metadata', 'console.log(' + reply({ ...known, metadata: [row] }) + ')', undefined],
  ['unknown metadata root', 'console.log(' + reply({ ...known, metadata: [{ ...row, path: '/unknown' }] }) + ')', 0],
  ['duplicate metadata', 'console.log(' + reply({ ...known, metadata: [row, row] }) + ')', 0],
  ['incomplete metadata', 'console.log(' + reply({ ...known, metadata: [] }) + ')', 0],
  ['unterminated reply', 'process.stdout.write(' + reply(known) + '); process.exit(1)', undefined],
  ['oversize reply', 'console.log("x".repeat(' + (MAX_WORKSPACE_LISTING_BYTES + 1) + '))', undefined],
] as const)('rejects %s', async (_, code, offset) => {
  await expect(fakeListing(isolated(), code).inspect(request(['/known'], offset))).rejects.toThrow('Saved project trust could not be read')
})

test('runner applies offset before trust filtering and limits metadata to eight trusted rows', async () => {
  const roots = ['/skipped', ...Array.from({ length: 10 }, (_, i) => '/root' + i)]
  const metadata = roots.slice(1, 9).map(path => ({ path, aliases: [], description: '' }))
  const runner = fakeListing(isolated(), 'console.log(' + reply({ ...known, trustedRoots: roots, metadata }) + ')')
  await expect(runner.inspect(request(['/skipped', '/untrusted', ...roots.slice(1)], 1))).resolves.toMatchObject({ trustedRoots: roots, metadata })
})

test('warm worker rereads trust, config selection, canonical identity and metadata per request', async () => {
  const h = isolated()
  const config = join(h.config, '.cat-code.json')
  const legacy = join(h.config, '.config.json')
  const payload = JSON.stringify({ projects: { [h.dir]: { hasTrustDialogAccepted: true } } })
  writeFileSync(config, payload)
  let starts = 0
  const runner = createListing({ command: process.execPath, args: ['run', workerPath], cwd: h.dir,
    env: { HOME: h.dir, CLAUDE_CONFIG_DIR: h.config, NODE_ENV: 'production', DISABLE_TELEMETRY: '1' },
    onWorkerLifecycle: event => { if (event.phase === 'started') starts++ },
  })
  mkdirSync(join(h.trusted, '.cat-code'))
  const metadata = join(h.trusted, '.cat-code', 'project.json')
  writeFileSync(metadata, '{"description":"First"}')
  const timings: string[] = []
  const inspect = () => runner.inspect(request([h.trusted], 0), stage => { timings.push(stage.phase) })
  await expect(inspect()).resolves.toMatchObject({ trustedRoots: [h.trusted], metadata: [{ description: 'First' }] })
  expect(timings).toContain('worker_bootstrap_imports')
  timings.length = 0
  writeFileSync(metadata, '{"description":"Changed"}')
  await expect(inspect()).resolves.toMatchObject({ metadata: [{ description: 'Changed' }] })
  expect(timings).toEqual(['trust_evaluation'])
  const sameTime = new Date(2026, 0, 1)
  for (const [content, trustedRoots] of [['{}', []], [payload, [h.trusted]], ['{}', []]] as const) {
    writeFileSync(legacy, content)
    utimesSync(legacy, sameTime, sameTime)
    await expect(inspect()).resolves.toMatchObject({ trustedRoots })
  }
  renameSync(legacy, join(h.config, 'legacy.old'))
  await expect(inspect()).resolves.toMatchObject({ trustedRoots: [h.trusted] })
  renameSync(h.trusted, join(h.dir, 'previous'))
  symlinkSync(h.untrusted, h.trusted)
  await expect(inspect()).resolves.toMatchObject({ trustedRoots: [], metadata: [] })
  expect(starts).toBe(1)
  writeFileSync(config, '{invalid')
  await expect(inspect()).rejects.toThrow('Saved project trust could not be read')
  writeFileSync(config, payload)
  await expect(runner.inspect(request([h.untrusted]))).resolves.toMatchObject({ trustedRoots: [h.untrusted] })
  expect(starts).toBe(2)
})

test('concurrent inspections keep replies correlated, and idle expiry starts a new worker', async () => {
  const h = isolated()
  let starts = 0, exits = 0
  const runner = createListing({ command: process.execPath, args: ['run', workerPath], cwd: h.dir,
    env: { HOME: h.dir, CLAUDE_CONFIG_DIR: h.config, NODE_ENV: 'production' },
    onWorkerLifecycle: event => { if (event.phase === 'started') starts++; if (event.phase === 'exited') exits++ },
  }, { idleMs: 30 })
  writeFileSync(join(h.config, '.config.json'), JSON.stringify({ projects: { [h.trusted]: { hasTrustDialogAccepted: true } } }))
  const [trusted, untrusted] = await Promise.all([runner.inspect(request([h.trusted])), runner.inspect(request([h.untrusted]))])
  expect(trusted.trustedRoots).toEqual([h.trusted])
  expect(untrusted.trustedRoots).toEqual([])
  expect(starts).toBe(1)
  const deadline = performance.now() + 2_000
  while (!exits && performance.now() < deadline) await Bun.sleep(10)
  expect(exits).toBe(1)
  await expect(runner.inspect(request([h.trusted]))).resolves.toMatchObject({ trustedRoots: [h.trusted] })
  expect(starts).toBe(2)
})

test('request expiry and disposal reject pending work, and dispose prevents respawn', async () => {
  const runner = fakeListing(isolated(), 'await new Promise(resolve => setTimeout(resolve, 60_000))', { requestMs: 50 })
  await expect(runner.inspect(request(['/known']))).rejects.toThrow('Saved project trust could not be read')
  const rejected = expect(runner.inspect(request(['/known']))).rejects.toThrow('Saved project trust could not be read')
  await runner.dispose()
  await rejected
  await expect(runner.inspect(request(['/known']))).rejects.toThrow('Saved project trust could not be read')
})
