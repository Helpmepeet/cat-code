import { safeParseJSON } from './json.js'

export function parseCodexFunctionInput(input: string): Record<string, unknown> | null {
  if (input === '') return {}
  const parsed = safeParseJSON(input, false)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null
}
