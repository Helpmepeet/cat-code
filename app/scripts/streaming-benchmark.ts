/** Builds an isolated Electron benchmark; --run is intentionally required to launch it. */
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { availableWorkloads, manifest } from './streaming-benchmark-fixture.js'
import { transcriptMode } from './streaming-benchmark-instrumentation.js'
import { boundedFailureDetail, OwnedProcessGroupLifecycle } from './streaming-benchmark-cleanup.js'

const run = process.argv.includes('--run')
const requestedWorkload = valueAfter('--workload')
const requestedPolicy = valueAfter('--policy')
const requestedOut = valueAfter('--out')
const mode = transcriptMode(valueAfter('--transcript-mode'))
// --footprint adds macOS vmmap summaries outside the scored interval.
const footprint = process.argv.includes('--footprint')
const profile = process.argv.includes('--profile')
if (run && !requestedOut) throw new Error('--run requires --out so raw samples survive scratch cleanup')
const workloads = requestedWorkload ? availableWorkloads.filter(item => item.id === requestedWorkload) : manifest.workloads
const policies = requestedPolicy ? manifest.policies.filter(item => item === requestedPolicy) : manifest.policies
if (workloads.length === 0 || policies.length === 0) throw new Error('unknown workload or policy')

const appRoot = resolve(import.meta.dir, '..')
const sourcePaths = [
  'main/liveFrameBatcher.ts', 'main/attachmentGate.ts', 'main/deliveryTraceSink.ts', 'shared/deliveryTrace.ts',
  'shared/ipcChannels.ts', 'renderer/src/App.tsx', 'renderer/src/rawMessageLog.ts', 'preload/preload.ts',
  'scripts/streaming-benchmark.ts', 'scripts/streaming-benchmark-main.ts', 'scripts/streaming-benchmark-observer.ts',
  'scripts/streaming-benchmark-cleanup.ts', 'scripts/streaming-benchmark.vite.config.ts', 'package.json',
  'scripts/streaming-benchmark-runtime.ts', 'scripts/rendererMemoryTrajectory.ts',
  'scripts/streaming-benchmark-fixture.ts',
  'scripts/streaming-benchmark-instrumentation.ts',
  '../src/utils/usageWindow.ts', '../src/constants/apiLimits.ts',
  '../src/app-runtime/appSubmitLimits.ts', '../src/app-runtime/toolActivityContract.ts',
  '../src/app-runtime/autoModeReviewContract.ts', '../src/tools/FilePatchTool/constants.ts',
] as const
const hashesBefore = sourceHashes()
const scratch = mkdtempSync(join(tmpdir(), 'catcode-streaming-benchmark-'))
const rendererOut = join(scratch, 'renderer')
const bundleOut = join(scratch, 'bundle')
mkdirSync(bundleOut)
const processGroups = new OwnedProcessGroupLifecycle()
let interrupting = false
let interruptCleanup: Promise<void> | null = null
let preserveScratch = false
for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
  process.on(signal, () => {
    if (interrupting) return
    interrupting = true
    interruptCleanup = processGroups.interrupt().then(() => {
      rmSync(scratch, { recursive: true, force: true })
      process.exit(exitCode)
    }).catch(error => {
      preserveScratch = true
      process.stderr.write(`benchmark interruption cleanup failed; retained ${scratch}: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = exitCode
    })
  })
}

try {
  await bundle(resolve(appRoot, 'preload/preload.ts'), bundleOut, 'preload.cjs', 'cjs', { __CATCODE_DEV_HARNESS__: 'false' })
  // The temp bundle has no package.json/type boundary. `.mjs` is therefore the
  // explicit ESM contract Electron's loader needs for top-level await/imports.
  await bundle(resolve(appRoot, 'scripts/streaming-benchmark-main.ts'), bundleOut, 'main.mjs', 'esm')
  const build = spawnSync('bunx', ['vite', 'build', '--config', resolve(appRoot, 'scripts/streaming-benchmark.vite.config.ts')], {
    cwd: appRoot, stdio: 'inherit', env: allowlistedEnv({ CATCODE_STREAMING_BENCHMARK_RENDERER_OUT: rendererOut, CATCODE_STREAMING_BENCHMARK_TRANSCRIPT_MODE: mode }),
  })
  if (build.status !== 0) throw new Error(`renderer build failed (${build.status})`)
  const hashesAfter = sourceHashes()
  assertStableSources(hashesBefore, hashesAfter, 'build')

  if (!run) {
    process.stdout.write(`${JSON.stringify({ prepared: true, launched: false, transcriptMode: mode, profile, workloads: workloads.map(item => item.id), policies, sourceHashes: hashesAfter })}\n`)
  } else {
    const durableOut = resolve(requestedOut!)
    mkdirSync(durableOut, { recursive: true })
    const electron = resolve(appRoot, 'node_modules/.bin/electron')
    for (let repetition = 0; repetition < manifest.repetitions; repetition++) {
      const rotated = [...policies.slice(repetition % policies.length), ...policies.slice(0, repetition % policies.length)]
      for (const workload of workloads) for (const policy of rotated) {
        if (!processGroups.canStartSample || interrupting) {
          if (interruptCleanup) await interruptCleanup
          throw new Error('benchmark interrupted before next sample')
        }
        const sampleName = `sample-${repetition}-${workload.id}-${policy}`
        const sample = join(scratch, sampleName)
        mkdirSync(sample)
        const outcome = await runOwnedElectron(electron, join(bundleOut, 'main.mjs'), sample, allowlistedEnv({
          CLAUDE_CONFIG_DIR: join(sample, 'config'), CATCODE_STREAMING_BENCHMARK_RUN_DIR: sample,
          CATCODE_STREAMING_BENCHMARK_RENDERER_OUT: rendererOut, CATCODE_STREAMING_BENCHMARK_PRELOAD: join(bundleOut, 'preload.cjs'),
          CATCODE_STREAMING_BENCHMARK_FOOTPRINT: footprint ? '1' : '0',
          CATCODE_STREAMING_BENCHMARK_WORKLOAD: workload.id, CATCODE_STREAMING_BENCHMARK_POLICY: policy,
          CATCODE_STREAMING_BENCHMARK_TRANSCRIPT_MODE: mode, CATCODE_STREAMING_BENCHMARK_PROFILE: profile ? '1' : '0',
        }), manifest.warmupMs + manifest.durationMs + 30_000)
        if (!outcome.ok) throw new Error(`sample failed: ${outcome.error}`)
        const result = JSON.parse(readFileSync(join(sample, 'result.json'), 'utf8'))
        assertStableSources(hashesAfter, sourceHashes(), 'sampling')
        const durable = { repetition, ...result, sourceHashes: hashesAfter }
        if (profile) copyFileSync(join(sample, 'renderer.cpuprofile'), join(durableOut, `${sampleName}.cpuprofile`), 1)
        writeFileSync(join(durableOut, `${sampleName}.json`), `${JSON.stringify(durable)}\n`, { flag: 'wx' })
        await verifyOwnedPidsExited(result.ownedPids)
        process.stdout.write(`${JSON.stringify(durable)}\n`)
      }
    }
  }
} finally {
  if (!preserveScratch && processGroups.activeProcessGroupId === null) rmSync(scratch, { recursive: true, force: true })
  else process.stderr.write(`benchmark scratch retained because process cleanup is unconfirmed: ${scratch}\n`)
}

async function bundle(entry: string, outdir: string, name: string, format: 'esm' | 'cjs', define?: Record<string, string>) {
  const result = await Bun.build({ entrypoints: [entry], outdir, target: 'node', format, external: ['electron'], naming: name, define })
  if (!result.success) throw new Error(result.logs.map(item => item.message).join('\n'))
}
function sourceHashes() {
  const paths = new Set<string>(sourcePaths)
  // Runtime source/styles, including additions and deletions, participate.
  // Generated welcome images, tests and build output are not scored code inputs.
  for (const directory of ['renderer', 'main', 'preload', 'shared']) {
    for (const entry of readdirSync(resolve(appRoot, directory), { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name).slice(appRoot.length + 1)
      if (entry.isFile() && /\.(?:[cm]?[jt]sx?|css|html|json)$/.test(path) &&
        !/(?:^|\/)(?:dist|build|node_modules|generated-welcome-cats)(?:\/|$)/.test(path) &&
        !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path) && !/(?:^|\/)__tests__\//.test(path)) paths.add(path)
    }
  }
  return Object.fromEntries([...paths].sort().map(path => [path, sha256(readFileSync(resolve(appRoot, path))) ]))
}
function assertStableSources(before: Record<string, string>, after: Record<string, string>, phase: string) {
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(path => before[path] !== after[path])
  if (changed.length) throw new Error(`benchmark inputs changed during ${phase}; discard this run: ${changed.slice(0, 20).join(', ')}`)
}
function valueAfter(flag: string) {
  const index = process.argv.indexOf(flag)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
  return value
}
function sha256(value: Uint8Array) { return createHash('sha256').update(value).digest('hex') }
function allowlistedEnv(extra: Record<string, string>) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', LANG: process.env.LANG ?? 'C.UTF-8' }
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR
  return { ...env, ...extra }
}

async function runOwnedElectron(executable: string, main: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
  const child = spawn(executable, [main], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const ownedRootPid = child.pid
  if (!ownedRootPid) return { ok: false, error: 'Electron did not return a pid' }
  processGroups.begin(ownedRootPid)
  let stderr = ''
  let stageBuffer = ''
  child.stderr.on('data', chunk => {
    const value = String(chunk)
    stderr = (stderr + value).slice(-8_192)
    stageBuffer += value
    const lines = stageBuffer.split('\n')
    stageBuffer = lines.pop() ?? ''
    for (const line of lines) if (line.startsWith('[streaming-benchmark] stage=')) process.stderr.write(`${line}\n`)
  })
  const outcome = await new Promise<{ ok: boolean; timedOut?: boolean; error?: string }>(resolvePromise => {
    let settled = false
    const finish = (value: { ok: boolean; timedOut?: boolean; error?: string }) => { if (!settled) { settled = true; clearTimeout(timer); resolvePromise(value) } }
    const timer = setTimeout(() => {
      finish({ ok: false, timedOut: true, error: `Electron process group ${ownedRootPid} timed out` })
    }, timeoutMs)
    child.once('error', error => finish({ ok: false, error: error.message }))
    child.once('exit', (code, signal) => finish(code === 0 ? { ok: true } : { ok: false, error: `pid ${ownedRootPid} exited code=${code} signal=${signal}: ${stderr}` }))
  })
  // This runs before callers read result.json. Missing/malformed output and all
  // later exceptions therefore occur only after the exact owned group is gone.
  try {
    await processGroups.reapActive(outcome.timedOut ? 0 : 5_000)
  } catch (error) {
    preserveScratch = true
    throw error
  }
  if (interrupting) {
    if (interruptCleanup) await interruptCleanup
    return { ok: false, error: 'benchmark interrupted' }
  }
  if (outcome.timedOut) {
    outcome.error = boundedFailureDetail(outcome.error ?? 'Electron timed out', stderr)
  }
  return outcome
}

async function verifyOwnedPidsExited(value: unknown): Promise<void> {
  if (!Array.isArray(value) || value.some(pid => !Number.isSafeInteger(pid) || pid < 1)) throw new Error('fixture did not report exact owned PIDs')
  const pids = value as number[]
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    if (pids.every(pid => !pidAlive(pid))) return
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25))
  }
  const live = pids.filter(pidAlive)
  for (const pid of live) { try { process.kill(pid, 'SIGTERM') } catch {} }
  throw new Error(`owned Electron processes remained after exit: ${live.join(',')}`)
}
function pidAlive(pid: number): boolean { try { process.kill(pid, 0); return true } catch { return false } }
