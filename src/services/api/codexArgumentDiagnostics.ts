// Sample one call at a time from the adapter's existing argument buffer. Offsets
// are UTF-16 code units, independent of network packet and token boundaries.
const WINDOW = 4096
const CHECKPOINT = 32768

export type CodexArgumentStats = {
  max_chars: number
  samples: number
  periodic_samples: number
  shortest_period?: number
  min_distinct_8char_chunks: number
}

// Counts, not a verdict: a large table or a string of spaces can also repeat.
// Never retain argument text, call IDs or hashes in the diagnostic.
export class CodexArgumentDiagnostics {
  private nextSample = 2 * WINDOW
  private stats?: CodexArgumentStats

  constructor(private readonly checkpoint: (stats: CodexArgumentStats) => void) {}

  observe(args: string): void {
    if (this.stats) this.stats.max_chars = Math.max(this.stats.max_chars, args.length)
    // Sample at doubling lengths across the response, not once per call. This
    // also bounds the cost of flattening a growing string of concatenated deltas.
    while (args.length >= this.nextSample) {
      const end = this.nextSample
      this.nextSample *= 2
      const sample = args.slice(end - WINDOW, end)
      const stats = this.stats ??= {
        max_chars: args.length, samples: 0, periodic_samples: 0, min_distinct_8char_chunks: WINDOW / 8,
      }
      stats.samples++
      // Approximate variety even when the repeated payload has small variations.
      const chunks = new Set<string>()
      for (let i = 0; i < WINDOW; i += 8) chunks.add(sample.slice(i, i + 8))
      stats.min_distinct_8char_chunks = Math.min(stats.min_distinct_8char_chunks, chunks.size)
      const period = sample.indexOf(sample.slice(0, WINDOW / 2), 1)
      if (period > 0 && sample.startsWith(sample.slice(0, -period), period)) {
        stats.periodic_samples++
        stats.shortest_period = Math.min(stats.shortest_period ?? period, period)
      }
      if (end === CHECKPOINT) this.checkpoint({ ...stats })
    }
  }

  summary(): CodexArgumentStats | undefined {
    return this.stats
  }
}
