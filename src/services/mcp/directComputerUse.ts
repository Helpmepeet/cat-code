import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { partiallySanitizeUnicode } from '../../utils/sanitization.js'
import { redactSecrets } from '../teamMemorySync/secretScanner.js'

// Quick start v1 for the direct adapter's persistent cua REPL. The runtime
// supplies the full API reference for its installed version.
export function directComputerUseDescription(toolName: string): string | undefined {
  switch (toolName) {
    case 'js':
      return `Inspect and operate macOS apps and browser tabs in a persistent JavaScript session using cua. Prefer a dedicated tool, CLI or API when it can complete the task directly unless the user requests UI interaction.

Use only documented APIs. On the first call or after js_reset, run exactly one of these entry points, optionally assigning its result. Read the returned API reference and state before acting.
- macOS app: let app = await cua.getApp("TextEdit"); Pass the name, bundle ID, or path as a string. On later calls use await app.click(7) with an integer index from the current accessibility tree and await app.getAXState() to refresh it. Refresh stale targets before retrying an action.
- Existing browser tab: let tab = await cua.getTab({ url }, { browser: browserId }); For a known tab ID use cua.getTab(tabId, { browser: browserId }); for a tab mention use cua.getTab({ mention: tabMentionUrl }).
- New in-app tab: let tab = await cua.createBrowserTab("iab", url, { visible: false }); Use visible: true if the user asks to see it. For Chrome or Edge pass "chrome" or "edge" and a short session name such as { sessionName: "🔎 Task" }.
- Inspect availability: await cua.getState(); Selecting a browser with cua.getBrowser({ id: "iab" }) does not open a tab. Use a browser supported by the current connection.

For a required manual step, use the documented takeover API when available and pause until the user returns control.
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

// The runtime's generic retry advice assumes a single, repeatable operation.
function recoveryForModel(error: string): string {
  if (error === 'js execution timed out; kernel reset, rerun your request') {
    return 'JavaScript timed out and the kernel reset. Earlier actions may already have taken effect. Reconnect to the target and verify its state before repeating any action.'
  }
  if (error === 'Sky Computer Use native pipe startup failed') {
    return error + '. Reconnect the computer-use MCP session and check the target before retrying. Avoid restarting the shared service.'
  }
  if (error.startsWith('Computer Use is not active for ')) {
    const hint = error.indexOf(' You first must call `get_app_state`')
    if (hint !== -1) {
      return error.slice(0, hint) + ' Reconnect with `await cua.getApp(path)` using the app path above and inspect the returned state before acting.'
    }
  }
  return error.replace(
    'Re-query the latest state with `get_app_state` before sending more actions.',
    'Call `await target.getAXState()` on the affected app or tab and use fresh element indices before acting again.',
  )
}

export function getDirectComputerUseError(
  blocks: CallToolResult['content'],
  defaultSummary: string,
): { summary: string; modelOutput?: string } {
  const first = blocks[0]
  let error = (first?.type === 'text' && sanitizeErrorText(first.text)) || defaultSummary
  // The broker embeds shared-service restart advice in this primary error.
  if (error.startsWith('Official app-server request timed out: mcpServer/tool/call.')) {
    error = 'The computer-use broker timed out. Earlier actions may already have taken effect. Reconnect and verify the target state before repeating any action.'
  }
  const summary = error.length > MAX_FAILURE_SUMMARY_CHARS
    ? error.slice(0, MAX_FAILURE_SUMMARY_CHARS) + '…'
    : error
  let modelOutput = recoveryForModel(error)
  // A heading alone can also occur in a window readback. Keep only an
  // unambiguous match for the installed runtime's guide, as untrusted text.
  const guides = blocks.slice(1).filter(block => block.type === 'text' &&
    block.text.trimStart().startsWith('## Computer Use\n\nControl native apps and browsers on '))
  if (guides.length === 1 && guides[0]?.type === 'text') {
    modelOutput += '\n\n' + sanitizeErrorText(guides[0].text)
  }
  if (modelOutput.length > MAX_ERROR_OUTPUT_CHARS) {
    modelOutput = modelOutput.slice(0, MAX_ERROR_OUTPUT_CHARS - TRUNCATED.length) + TRUNCATED
  }
  return {
    summary,
    modelOutput: modelOutput === summary ? undefined : modelOutput,
  }
}
