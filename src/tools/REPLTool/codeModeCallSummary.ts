/** The desktop recognizes a receipt only when the recorded counts match its calls. */
export function codeModeCallSummary(calls: readonly { status: string }[]): string {
  let completed = 0
  let skipped = 0
  let pending = 0
  for (const call of calls) {
    if (call.status === 'completed') completed++
    else if (call.status === 'skipped') skipped++
    else if (call.status === 'running') pending++
  }
  const failed = calls.length - completed - skipped - pending
  return `${completed} child call${completed === 1 ? '' : 's'} completed; ${failed} failed, blocked, or cancelled.` +
    (skipped ? ` ${skipped} skipped.` : '') +
    (pending ? ` ${pending} still pending.` : '')
}
