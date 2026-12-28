// Keep the SDK's import condition (including its error class identities)
// even when the engine loads this module synchronously on first use.
export { Client } from '@modelcontextprotocol/sdk/client/index.js'
export { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
export { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
export { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
export { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
export { createFetchWithInit } from '@modelcontextprotocol/sdk/shared/transport.js'
export {
  CallToolResultSchema,
  ElicitRequestSchema,
  ErrorCode,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListRootsRequestSchema,
  ListToolsResultSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js'
export { WebSocketTransport } from '../../utils/mcpWebSocketTransport.js'
export { runElicitationHooks, runElicitationResultHooks } from './elicitationHandler.js'
