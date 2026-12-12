export const POLL_TOOL_NAME = 'Poll'

const CACHE_REFRESH_MARGIN_MS = 10_000

export function getPollQuietWaitMs(
  cacheTtl: '1h' | undefined,
  requestStartedAt = performance.now(),
  now = performance.now(),
): number {
  const ttlMs = cacheTtl === '1h' ? 3_600_000 : 300_000
  return Math.max(0, Math.ceil(ttlMs - CACHE_REFRESH_MARGIN_MS - (now - requestStartedAt)))
}
