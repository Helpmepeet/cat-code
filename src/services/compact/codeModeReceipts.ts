import type { Message, UserMessage } from '../../types/message.js'
import type { Attachment } from '../../utils/attachments.js'
import { isValidRuntimeCellId } from '../../tools/REPLTool/runtime/protocol.js'
import { compactPendingScripts, isPendingScriptEvidence } from '../../tools/REPLTool/codeModeRecoveryEvidence.js'

type Receipt = NonNullable<UserMessage['codeModeReceipt']>
type ReceiptAttachment = Extract<Attachment, { type: 'script_outcomes' }>
const MAX_SCRIPT_RECEIPT_CHARS = 16_384

export function isBoundedCodeModeReceiptAttachment(value: unknown): value is ReceiptAttachment {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'script_outcomes' ||
    !('receipts' in value) || !Array.isArray(value.receipts) || value.receipts.length > MAX_SCRIPT_RECEIPT_CHARS ||
    !('omitted' in value) || typeof value.omitted !== 'number' ||
    !Number.isSafeInteger(value.omitted) || value.omitted < 0) return false

  let chars = 0
  for (const receipt of value.receipts) {
    if (!receipt || !isValidRuntimeCellId(receipt.cellId) ||
      typeof receipt.text !== 'string' || !receipt.text) return false
    chars += receipt.text.length
    if (chars > MAX_SCRIPT_RECEIPT_CHARS) return false
  }
  if ('pending' in value && !isPendingScriptEvidence(value.pending)) return false
  return chars > 0 || value.omitted > 0 || ('pending' in value && Array.isArray(value.pending) && value.pending.length > 0)
}

// Only the host projection crosses compaction. A child audit or a string
// resembling a receipt in selected output cannot supply the projection.
export function compactCodeModeReceipts(source: Message[], preserved: Message[]): ReceiptAttachment[] {
  const missing = new Map<string, Receipt>()
  let priorOmissions = 0
  let preservedOmissions = 0
  const collect = (messages: Message[], keep: boolean) => {
    for (const message of messages) {
      let receipts: Receipt[]
      if (message.type === 'attachment') {
        const previous = message.attachment
        if (!isBoundedCodeModeReceiptAttachment(previous)) continue
        receipts = previous.receipts
        if (keep) preservedOmissions = Math.max(preservedOmissions, previous.omitted)
        else priorOmissions = Math.max(priorOmissions, previous.omitted)
      } else if (message.type === 'user' && !message.isVirtual && message.codeModeReceipt) {
        receipts = [message.codeModeReceipt]
      } else continue
      for (const receipt of receipts) {
        if (keep) {
          if (missing.get(receipt.cellId)?.text === receipt.text) missing.delete(receipt.cellId)
        } else {
          missing.delete(receipt.cellId)
          missing.set(receipt.cellId, receipt)
        }
      }
    }
  }
  collect(source, false)
  collect(preserved, true)
  const receipts: Receipt[] = []
  let chars = 0
  for (const receipt of [...missing.values()].reverse()) {
    if (chars + receipt.text.length > MAX_SCRIPT_RECEIPT_CHARS) break
    receipts.unshift(receipt)
    chars += receipt.text.length
  }
  const omitted = Math.max(0, priorOmissions - preservedOmissions) + missing.size - receipts.length
  const pending = compactPendingScripts(source)
  return receipts.length || omitted || pending.length
    ? [{ type: 'script_outcomes', receipts, omitted, ...(pending.length ? { pending } : {}) }]
    : []
}
