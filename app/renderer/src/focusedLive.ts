import { deriveToolFamily, type FocusedLiveState, type NestedTranscriptRow } from './transcriptProjector.js'
import type { ToolActivity } from '../../../src/app-runtime/toolActivityContract.js'
import { POLL_TOOL_NAME } from '../../../src/tools/PollTool/constants.js'
import { countWrittenLines } from './toolDiffs.js'
import { isSessionBrowserTool } from './browserToolPresentation.js'

export type FocusedCall = Extract<NestedTranscriptRow, { kind: 'tool-use' }> & { preparing?: true; awaitingApproval?: true; additions?: number; activity?: ToolActivity }

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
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
