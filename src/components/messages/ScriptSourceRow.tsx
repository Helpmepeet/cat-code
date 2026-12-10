import React, { memo } from 'react'
import { Box, Text } from '../../ink.js'

export const SCRIPT_SOURCE_LABEL = 'Script source'
const MAX_SOURCE_CHARS = 4096
const MAX_SOURCE_LINES = 32
const MAX_SCRIPT_CHARS = 128 * 1024

export function getScriptSourcePreview(input: unknown, full = false) {
  const code = input && typeof input === 'object' && 'code' in input
    ? input.code : undefined
  if (typeof code !== 'string' || code.length === 0) return undefined

  let prefix = code.slice(0, full ? MAX_SCRIPT_CHARS : MAX_SOURCE_CHARS)
  // Don't split a UTF-16 surrogate pair at the preview boundary.
  if (prefix.length < code.length && /[\uD800-\uDBFF]$/.test(prefix)) {
    prefix = prefix.slice(0, -1)
  }
  const normalized = prefix.replace(/\r\n?/g, '\n')
  const lines = full ? undefined : normalized.split('\n')
  const truncated = prefix.length < code.length || (lines?.length ?? 0) > MAX_SOURCE_LINES
  const text = (lines ? lines.slice(0, MAX_SOURCE_LINES).join('\n') : normalized)
    .replace(/\t/g, '  ')
    // Display control characters as source, never as terminal commands.
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, char =>
      `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`)
  return { text, truncated }
}

export const ScriptSourceRow = memo(function ScriptSourceRow({ input, expanded, clickable, full = false, canDump = false }: {
  input: unknown
  expanded: boolean
  clickable: boolean
  full?: boolean
  canDump?: boolean
}) {
  const preview = expanded ? getScriptSourcePreview(input, full) : undefined
  return <Box flexDirection="column" marginTop={1}>
    <Text bold>{SCRIPT_SOURCE_LABEL}{clickable && <Text dimColor>
      {expanded ? ' (click to hide)' : ' (click to show)'}
    </Text>}</Text>
    {expanded && <Box flexDirection="column" paddingLeft={2}>
      {preview ? <>
        <Text>{preview.text}</Text>
        {preview.truncated && <Text dimColor>{canDump
          ? 'Script source truncated. Press [ for the full transcript.'
          : 'Script source truncated.'}</Text>}
      </> : <Text dimColor>Script source unavailable.</Text>}
    </Box>}
  </Box>
})
