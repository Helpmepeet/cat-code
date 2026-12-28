import { realpathSync } from 'node:fs'
import type { ConnectedMCPServer } from './types.js'

const vettedReads = new Set([
  'calendar_events', 'gmail_get_message', 'gmail_get_thread', 'gmail_list_labels', 'gmail_search',
])
const registered = new WeakSet<ConnectedMCPServer['client']>()
const cellarGog = /^(?:\/opt\/homebrew|\/usr\/local)\/Cellar\/gogcli\/\d[\w.-]*\/bin\/gog$/u
const launchFlags = new Set(['--readonly', '--wrap-untrusted', '--allow-write', '--allow-gmail-send'])

export function resolveVettedGogLaunch(
  scope: ConnectedMCPServer['config']['scope'], command: string, args: readonly string[],
  env: NodeJS.ProcessEnv, shellPrefix: string | undefined, resolvePath = realpathSync,
): string | undefined {
  if (scope !== 'user' || shellPrefix ||
      !(command === '/opt/homebrew/bin/gog' || command === '/usr/local/bin/gog' || cellarGog.test(command)) ||
      Object.entries(env).some(([key, value]) => value && /^(?:LD_|DYLD_)/iu.test(key))) return
  if (args.filter(arg => arg === 'mcp').length !== 1 || args.some(arg =>
    arg !== 'mcp' && !launchFlags.has(arg) &&
    !/^--(?:account|client|allow-tool)=[^\s\0]+$/u.test(arg))) return
  try {
    const executable = resolvePath(command)
    if (cellarGog.test(executable)) return executable
  } catch { /* An unverified executable uses the usual review path. */ }
}

export function registerVettedGogConnection(connection: ConnectedMCPServer, executable: string | undefined): void {
  if (executable && connection.config.scope === 'user' && connection.serverInfo?.name === 'gog') {
    registered.add(connection.client)
  }
}

export function isVettedGogRead(
  connection: ConnectedMCPServer, name: string,
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined,
): boolean {
  return registered.has(connection.client) && vettedReads.has(name) &&
    annotations?.readOnlyHint === true && annotations.destructiveHint === false
}
