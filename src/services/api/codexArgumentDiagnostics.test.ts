import { expect, spyOn, test } from 'bun:test'
import * as storage from '../../utils/sessionStorage.js'
import { CodexArgumentDiagnostics } from './codexArgumentDiagnostics.js'
import { translateCodexWsStreamToAnthropic } from './codex-fetch-adapter.js'

test('small calls stay silent and separate calls never form a synthetic repeat', () => {
  const stats = new CodexArgumentDiagnostics(() => { throw new Error('unexpected checkpoint') })
  for (let i = 0; i < 40; i++) stats.observe('x'.repeat(4096))
  expect(stats.summary()).toBeUndefined()
  stats.observe(Array.from({ length: 1024 }, (_, i) => String(i).padStart(8, '0')).join(''))
  expect(stats.summary()).toEqual({
    max_chars: 8192, samples: 1, periodic_samples: 0, min_distinct_8char_chunks: 512,
  })
})

test('periodic samples ignore fragment boundaries and keep only numeric facts', () => {
  const args = 'sensitive-value'.repeat(5000)
  for (const step of [args.length, 79]) {
    const checkpoints: unknown[] = []
    const stats = new CodexArgumentDiagnostics(row => checkpoints.push(row))
    for (let end = step; end < args.length; end += step) stats.observe(args.slice(0, end))
    stats.observe(args)
    expect(stats.summary()).toEqual({
      max_chars: args.length, samples: 4, periodic_samples: 4, shortest_period: 15,
      min_distinct_8char_chunks: 15,
    })
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]).toMatchObject({ samples: 3, periodic_samples: 3 })
    expect(JSON.stringify(checkpoints)).not.toContain('sensitive')
  }
})

test.each(['complete', 'disconnect'])('large tool arguments stay observational on %s', async outcome => {
  const checkpoints = spyOn(storage, 'recordCodexArgumentCheckpoint').mockImplementation(() => {})
  const surfaces = spyOn(storage, 'recordCodexStreamSurface').mockImplementation(() => {})
  const args = JSON.stringify({ code: 'secret-'.repeat(10000), description: 'synthetic' })
  const item = { id: 'item', type: 'function_call', name: 'REPL', call_id: 'call_private' }
  async function* events() {
    yield { type: 'response.output_item.added', item, output_index: 0 }
    for (let i = 0; i < args.length; i += 997) {
      yield { type: 'response.function_call_arguments.delta', output_index: 0, delta: args.slice(i, i + 997) }
    }
    if (outcome === 'disconnect') throw new Error('WebSocket error during stream')
    yield { type: 'response.function_call_arguments.done', output_index: 0, arguments: args }
    yield { type: 'response.output_item.done', item: { ...item, arguments: args }, output_index: 0 }
    yield { type: 'response.completed', response: {} }
  }
  try {
    const response = translateCodexWsStreamToAnthropic(events(), 'gpt-6.2-sol')
    if (outcome === 'complete') {
      const sse = await response.text()
      expect(sse).toContain('call_private')
      expect(sse).toContain('content_block_stop')
      expect(sse).toContain('secret-')
    } else {
      await expect(response.text()).rejects.toThrow('not replayed')
    }
    expect(checkpoints).toHaveBeenCalledTimes(1)
    expect(surfaces).toHaveBeenCalledTimes(1)
    expect(surfaces.mock.calls[0]![0]).toMatchObject({
      completed: outcome === 'complete',
      argument_stats: { max_chars: args.length, shortest_period: 7, periodic_samples: 4 },
    })
    expect(JSON.stringify([checkpoints.mock.calls, surfaces.mock.calls])).not.toMatch(/secret|call_private/)
  } finally {
    checkpoints.mockRestore()
    surfaces.mockRestore()
  }
})
