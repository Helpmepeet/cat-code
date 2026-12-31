import { afterEach, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopTestArgs, desktopTestLanes, fullSuiteWorkers, processTests, runFullSuite, slowDesktopTests } from './desktopTests.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('every deferred file exists and belongs to exactly one group', () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const files = Object.values(slowDesktopTests).flat()
  expect(new Set(files).size).toBe(files.length)
  for (const path of files) {
    expect(path.startsWith('app/')).toBe(true)
    expect(path).not.toMatch(/[?*{}]/)
    expect(existsSync(join(repoRoot, path)), path).toBe(true)
  }
})

test('unknown suites and groups fail closed rather than silently running a different set', () => {
  expect(() => desktopTestArgs('slo')).toThrow('Unknown desktop suite')
  expect(() => desktopTestArgs('slow', ['workspce'])).toThrow('Unknown slow desktop group')
})

test('area selection and Bun reporter arguments reach the intended test invocation', () => {
  const reporter = ['--reporter=junit', '--reporter-outfile=/tmp/desktop.xml']
  expect(desktopTestArgs('slow', ['workspace', ...reporter])).toEqual([
    'test', ...slowDesktopTests.workspace.map(path => `./${path}`), ...reporter,
  ])
  expect(desktopTestArgs('all', reporter)).toEqual(['test', './app', ...reporter])
  const exclusions = Object.values(slowDesktopTests).flat().flatMap(path => ['--path-ignore-patterns', path])
  expect(desktopTestLanes('fast')[0]!.args).toEqual([
    'test', './app', `--parallel=${fullSuiteWorkers()}`, '--timeout=20000', ...exclusions,
    ...processTests.flatMap(path => ['--path-ignore-patterns', path]),
  ])
  for (const options of [reporter, ['--parallel=2', '--timeout=3500'], ['--isolate'], ['-t', 'focused']]) {
    expect(desktopTestArgs('fast', options)).toEqual(['test', './app', ...exclusions, ...options])
  }
})

test('full-suite lanes cover every file once and native checks wait for the workers', () => {
  const [routine, processLane, workspace, native] = desktopTestLanes('all', 5)
  const heavy = [...slowDesktopTests.workspace, ...slowDesktopTests.native, ...processTests]
  expect(processLane).toEqual({ name: 'process', args: [
    'test', '--isolate', '--timeout=20000', './app/main/workspaceBranches.test.ts', './app/host/registry.test.ts',
  ] })
  expect(desktopTestLanes('fast', 5)[1]).toEqual(processLane)
  expect(routine).toEqual({ name: 'routine', args: ['test', './app', '--parallel=5', '--timeout=20000', ...heavy.flatMap(path => ['--path-ignore-patterns', path])] })
  expect(workspace).toEqual({ name: 'workspace', args: ['test', ...slowDesktopTests.workspace.map(path => `./${path}`)] })
  expect(native).toEqual({ name: 'native', args: ['test', ...slowDesktopTests.native.map(path => `./${path}`)], after: 'routine' })
  expect([4, 8, 12, 32].map(cores => fullSuiteWorkers(cores))).toEqual([1, 3, 5, 5])
})

test('Bun filters skip root tmp copies while explicit paths and CLI overrides still work', () => {
  const root = mkdtempSync(join(tmpdir(), 'test-discovery-'))
  roots.push(root)
  copyFileSync(new URL('../../bunfig.toml', import.meta.url), join(root, 'bunfig.toml'))
  const live = 'app/unit.test.ts', nested = 'app/tmp/unit.test.ts', copy = 'tmp/copy/app/unit.test.ts'
  for (const path of [live, nested, copy]) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `import { test } from 'bun:test'; test('fixture', () => console.log('${path}'))`)
  }
  const selected = (...args: string[]) => {
    const child = Bun.spawnSync([process.execPath, 'test', ...args], { cwd: root, timeout: 5000 })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    return child.stdout.toString().split(/\r?\n/).filter(line => line.endsWith('.test.ts')).sort()
  }
  expect(selected(live)).toEqual([live])
  expect(selected('unit')).toEqual([nested, live])
  expect(selected('./app')).toEqual([nested, live])
  expect(selected(`./${copy}`)).toEqual([copy])
  expect(selected('--path-ignore-patterns', 'app', 'unit')).toEqual([copy])
})

