import { randomUUID } from 'node:crypto'
import { z } from 'zod/v4'
import type { ToolUseContext } from '../../Tool.js'
import type { UserMessage } from '../../types/message.js'
import type { PDFPageFailure } from '../../utils/pdf.js'
import { createAttachmentMessage, type Attachment } from '../../utils/attachments.js'
import { executePostToolHooks, type HookExecutionMessage } from '../../utils/hooks.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { getToolResultPath } from '../../utils/toolResultStorage.js'
import { REPL_TOOL_NAME } from './constants.js'
import { boundRuntimeError, DEFAULT_LIMITS, helperTransferLimit, type JsonValue } from './runtime/protocol.js'
import { codeModeSelectionBudget, OUTPUT_FIELD_CHARS, previewCodeModeOutput, type CodeModeOutputDelivery } from './codeModeReceipt.js'

export type { HookExecutionMessage } from '../../utils/hooks.js'

type OutputSelection = {
  result?: JsonValue
  stdout: string
  stderr?: string
  error?: string
  toolsUsed: string[]
  orderedOutput?: string
  cancelled?: boolean
  media?: readonly UserMessage[]
  imagePagesFailed?: readonly PDFPageFailure[]
  mediaOmitted?: { image: number; document: number }
}

const outputReplacement = lazySchema(() => z.object({
  code: z.string(),
  result: z.json().optional(),
  stdout: z.string(),
  stderr: z.string(),
  error: z.string().optional(),
  images: z.unknown().optional(),
  documents: z.unknown().optional(),
  imagePagesFailed: z.unknown().optional(),
  uncutOutputNote: z.unknown().optional(),
}))

const selectionFields = ['result', 'stdout', 'stderr'] as const
const textFields = [...selectionFields, 'error'] as const
type TextField = typeof textFields[number]
type OutputText = Record<TextField, string | undefined>
const MAX_REPLACEMENT_CHARS = 256 * 1024
const MAX_LARGE_REPLACEMENT_BYTES = helperTransferLimit(DEFAULT_LIMITS)

function resultText(value: JsonValue | undefined): string | undefined {
  return value === undefined || value === null ? undefined
    : typeof value === 'string' ? value : JSON.stringify(value)
}

function previewSelection(text: OutputText, result: JsonValue | undefined): string | undefined {
  const stdout = text.stdout ?? ''
  const stderr = text.stderr ?? ''
  const original = text.result ?? ''
  const budget = codeModeSelectionBudget()
  const full = [stdout, original, stderr].filter(Boolean).join('\n')
  if (full.length <= Math.min(OUTPUT_FIELD_CHARS, budget)) return undefined

  // Budget the fields together before review. Several medium properties can
  // exceed the aggregate limit even if none needs an individual preview.
  const entries = result && typeof result === 'object' && !Array.isArray(result)
    ? Object.entries(result).map(([key, value]) => ({ key, value, text: resultText(value) ?? 'null' }))
    : undefined
  const weight = (value: string) => Math.min(value.length, OUTPUT_FIELD_CHARS)
  const combined = weight(stdout) + weight(stderr) +
    (entries?.reduce((total, field) => total + weight(field.text), 0) ?? weight(original))
  const scale = budget / Math.max(combined, 1)
  const clip = (value: string, label: string) => {
    // Keep small values intact and make room for each omission marker.
    const limit = scale >= 1 ? OUTPUT_FIELD_CHARS : Math.max(512, Math.floor(weight(value) * scale) - 128)
    return previewCodeModeOutput(value, label, limit)
  }
  const resultPreview = entries
    ? JSON.stringify(Object.fromEntries(entries.map(field => {
      const clipped = clip(field.text, 'Result field')
      return [field.key, clipped === field.text ? field.value : clipped]
    })))
    : clip(original, 'Result')
  const preview = [clip(stdout, 'Log'), resultPreview, clip(stderr, 'Stderr')].filter(Boolean).join('\n')
  // Keys, JSON escaping and many tiny fields can exceed the remaining space.
  if (preview === full && preview.length <= budget) return undefined
  return previewCodeModeOutput(preview, 'Combined selection', budget)
}

