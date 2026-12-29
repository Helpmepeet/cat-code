import { randomUUID } from 'node:crypto'
import type { Out as BashOutput } from '../BashTool/BashTool.js'
import { getScriptShellOutcome, type ScriptShellOutcome } from '../BashTool/shellOutcome.js'
import { inspectShellSpill, readShellSpillRange, verifyShellSpill, type ShellSpill } from '../BashTool/shellSpill.js'
import type { CodeModeCall } from './codeModeDispatch.js'
import type { ShellHelper } from './codeModeShell.js'
import { boundRuntimeError, MAX_SHELL_FULL_TEXT_BYTES, MAX_SHELL_RANGE_BYTES, RuntimeRequestError,
  SHELL_TEXT_PREVIEW, shellTextReaders, type JsonValue } from './runtime/protocol.js'

// Bound both the readable captures and the permission snapshots kept for them.
// The tool-result store owns the saved files independently of these readers.
const MAX_RETAINED_SHELL_BYTES = 16 * MAX_SHELL_FULL_TEXT_BYTES
const MAX_RETAINED_SHELL_SPILLS = 256

export class ShellSpillStore {
  private readonly captures = new Map<string, {
    spill: ShellSpill
    savedBytes: number
    stillAuthorized: () => boolean
    cellId: string
    reviewed: boolean
  }>()
  private retainedBytes = 0

  remember(spill: ShellSpill, savedBytes: number, stillAuthorized: () => boolean, cellId: string): string {
    for (const oldest of this.captures.keys()) {
      if (this.captures.size < MAX_RETAINED_SHELL_SPILLS &&
          this.retainedBytes + savedBytes <= MAX_RETAINED_SHELL_BYTES) break
      this.forget(oldest)
    }
    const token = randomUUID()
    this.captures.set(token, { spill, savedBytes, stillAuthorized, cellId, reviewed: false })
    this.retainedBytes += savedBytes
    return token
  }

  private forget(token: string): void {
    const capture = this.captures.get(token)
    if (!capture) return
    this.captures.delete(token)
    this.retainedBytes -= capture.savedBytes
  }

  clear(): void {
    this.captures.clear()
    this.retainedBytes = 0
  }

  allowReuse(cellId: string): void {
    for (const capture of this.captures.values()) {
      if (capture.cellId === cellId) capture.reviewed = true
    }
  }

  forgetCell(cellId: string): void {
    for (const [token, capture] of this.captures) {
      if (capture.cellId === cellId) this.forget(token)
    }
  }

  async readRange(payload: Record<string, JsonValue>, cellId: string, signal: AbortSignal, stillCurrent: () => boolean): Promise<JsonValue> {
    const { token, offset = 0, maxBytes = MAX_SHELL_RANGE_BYTES } = payload
    // A promise reader attached after dispatch can request the same eager
    // text as .text() attached at launch. Public readRange stays chunked.
    const full = payload.full === true
    const maximum = full ? MAX_SHELL_FULL_TEXT_BYTES : MAX_SHELL_RANGE_BYTES
    if (typeof token !== 'string' || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 ||
        typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > maximum) {
      throw new RuntimeRequestError(`Use a nonnegative byte offset and a range size between 4 and ${MAX_SHELL_RANGE_BYTES} bytes.`)
    }
    const capture = this.captures.get(token)
    const authorized = () => {
      if (!capture || this.captures.get(token) !== capture) return false
      if (!capture.stillAuthorized()) {
        this.forget(token)
        return false
      }
      return !signal.aborted && stillCurrent()
    }
    if (!capture || !authorized()) throw new RuntimeRequestError('This saved shell output is no longer available to Script.')
    if (!capture.reviewed && capture.cellId !== cellId) {
      throw new RuntimeRequestError('This shell output belongs to a running Script. Wait for its output review before reading saved ranges.')
    }
    if (full && (offset !== 0 || maxBytes !== capture.savedBytes || !capture.spill.complete)) {
      throw new RuntimeRequestError('The complete saved shell text is unavailable.')
    }
    if (offset > capture.savedBytes) throw new RuntimeRequestError('The byte offset exceeds the saved shell output.')
    if (full) {
      const reply = { nextOffset: capture.savedBytes }
      shellTextReaders.set(reply, {
        key: 'text', bytes: capture.savedBytes,
        read: transferSignal => readFullSpill(capture.spill, capture.savedBytes, transferSignal, authorized),
      })
      return reply
    }
    const result = await readShellSpillRange(capture.spill, capture.savedBytes, offset, maxBytes, signal)
    if (!authorized()) throw new RuntimeRequestError('This saved shell output is no longer available to Script.')
    if (!result) throw new RuntimeRequestError('The saved shell output changed, or the byte offset splits a UTF-8 character.')
    return result
  }
}

async function readFullSpill(
  spill: ShellSpill, bytes: number, signal: AbortSignal, authorized: () => boolean,
): Promise<string> {
  const unavailable = 'This saved shell output is no longer available to Script.'
  if (!authorized()) throw new RuntimeRequestError(unavailable)
  const full = await readShellSpillRange(spill, bytes, 0, bytes, signal)
  if (!authorized()) throw new RuntimeRequestError(unavailable)
  if (!full || full.nextOffset !== bytes) throw new RuntimeRequestError('The saved shell output changed while reading complete text.')
  return full.text
}

/** A native result can have a short display receipt, a longer authorized
 * capture, or both. Never put a full private reader payload in the transcript.
 * The object identity comes from the executor, after the child hooks finish. */
