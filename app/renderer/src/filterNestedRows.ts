import type { NestedTranscriptRow } from './transcriptProjector.js'

/** Filter rows recursively, preserving the identity of unchanged arrays and rows. */
export function createNestedRowFilter(hidden: (row: NestedTranscriptRow) => boolean) {
  const filteredRows = new WeakMap<NestedTranscriptRow[], NestedTranscriptRow[]>()

  return function filter(rows: NestedTranscriptRow[]): NestedTranscriptRow[] {
    if (rows.length === 0) return rows
    const cached = filteredRows.get(rows)
    if (cached) return cached
    let result: NestedTranscriptRow[] | undefined
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!
      if (hidden(row)) {
        result ??= rows.slice(0, index)
        continue
      }
      const children = row.children.length > 0 ? filter(row.children) : row.children
      if (children !== row.children) {
        result ??= rows.slice(0, index)
        result.push({ ...row, children })
      } else {
        result?.push(row)
      }
    }
    const value = result ?? rows
    filteredRows.set(rows, value)
    return value
  }
}