test('real Bun discovery partitions fast and slow, full retains both, and copied tmp tests never run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-test-routing-'))
  roots.push(root)
  const fixture = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), `import { test, expect } from 'bun:test'; test(${JSON.stringify(path)}, () => { ${body} });`)
  }
  fixture('app/routine.test.ts', 'expect(true).toBe(true)')
  // A future process test is not implicitly deferred by its suffix.
  fixture('app/new.process.test.ts', 'expect(true).toBe(true)')
  fixture('tmp/copied/app/stale.test.ts', 'throw new Error("STALE_COPY_RAN")')
  const slowFiles = Object.values(slowDesktopTests).flat()
  for (const path of slowFiles) fixture(path, 'expect(true).toBe(true)')
  const run = async (suite: string, args: string[] = []) => {
    const child = Bun.spawn([process.execPath, ...desktopTestArgs(suite, args)], {
      cwd: root, stdout: 'pipe', stderr: 'pipe',
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    return { code, output: stdout + stderr }
  }
  for (const path of processTests) fixture(path, 'expect(true).toBe(true)')
  const lanes = async (suite: 'fast' | 'all' = 'all') => {
    let output = ''
    const code = await runFullSuite(root, desktopTestLanes(suite, 2), text => { output += text })
    return { code, output }
  }
  const fast = await lanes('fast')
  expect(fast.code, fast.output).toBe(0)
  expect(fast.output.match(/\b2 pass\b/g)).toHaveLength(2)
  // Bun's default reporter does not reliably print a per-file `(pass) <path>` line,
  // so check the process lane's own result and that it ran both process files.
  const processLog = (output: string) => output.split('===== process:')[1]?.split('=====')[1] ?? ''
  expect(fast.output.split('===== process:')[1], fast.output).toMatch(/^ passed at/)
  expect(processLog(fast.output)).toMatch(/Ran \d+ tests across 2 files/)
  const slow = await run('slow')
  expect(slow.code, slow.output).toBe(0)
  expect(slow.output).toContain(`${slowFiles.length} pass`)
  const all = await run('all')
  expect(all.code, all.output).toBe(0)
  expect(all.output).toContain(`${slowFiles.length + 2 + processTests.length} pass`)
  for (const result of [fast, slow, all]) expect(result.output).not.toContain('STALE_COPY_RAN')
  const workspace = await run('slow', ['workspace'])
  expect(workspace.code, workspace.output).toBe(0)
  expect(workspace.output).toContain(`${slowDesktopTests.workspace.length} pass`)
  const lanePasses = await lanes()
  expect(lanePasses.code, lanePasses.output).toBe(0)
  const routineCount = slowFiles.length - slowDesktopTests.workspace.length - slowDesktopTests.native.length + 2
  for (const count of [routineCount, slowDesktopTests.workspace.length, slowDesktopTests.native.length]) {
    expect(lanePasses.output).toContain(`${count} pass`)
  }
  expect(processLog(lanePasses.output)).toMatch(/Ran \d+ tests across 2 files/)
  expect(lanePasses.output).toContain('all lanes passed')
  expect(lanePasses.output).not.toContain('STALE_COPY_RAN')
  expect(lanePasses.output).toMatch(/routine: started, log \S+routine\.log/)
  fixture(slowDesktopTests.native[0], 'throw new Error("NATIVE_FAILURE")')
  const laneFailure = await lanes()
  expect(laneFailure.code).not.toBe(0)
  expect(laneFailure.output).toContain('failed: native')
  // A file that never settles must not hold an install gate open, and the
  // lane's process group (including any test workers) must be stopped.
  mkdirSync(join(root, 'app', 'stall'), { recursive: true })
  const pidFile = join(root, 'stall.pid')
  writeFileSync(join(root, 'app', 'stall', 'stall.test.ts'),
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); await new Promise(() => {})`)
  let stalledOutput = ''
  const stalled = await runFullSuite(root, [{ name: 'routine', args: ['test', './app/stall', '--parallel=2'] }], text => { stalledOutput += text }, 3_000)
  expect(stalled).toBe(1)
  expect(stalledOutput).toContain('routine: stopped without a result after 3s')
  expect(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0)).toThrow()
  rmSync(join(root, 'app', 'stall'), { recursive: true })
  fixture(processTests[0]!, 'throw new Error("PROCESS_FAILURE")')
  const processFailure = await lanes('fast')
  expect(processFailure.code).not.toBe(0)
  expect(processFailure.output).toContain('failed: process')
  fixture(processTests[0]!, 'expect(true).toBe(true)')
  fixture('app/routine.test.ts', 'throw new Error("ROUTINE_FAILURE")')
  expect((await lanes('fast')).code).not.toBe(0)
  fixture(slowFiles[0]!, 'throw new Error("SLOW_FAILURE")')
  expect((await run('slow')).code).not.toBe(0)
}, 60_000)