export async function projectShellResult(
  call: CodeModeCall, helper: ShellHelper, receipt: Record<string, JsonValue>,
  output: BashOutput | undefined, failure: ScriptShellOutcome | undefined,
  withheld: boolean, signal: AbortSignal,
  shellSpills?: ShellSpillStore, stillAuthorized?: () => boolean, cellId?: string,
): Promise<{ receipt: JsonValue; guest: JsonValue; notice?: string }> {
  const outcome = failure ?? getScriptShellOutcome(output)
  const unavailable = (reason: string, extra: Record<string, JsonValue> = {}) => {
    call.error = boundRuntimeError(reason)
    const safe = { isError: true, contentComplete: false, dataComplete: false, content: call.error, textUnavailable: call.error }
    return {
      receipt: safe,
      guest: helper.dollar ? {
        exitCode: null, stdout: '', stderr: call.error, error: call.error,
        truncated: true, whole: false, ...extra,
      } : { ...safe, ...extra },
    }
  }
  if (withheld) return unavailable('Shell output was withheld by a tool hook.', { withheld: true })
  if (signal.aborted || outcome?.interrupted || output?.interrupted) {
    return unavailable(call.error ?? 'Request interrupted before shell text could be delivered.')
  }
  if (!outcome) {
    if (receipt.isError === true && !helper.dollar) {
      return { receipt, guest: { ...receipt, textUnavailable: call.error ?? 'Bash failed.' } }
    }
    return unavailable(call.error ?? output?.outputIncompleteReason ?? 'Bash could not deliver complete shell text.')
  }
  let fullBytes: number | undefined
  let saved: CodeModeCall['savedOutput']
  const spill = outcome.spill
  if (!helper.dollar && output?.persistedOutputComplete) {
    const verified = spill?.complete && await verifyShellSpill(spill)
    if (signal.aborted) return unavailable('The shell command was interrupted before text could be delivered.')
    if (!verified || !spill) return unavailable('Bash could not verify that the saved shell output is still available.')
    saved = { path: spill.path, bytes: Number(spill.stat.size) }
  }

  const { stdout, stderr, exitCode, note, running, truncated } = outcome
  let rangeEvidence: Record<string, JsonValue> | undefined
  if (helper.dollar && !running && spill) {
    if (!stillAuthorized?.()) return unavailable('Bash permission changed before shell text could be delivered.')
    const savedBytes = await inspectShellSpill(spill, signal)
    if (signal.aborted) return unavailable('The shell command was interrupted before text could be delivered.')
    if (!await verifyShellSpill(spill)) return unavailable('Bash could not verify that the saved shell output is still available.')
    if (savedBytes !== undefined) {
      const bytes = Number(spill.stat.size)
      if (spill.complete && helper.readFull && savedBytes <= MAX_SHELL_FULL_TEXT_BYTES) fullBytes = savedBytes
      if (signal.aborted || !stillAuthorized()) return unavailable('Bash permission changed before shell text could be delivered.')
      if (spill.complete) saved = { path: spill.path, bytes }
      rangeEvidence = {
        file: spill.path, bytes, savedBytes, spillComplete: spill.complete,
        ...(shellSpills && cellId ? { spillToken: shellSpills.remember(spill, savedBytes, stillAuthorized, cellId) } : {}),
      }
    }
  }
  if (saved) call.savedOutput = saved
  const evidence = {
    exitCode, ...(note ? { note } : {}), ...(running ? { running } : {}),
    truncated, whole: !running && !truncated,
  }
  if (helper.dollar) {
    const notice = !truncated || running || fullBytes !== undefined ? undefined
      : !rangeEvidence && spill ? 'The saved shell output could not be delivered as verified text.'
      : !rangeEvidence ? outcome.truncationReason ?? 'Only part of the shell output was captured.'
      : helper.readFull && rangeEvidence ? SHELL_TEXT_PREVIEW
      : spill?.complete === false ? outcome.truncationReason : undefined
    const guest = {
      ...evidence, stdout, stderr,
      ...(rangeEvidence ?? (saved ? { file: saved.path, bytes: saved.bytes } : {})),
    }
    if (fullBytes !== undefined && spill && stillAuthorized) {
      const bytes = fullBytes
      shellTextReaders.set(guest, {
        key: 'fullText', bytes,
        read: transferSignal => readFullSpill(spill, bytes, transferSignal, () => !signal.aborted && stillAuthorized()),
      })
    }
    return { receipt, notice, guest }
  }

  // sh is the original receipt API. Preserve its non-throwing await, exact
  // inline .text(), and verified saved-output references.
  if (running) {
    return unavailable(`Bash is still running with task ID ${running.taskId}.`, {
      ...evidence, data: { backgroundTaskId: running.taskId },
    })
  }
  if (saved) {
    const { data: _data, ...rest } = receipt
    const reason = output?.outputIncompleteReason ?? 'Shell text is unavailable inline.'
    const result = {
      ...rest, contentComplete: false, dataComplete: false, isError: false, savedOutput: saved,
      textUnavailable: `${reason} Output saved to ${saved.path} (${saved.bytes} bytes).`,
    }
    return { receipt: result, guest: { ...result, ...evidence } }
  }
  if (failure) {
    const result = { ...receipt, textUnavailable: call.error ?? 'Bash failed.' }
    return { receipt: result, guest: { ...result, ...evidence, stdout, stderr } }
  }
  if (output?.isImage) {
    const result = { ...receipt, textUnavailable: 'Bash returned an image. Text is unavailable.' }
    return { receipt: result, guest: { ...result, ...evidence, stdout, stderr } }
  }
  if (!output || receipt.dataComplete !== true || typeof output.stdout !== 'string') {
    return unavailable(output?.outputIncompleteReason ?? 'Bash could not deliver complete shell text.')
  }
  return { receipt, guest: { ...receipt, ...evidence } }
}
