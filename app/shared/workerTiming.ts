export const WORKER_TIMING_STAGES = ['worker_bootstrap_imports', 'build_metadata', 'build_provenance_git', 'configuration_prepare', 'trust_evaluation', 'relocation_module_load', 'relocation_work'] as const
export type WorkerTimingStage = typeof WORKER_TIMING_STAGES[number]
export type WorkerTiming = { phase: WorkerTimingStage; durationMs: number; outcome: 'completed' | 'failed' }
const PREFIX = 'cat-worker-timing:'

export function parseWorkerTiming(value: unknown): WorkerTiming | null {
  if (!value || typeof value !== 'object') return null
  const timing = value as WorkerTiming
  return Object.keys(timing).sort().join(',') === 'durationMs,outcome,phase' &&
    (WORKER_TIMING_STAGES as readonly unknown[]).includes(timing.phase) &&
    Number.isFinite(timing.durationMs) && timing.durationMs >= 0 && timing.durationMs <= 600_000 &&
    ['completed', 'failed'].includes(timing.outcome) ? timing : null
}

export type WorkerTimingSink = (timing: WorkerTiming) => void

/** Private stderr metadata only. Stdout remains the worker's single result. */
export function parseWorkerTimings(stderr: string): WorkerTiming[] {
  const result: WorkerTiming[] = []
  for (const line of stderr.split('\n')) {
    if (!line.startsWith(PREFIX) || line.length > 256 || result.length >= 12) continue
    try {
      const value = parseWorkerTiming(JSON.parse(line.slice(PREFIX.length)))
      if (value) result.push(value)
    } catch { /* Other stderr is never timing metadata. */ }
  }
  return result
}

function publish(phase: WorkerTimingStage, started: number, outcome: WorkerTiming['outcome'], sink?: WorkerTimingSink): void {
  if (!sink && process.env.CAT_CODE_WORKER_TIMING !== '1') return
  const timing = { phase, durationMs: Math.min(600_000, Math.max(0, performance.now() - started)), outcome }
  try {
    if (sink) sink(timing)
    else process.stderr.write(`${PREFIX}${JSON.stringify(timing)}\n`)
  } catch { /* Observation only. */ }
}
export function workerTimingSync<T>(phase: WorkerTimingStage, work: () => T, sink?: WorkerTimingSink): T {
  const started = performance.now()
  try { const result = work(); publish(phase, started, 'completed', sink); return result }
  catch (error) { publish(phase, started, 'failed', sink); throw error }
}
export async function workerTiming<T>(phase: WorkerTimingStage, work: () => Promise<T>, sink?: WorkerTimingSink): Promise<T> {
  const started = performance.now()
  try { const result = await work(); publish(phase, started, 'completed', sink); return result }
  catch (error) { publish(phase, started, 'failed', sink); throw error }
}
