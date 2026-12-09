import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { partiallySanitizeUnicode } from '../../utils/sanitization.js'
import { redactSecrets } from '../teamMemorySync/secretScanner.js'

// Quick start v1 for the direct adapter's persistent cua REPL. The runtime
// supplies the full API reference for its installed version.
export function directComputerUseDescription(toolName: string): string | undefined {
  switch (toolName) {
    case 'js':
      return `Inspect and operate macOS apps and browser tabs in a persistent JavaScript session using cua.

On the first call or after js_reset, run exactly one of these entry points, optionally assigning its result. Read the returned API reference and state before acting.
- macOS app: let app = await cua.getApp("TextEdit"); Pass the name, bundle ID, or path as a string. On later calls use await app.click(7) with an integer index from the current accessibility tree and await app.getAXState() to refresh it. Refresh stale targets before retrying an action.
- Existing browser tab: let tab = await cua.getTab({ url }, { browser: browserId }); For a known tab ID use cua.getTab(tabId, { browser: browserId }); for a tab mention use cua.getTab({ mention: tabMentionUrl }).
- New in-app tab: let tab = await cua.createBrowserTab("iab", url, { visible: false }); Use visible: true if the user asks to see it. For a named browser pass its name directly to createBrowserTab.
- Inspect availability: await cua.getState(); Selecting a browser with cua.getBrowser({ id: "iab" }) does not open a tab. Use a browser supported by the current connection.

Bindings persist across calls. After context compaction use await cua.rewriteDocumentation() in an initialized session to fetch the current API reference again. js_reset clears JavaScript bindings and requires selecting the target again.
Use nodeRepl.write(value) for extra text or await nodeRepl.emitImage(image) for extra images. Entry points already report their own state. If js_complete is available, call it separately after observing the final outcome.`
    case 'js_reset':
      return 'Reset the computer-use JavaScript session and clear its bindings. Select the target again in the next js call to receive the current API reference and target state.'
    case 'js_complete':
      return 'Complete the current computer-use activity after observing the outcome. Provide a short summary of the observed outcome.'
  }
}

const MAX_FAILURE_SUMMARY_CHARS = 1000
const MAX_ERROR_OUTPUT_CHARS = 32 * 1024
const TRUNCATED = '\n\n[Computer-use error details truncated]'

function sanitizeErrorText(text: string): string {
  return redactSecrets(partiallySanitizeUnicode(text)).trim()
}

export function getDirectComputerUseError(
  blocks: CallToolResult['content'],
  defaultSummary: string,
): { summary: string; modelOutput?: string } {
  let summary: string | undefined
  let modelOutput = ''
  for (const block of blocks) {
    // Embedded resources, structured data, and media can contain unrelated UI
    // content. Only text returned as part of the failure belongs in the result.
    if (block.type !== 'text') continue
    const sanitized = sanitizeErrorText(block.text)
    if (!sanitized) continue
    summary ??= sanitized.length > MAX_FAILURE_SUMMARY_CHARS
      ? sanitized.slice(0, MAX_FAILURE_SUMMARY_CHARS) + '…'
      : sanitized
    const separator = modelOutput ? '\n\n' : ''
    const remaining = MAX_ERROR_OUTPUT_CHARS - TRUNCATED.length - modelOutput.length - separator.length
    if (sanitized.length > remaining) {
      if (remaining > 0) modelOutput += separator + sanitized.slice(0, remaining)
      modelOutput += TRUNCATED
      break
    }
    modelOutput += separator + sanitized
  }
  return {
    summary: summary ?? defaultSummary,
    modelOutput: modelOutput === summary ? undefined : modelOutput || undefined,
  }
}
