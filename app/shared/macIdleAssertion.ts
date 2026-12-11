import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const idleOwnerRow = /^[ \t]+pid (\d+)\(caffeinate\):[ \t]+\[0x[\da-fA-F]+\][ \t]+\d+:[0-5]\d:[0-5]\d[ \t]+PreventUserIdleSystemSleep[ \t]+named:[ \t]+".*"[ \t]*$/

export function ownsMacIdleAssertion(output: string, pid: number): boolean {
  const lines = output.split(/\r?\n/)
  const header = lines.indexOf('Listed by owning process:')
  if (header === -1) return false

  for (const line of lines.slice(header + 1)) {
    // The kernel and idle-sleep preventer sections are not process assertions.
    if (!/^[ \t]/.test(line)) break
    if (idleOwnerRow.exec(line)?.[1] === String(pid)) return true
  }
  return false
}

export async function hasMacIdleAssertion(pid: number, signal: AbortSignal): Promise<boolean> {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid <= 0 || signal.aborted) return false
  try {
    const { stdout } = await execFileAsync('/usr/bin/pmset', ['-g', 'assertions'], {
      encoding: 'utf8', timeout: 1_000, maxBuffer: 256 * 1024, killSignal: 'SIGKILL', signal,
    })
    return !signal.aborted && ownsMacIdleAssertion(stdout, pid)
  } catch {
    // Neither partial output nor an error (which can include other owners) is evidence.
    return false
  }
}
