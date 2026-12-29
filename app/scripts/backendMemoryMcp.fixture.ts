import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const pidPath = process.argv[2]
const marker = process.argv[3]
if (!pidPath || marker === undefined) throw new Error('Fixture PID path and marker are required')

function reply(id: unknown, result: unknown): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

let calls = 0
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(line) as { id?: unknown; method?: string; params?: { name?: string } }
  if (message.id === undefined) continue

  switch (message.method) {
    case 'initialize':
      reply(message.id, {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'memory', version: '1.0.0' },
        capabilities: { tools: {} },
      })
      break
    case 'tools/list':
      writeFileSync(pidPath, String(process.pid))
      reply(message.id, {
        tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
      })
      break
    case 'tools/call':
      if (message.params?.name === 'ping') {
        reply(message.id, { content: [{ type: 'text', text: marker + '-mcp-' + ++calls }] })
        break
      }
      // Fall through to the standard error for unsupported requests.
    default:
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: 'Method not found' },
      }) + '\n')
      break
    case 'ping':
      reply(message.id, {})
      break
  }
}
