import {
  readScriptShellSavedOutput, verifyScriptShellSavedOutput, type Out as BashOutput,
} from '../BashTool/BashTool.js'
import { getScriptShellOutcome, type ScriptShellOutcome } from '../BashTool/shellOutcome.js'
import type { CodeModeCall } from './codeModeDispatch.js'
import type { ShellHelper } from './codeModeShell.js'
import { boundRuntimeError, HELPER_TEXT_BYTES, type JsonValue } from './runtime/protocol.js'

/** A native result can have a short display receipt, a longer authorized
 * capture, or both. Never put a full private reader payload in the transcript.
 * The object identity comes from the executor, after the child hooks finish. */
export async function projectShellResult(
  call: CodeModeCall, helper: ShellHelper, receipt: Record<string, JsonValue>,
  output: BashOutput | undefined, failure: ScriptShellOutcome | undefined,
  withheld: boolean, signal: AbortSignal,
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
  let fullText: string | undefined
  let saved: CodeModeCall['savedOutput']
  if (output?.persistedOutputComplete) {
    saved = await verifyScriptShellSavedOutput(output)
    if (saved && helper.readFull && saved.bytes <= HELPER_TEXT_BYTES) {
      const full = await readScriptShellSavedOutput(output, HELPER_TEXT_BYTES)
      if (full && Buffer.byteLength(JSON.stringify(full.text)) <= HELPER_TEXT_BYTES) fullText = full.text
      if (!full) saved = await verifyScriptShellSavedOutput(output)
    }
    if (signal.aborted) return unavailable('The shell command was interrupted before text could be delivered.')
    if (!saved) return unavailable('Bash could not verify that the saved shell output is still available.')
    call.savedOutput = saved
  }

  const { stdout, stderr, exitCode, note, running, truncated } = outcome
  const evidence = {
    exitCode, ...(note ? { note } : {}), ...(running ? { running } : {}),
    truncated, whole: !running && (!truncated || fullText !== undefined),
  }
  if (helper.dollar) {
    const notice = !truncated || running || fullText !== undefined ? undefined
      : !saved ? outcome.truncationReason ?? 'Only part of the shell output was captured.'
      : helper.readFull ? 'Shell reader returned a preview. Read the saved file in ranges for the remaining output.'
      : undefined
    return {
      receipt, notice,
      guest: {
        ...evidence, stdout, stderr,
        ...(saved ? { file: saved.path, bytes: saved.bytes } : {}),
        ...(fullText !== undefined ? { fullText } : {}),
      },
    }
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
  if (!output || receipt.dataComplete !== true || typeof output.stdout !== 'string') {
    return unavailable(output?.outputIncompleteReason ?? 'Bash could not deliver complete shell text.')
  }
  return { receipt, guest: { ...receipt, ...evidence } }
}