export async function reviewCodeModeOutput(
  input: { code: string; description: string; run_in_background?: boolean },
  cellId: string,
  context: ToolUseContext,
  selection: OutputSelection,
): Promise<{
  selected: string
  error?: string
  messages: HookExecutionMessage[]
  stopped: boolean
  replaced: boolean
  media: readonly UserMessage[]
  imagePagesFailed: readonly PDFPageFailure[]
  mediaNotices: string[]
  delivery: CodeModeOutputDelivery
}> {
  const ownerSignal = context.abortController.signal
  // An already-cancelled execution still has a terminal outcome. A fresh
  // timeout bounds that review while a stop during a normal review aborts it.
  const settledCancellation = selection.cancelled && ownerSignal.aborted
  const signal = settledCancellation ? AbortSignal.timeout(5000) : ownerSignal
  const original: OutputText = {
    result: resultText(selection.result),
    stdout: selection.stdout,
    stderr: selection.stderr ?? '',
    error: selection.error,
  }
  const artifactId = `uncut-${randomUUID()}`
  const originalPreview = previewSelection(original, selection.result)
  // The hook sees the full selection in its input. Keep the note prospective
  // until this hook and any detached poll gate have authorized the saved bytes.
  const artifactPath = originalPreview === undefined ? undefined : getToolResultPath(artifactId, false)
  const uncutOutputNote = artifactPath === undefined ? undefined : `Part of this output was cut. The uncut text is saved to: ${artifactPath}`
  const media = selection.media ?? []
  const mediaBlocks = media.flatMap(message => typeof message.message.content === 'string' ? [] : message.message.content)
  const images = mediaBlocks.filter(block => block.type === 'image')
  const documents = mediaBlocks.filter(block => block.type === 'document')
  const response = {
    code: input.code,
    ...(selection.result !== undefined ? { result: selection.result } : {}),
    stdout: original.stdout,
    stderr: original.stderr,
    ...(original.error !== undefined ? { error: original.error } : {}),
    toolsUsed: selection.toolsUsed,
    ...(uncutOutputNote !== undefined && { uncutOutputNote }),
    ...(images.length ? { images } : {}),
    ...(documents.length ? { documents } : {}),
    ...(selection.mediaOmitted?.image && { imagesOmitted: selection.mediaOmitted.image }),
    ...(selection.mediaOmitted?.document && { documentsOmitted: selection.mediaOmitted.document }),
    ...(selection.imagePagesFailed?.length ? { imagePagesFailed: selection.imagePagesFailed } : {}),
  }
  const hookName = `PostToolUse:${REPL_TOOL_NAME}`
  const hookEvent = 'PostToolUse' as const
  const messages: HookExecutionMessage[] = []
  const replacements = new Map<TextField, string | undefined>()
  let replaced = false
  let stopped = false
  let blocked = false
  let hookFailed = false
  let removeImages = false
  let removeDocuments = false
  let removePageErrors = false
  let allowUncut = true
  let effectiveResult = selection.result
  try {
    for await (const outcome of executePostToolHooks(
      REPL_TOOL_NAME, cellId, input, response, context, context.getAppState().toolPermissionContext.mode,
      signal,
    )) {
      stopped ||= outcome.preventContinuation === true
      blocked ||= outcome.blockingError !== undefined
      const message = outcome.message
      if (message?.type === 'attachment') {
        const type = (message.attachment as Attachment).type
        hookFailed ||= type === 'hook_non_blocking_error' || type === 'hook_error_during_execution' || type === 'hook_cancelled'
      }
      if (!('updatedToolOutput' in outcome)) continue
      const replacement = outputReplacement().safeParse(outcome.updatedToolOutput)
      if (!replacement.success) {
        hookFailed = true
        continue
      }
      const { result, stdout, stderr, error } = replacement.data
      const replacementText = resultText(result)
      replaced = true
      allowUncut &&= uncutOutputNote !== undefined && replacement.data.uncutOutputNote === uncutOutputNote
      removeImages ||= Array.isArray(replacement.data.images) && replacement.data.images.length === 0
      removeDocuments ||= Array.isArray(replacement.data.documents) && replacement.data.documents.length === 0
      removePageErrors ||= Array.isArray(replacement.data.imagePagesFailed) && replacement.data.imagePagesFailed.length === 0
      const updated: OutputText = {
        result: replacementText,
        stdout,
        stderr,
        error: original.error === undefined ? undefined : error,
      }
      for (const field of textFields) {
        const value = updated[field]
        if (value === original[field]) continue
        // A hook can edit an already-large selection within the implicit
        // transport budget. A partial edit cannot be persisted as uncut.
        const oversized = field !== 'error' && value !== undefined && value.length > MAX_REPLACEMENT_CHARS &&
          (Buffer.byteLength(original[field] ?? '') <= MAX_REPLACEMENT_CHARS ||
            Buffer.byteLength(value) > MAX_LARGE_REPLACEMENT_BYTES)
        if (oversized) {
          hookFailed = true
          allowUncut = false
          replacements.set(field, undefined)
          if (field === 'result') effectiveResult = undefined
          continue
        }
        // Hooks run in parallel against the original response. An unchanged
        // copy must not undo redaction, and conflicting edits withhold the field.
        if (replacements.has(field) && replacements.get(field) !== updated[field]) {
          replacements.set(field, undefined)
          if (field === 'result') effectiveResult = undefined
        } else {
          replacements.set(field, updated[field])
          if (field === 'result') effectiveResult = result
        }
      }
    }
  } catch {
    hookFailed = true
  }
  // Hook stdout, reasons, or context may repeat unredacted cell content.
  // Publish hook status without forwarding those parallel output channels.
  if (hookFailed && !signal.aborted) messages.push(createAttachmentMessage({
    type: 'hook_non_blocking_error', hookName, hookEvent, toolUseID: cellId,
    stdout: '', stderr: 'Script output hook failed or returned an invalid replacement.', exitCode: 1,
  }))
  if (blocked) messages.push(createAttachmentMessage({
    type: 'hook_blocking_error', hookName, hookEvent, toolUseID: cellId,
    blockingError: { command: hookName, blockingError: 'Script output hook reported a block.' },
  }))
  if (stopped) messages.push(createAttachmentMessage({
    type: 'hook_stopped_continuation', hookName, hookEvent, toolUseID: cellId,
    message: 'Script output hook stopped continuation.',
  }))
  stopped ||= signal.aborted
  const text = (field: TextField) => {
    const value = replacements.has(field) ? replacements.get(field) : original[field]
    return allowUncut || !artifactPath || value === undefined ? value
      : value.replaceAll(artifactPath, '[uncut output withheld]')
          .replaceAll(JSON.stringify(artifactPath).slice(1, -1), '[uncut output withheld]')
  }
  const error = stopped ? undefined : text('error')
  const selected = stopped || selection.cancelled ? ''
    : !selectionFields.some(field => replacements.has(field)) && selection.orderedOutput !== undefined
    ? selection.orderedOutput
    : [text('stdout'), text('result'), text('stderr')].filter(Boolean).join('\n')
  const effectiveMedia = stopped || selection.cancelled ? []
    : removeImages || removeDocuments ? media.flatMap(message => {
      const { content } = message.message
      if (!Array.isArray(content)) return []
      const retained = content.filter(block => !(removeImages && block.type === 'image') &&
        !(removeDocuments && block.type === 'document'))
      if (!retained.some(block => block.type === 'image' || block.type === 'document')) return []
      return [{ ...message, message: { ...message.message, content: retained } }]
    }) : media
  const result = text('result')
  const preview = stopped || selection.cancelled ? undefined
    : !selectionFields.some(field => replacements.has(field)) ? originalPreview
    : previewSelection({
      result, stdout: text('stdout'), stderr: text('stderr'), error,
    }, result === resultText(effectiveResult) ? effectiveResult : undefined)
  const omitted = selection.mediaOmitted
  const mediaNotices: string[] = []
  if (omitted && !stopped && !selection.cancelled) {
    if (omitted.image && !removeImages) mediaNotices.push(
      `${omitted.image} image${omitted.image === 1 ? '' : 's'} omitted. Request up to 8 images per Script.`)
    if (omitted.document && !removeDocuments) mediaNotices.push(
      `${omitted.document} PDF${omitted.document === 1 ? '' : 's'} omitted. Request up to 4 PDFs per Script.`)
  }
  return {
    selected, mediaNotices, error: error === undefined ? undefined : boundRuntimeError(error), messages, stopped, replaced,
    imagePagesFailed: stopped || selection.cancelled || removePageErrors ? [] : selection.imagePagesFailed ?? [],
    media: effectiveMedia, delivery: { preview, allowUncut, artifactId },
  }
}
