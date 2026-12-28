import { dlopen, ptr } from 'bun:ffi'
import { isProcessDescendant, readProcessParents } from '../../src/utils/processSnapshot.js'

function openLibproc() {
  return dlopen('/usr/lib/libproc.dylib', {
    proc_pid_rusage: { args: ['int', 'int', 'ptr'], returns: 'int' },
  })
}

let lib: ReturnType<typeof openLibproc> | undefined

export async function sampleBackend(roots: readonly number[]): Promise<Array<{
  pid: number
  ppid: number
  footprintBytes: number
  lifetimePeakBytes: number
  rssBytes: number
  startTime: number
}>> {
  if (process.platform !== 'darwin') throw new Error('Backend memory sampling requires macOS')
  if (!roots.length) throw new Error('At least one process root is required')
  const rootSet = new Set(roots)
  const parents = await readProcessParents()
  for (const root of rootSet) {
    if (!Number.isSafeInteger(root) || root <= 1 || root > 2 ** 31 - 1 || !parents.has(root)) {
      throw new Error(`Invalid or absent root process ${root}`)
    }
  }

  lib ??= openLibproc()
  const samples = []
  // macOS sys/resource.h rusage_info_v4 is 296 bytes. Physical footprint
  // includes compressed memory. RSS can count the same executable pages
  // once per process. ri_lifetime_max_phys_footprint is at byte 240.
  const usage = Buffer.alloc(296)
  for (const [pid, ppid] of parents) {
    if (!rootSet.has(pid) && !roots.some(root => isProcessDescendant(pid, root, parents))) continue
    if (lib.symbols.proc_pid_rusage(pid, 4, ptr(usage)) !== 0) {
      if (!rootSet.has(pid)) {
        try { process.kill(pid, 0) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue
        }
      }
      throw new Error(`Cannot measure process ${pid}`)
    }
    samples.push({
      pid,
      ppid,
      rssBytes: Number(usage.readBigUInt64LE(64)),
      footprintBytes: Number(usage.readBigUInt64LE(72)),
      lifetimePeakBytes: Number(usage.readBigUInt64LE(240)),
      startTime: Number(usage.readBigUInt64LE(80)),
    })
  }
  return samples
}
