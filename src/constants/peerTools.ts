import type { Tools } from '../Tool.js'

export const DESKTOP_PEER_TOOLS = new Set([
  'ListPeers',
  'Announce',
  'CreatePeer',
  'SendToPeer',
  'ReadPeer',
])

// A handoff already needs the peer contracts. Change only this request's
// declarations. The execution pool and other sessions retain their defaults.
export function withActivePeerTools(tools: Tools): Tools {
  return tools.map(tool =>
    !tool.isMcp && !tool.mcpInfo && DESKTOP_PEER_TOOLS.has(tool.name)
      ? { ...tool, alwaysLoad: true }
      : tool,
  )
}
