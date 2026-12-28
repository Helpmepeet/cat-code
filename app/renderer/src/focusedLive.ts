import { deriveToolFamily, type FocusedLiveState, type NestedTranscriptRow } from './transcriptProjector.js'
import type { ToolActivity } from '../../../src/app-runtime/toolActivityContract.js'
import { POLL_TOOL_NAME } from '../../../src/tools/PollTool/constants.js'
import { codeModeForRow } from './codeMode.js'
import { countWrittenLines } from './toolDiffs.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'

export type FocusedCall = Extract<NestedTranscriptRow, { kind: 'tool-use' }> & { preparing?: true; awaitingApproval?: true; additions?: number; activity?: ToolActivity; scriptOutput?: ToolActivity }

/** Read only transient activity for the live command. Attaching stdout to a
 * transcript row would rebuild the whole Script subtree on every update. */
export function scriptOutputActivity(row: FocusedCall, state: FocusedLiveState | null): ToolActivity | undefined {
  if (!state || row.toolName !== 'REPL' || row.status !== 'pending') return
  const receipt = codeModeForRow(row)
  if (receipt && receipt.status !== 'running') return
  for (let i = row.children.length - 1; i >= 0; i--) {
    const child = row.children[i]!
    if (child.kind !== 'tool-use' || child.status !== 'pending' || child.toolName !== 'Bash' ||
        child.sessionId !== row.sessionId || child.codeMode?.cellId !== row.toolUseId ||
        (receipt && child.codeMode.generation !== receipt.generation)) continue
    const activity = state.activities[child.toolUseId]
    if (activity?.phase === 'executing' && activity.output !== undefined) return activity
  }
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
}
export function rollingCalls(calls: readonly FocusedCall[]): FocusedCall[] {
  // A call waiting on the user's approval is never the one left out.
  const rank = (c: FocusedCall) => c.status === 'pending' && (c.activity || c.scriptOutput || c.awaitingApproval) ? 0 : c.preparing ? 1 : c.status !== 'pending' ? 2 : 3
  const active = calls.filter(call => rank(call) === 0).length
  const picked = calls.map((call, index) => ({ call, index })).sort((a, b) => rank(a.call) - rank(b.call) || (rank(a.call) === 2 ? b.index - a.index : a.index - b.index)).slice(0, Math.max(3, active))
  return picked.sort((a, b) => a.index - b.index).map(item => item.call)
}

/** Read incomplete JSON strings without inventing a stored tool-use row. */
function partialField(json: string, field: string): string {
  const found = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)`).exec(json)?.[1] ?? ''
  try { return JSON.parse(`"${found.replace(/\\$/, '')}"`) as string } catch { return found }
}
export function preparingCalls(state: FocusedLiveState | null, sessionId: string): FocusedCall[] {
  return Object.values(state?.preparing ?? {}).filter(tool => tool.toolName !== POLL_TOOL_NAME).map(tool => {
    const input = Object.fromEntries(['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'code', 'prompt', 'notebook_path', 'to', 'agentId', 'skill'].map(key => [key, partialField(tool.json, key)]))
    if (isSessionBrowserTool(tool.toolName)) {
      for (const field of ['action', 'target', 'key']) input[field] = partialField(tool.json, field)
    }
    const patch = tool.json.startsWith('***') ? tool.json : partialField(tool.json, 'patch') || partialField(tool.json, 'input')
    const file = partialField(tool.json, 'file_path') || partialField(tool.json, 'path') || /\*\*\* (?:Update|Add|Delete) File: ([^\n]+)/.exec(patch)?.[1] || ''
    const added = partialField(tool.json, 'new_string') || partialField(tool.json, 'content')
    const toolFamily = deriveToolFamily(tool.toolName)
    const additions = patch ? patch.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).length
      : toolFamily === 'write' ? countWrittenLines(added) : added ? added.split('\n').length : 0
    return { kind: 'tool-use', id: `preparing:${tool.toolUseId}`, sessionId, frameId: tool.messageId, messageId: tool.messageId,
      blockIndex: tool.blockIndex, parentToolUseId: null, toolUseId: tool.toolUseId, toolName: tool.toolName, toolFamily,
      input: { ...input, file_path: file }, status: 'pending', result: null, agentCompletion: null, children: [], preparing: true,
      additions }
  })
}
