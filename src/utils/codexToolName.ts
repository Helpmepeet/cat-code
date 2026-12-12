const PREFIX = 'codex__'
const FLAT_PREFIX = `${PREFIX}flat_`
// Responses Lite may identify an ordinary flat function this way.
export const CODEX_DEFAULT_TOOL_NAMESPACE = 'functions'

/** Use this as Tool.name when registering a native Codex namespace member. */
export function codexNamespacedToolName(namespace: string, name: string): string {
  if (namespace === CODEX_DEFAULT_TOOL_NAMESPACE || !/^[\w-]+$/.test(namespace) || !/^[\w-]+$/.test(name)) {
    throw new Error('Invalid native Codex tool name or namespace')
  }
  return encodeCodexToolName(namespace, name)
}

function encodeCodexToolName(namespace: string, name: string): string {
  // The length makes the separator unambiguous even if either name contains it.
  return `${PREFIX}${namespace.length}_${namespace}_${name}`
}

export function codexToolDispatchName(name: string, namespace: unknown): string {
  if (typeof namespace === 'string' && namespace !== CODEX_DEFAULT_TOOL_NAMESPACE) {
    return encodeCodexToolName(namespace, name)
  }
  // A flat provider call must never be able to address a namespaced tool.
  return name.startsWith(PREFIX) ? FLAT_PREFIX + name : name
}

export function codexToolWireName(dispatchName: string): { name: string; namespace?: string } {
  if (dispatchName.startsWith(FLAT_PREFIX)) {
    return { name: dispatchName.slice(FLAT_PREFIX.length) }
  }
  const match = /^codex__(\d+)_/.exec(dispatchName)
  if (match) {
    const start = match[0].length
    const end = start + Number(match[1])
    if (dispatchName[end] === '_') {
      return { name: dispatchName.slice(end + 1), namespace: dispatchName.slice(start, end) }
    }
  }
  return { name: dispatchName }
}

export function isCodexToolDispatchName(name: string): boolean {
  return name.startsWith(PREFIX)
}

export function isReservedCodexFlatCall(name: string): boolean {
  return name.startsWith(FLAT_PREFIX)
}

export function applyCodexToolIdentity(
  block: { name?: string; codexNamespace?: unknown },
  delta: { codexToolIdentity?: unknown },
): void {
  const identity = delta.codexToolIdentity as { name?: unknown; codexNamespace?: unknown } | undefined
  if (typeof identity?.name !== 'string') return
  block.name = identity.name
  if (identity.codexNamespace === CODEX_DEFAULT_TOOL_NAMESPACE) {
    block.codexNamespace = identity.codexNamespace
  } else {
    delete block.codexNamespace
  }
}
