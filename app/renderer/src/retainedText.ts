import { compress, uncompress } from 'snappyjs'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class RetainedText {
  private value: string | Uint8Array
  private decoded?: WeakRef<{ text: string }>

  constructor(text: string) {
    this.value = text
  }

  read(): string {
    if (typeof this.value === 'string') return this.value
    const cached = this.decoded?.deref()
    if (cached) return cached.text

    const text = decoder.decode(uncompress(this.value))
    this.decoded = new WeakRef({ text })
    return text
  }

  compact(): boolean {
    if (typeof this.value !== 'string') return false
    try {
      const compressed = compress(encoder.encode(this.value))
      // Preserve exact JS text, including a leading BOM and isolated surrogates.
      if (compressed.byteLength <= this.value.length * 0.8 &&
          decoder.decode(uncompress(compressed)) === this.value) {
        this.value = compressed
        return true
      }
    } catch {
      // Keep the original text if compaction fails.
    }
    return false
  }
}
