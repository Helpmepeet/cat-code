import { describe, expect, test } from 'bun:test'
import { sampleBackend } from './backendMemorySample.js'

describe.skipIf(process.platform !== 'darwin')('backend memory sampling', () => {
  test('samples the current process', async () => {
    const samples = await sampleBackend([process.pid])
    const own = samples.find(sample => sample.pid === process.pid)
    expect(own?.ppid).toBe(process.ppid)
    expect(own?.rssBytes).toBeGreaterThan(0)
    expect(own?.footprintBytes).toBeGreaterThan(0)
    expect(own?.lifetimePeakBytes).toBeGreaterThan(0)
    expect(own?.startTime).toBeGreaterThan(0)
  })

  test('rejects a missing root', async () => {
    await expect(sampleBackend([2 ** 31 - 1])).rejects.toThrow('Invalid or absent root process')
  })

  test('includes descendants once even with overlapping and repeated roots', async () => {
    const child = Bun.spawn(['/bin/cat'], { stdin: 'pipe', stdout: 'ignore' })
    try {
      const descendants = await sampleBackend([process.pid])
      expect(descendants.some(sample => sample.pid === child.pid)).toBe(true)
      const samples = await sampleBackend([process.pid, child.pid, process.pid])
      expect(samples.filter(sample => sample.pid === process.pid)).toHaveLength(1)
      expect(samples.filter(sample => sample.pid === child.pid)).toEqual([
        expect.objectContaining({ pid: child.pid, ppid: process.pid }),
      ])
      expect(new Set(samples.map(sample => sample.pid)).size).toBe(samples.length)
    } finally {
      child.stdin.end()
      await child.exited
    }
  })
})
