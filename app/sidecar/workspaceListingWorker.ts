process.env.CLAUDE_CODE_SIMPLE = '1'
import { MAX_WORKSPACE_LISTING_BYTES, parseWorkspaceListingJob } from '../shared/workspaceListingWorker.js'
import { bootstrapWorkerEngine, emitWorkerRecord, runDisposableWorker } from './workerRuntime.js'
import { workerTimingSync, type WorkerTiming } from '../shared/workerTiming.js'
import { readProjectMetadata } from '../main/projectMetadata.js'

async function* requests(): AsyncGenerator<Buffer> {
  let pending = Buffer.alloc(0)
  for await (const chunk of process.stdin) {
    pending = Buffer.concat([pending, chunk])
    let newline: number
    while ((newline = pending.indexOf(0x0a)) !== -1) {
      if (newline > MAX_WORKSPACE_LISTING_BYTES) throw new Error('Workspace listing request too large')
      yield pending.subarray(0, newline)
      pending = pending.subarray(newline + 1)
    }
    if (pending.byteLength > MAX_WORKSPACE_LISTING_BYTES) throw new Error('Workspace listing request too large')
  }
  if (pending.byteLength) throw new Error('Incomplete workspace listing request')
}

async function main(): Promise<void> {
  let observe: typeof import('../../src/utils/config.js').readFreshTrustedWorkspaceRoots | undefined
  for await (const line of requests()) {
    const job = parseWorkspaceListingJob(JSON.parse(line.toString('utf8')))
    if (!job) throw new Error('Invalid workspace listing request')
    const timings: WorkerTiming[] = []
    const timing = (stage: WorkerTiming) => { timings.push(stage) }
    if (!observe) {
      await bootstrapWorkerEngine(timing)
      ;({ readFreshTrustedWorkspaceRoots: observe } = await import('../../src/utils/config.js'))
    }
    const { request: { roots, metadataOffset } } = job
    const read = observe
    const trustedRoots = workerTimingSync('trust_evaluation', () => read(roots), timing)
    const metadata = metadataOffset === undefined ? undefined
      : roots.slice(metadataOffset).filter(root => trustedRoots.includes(root)).slice(0, 8)
        .map(path => ({ path, ...readProjectMetadata(path) }))
    await emitWorkerRecord({ id: job.id, timings, result: { type: 'workspace-list-result', version: 1,
      trustedRoots, ...(metadata === undefined ? {} : { metadata }) } }, MAX_WORKSPACE_LISTING_BYTES, 'workspace listing result')
  }
}
runDisposableWorker('workspace-listing-worker', main)
