import { compress, uncompress } from 'snappyjs'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

type PackedText = { sample: number; bytes: Uint8Array; decoded?: WeakRef<{ text: string }> }

// A reread can share both the compressed bytes and a transient decoding.
// Fixed slots never own a result or a conversation, even after eviction.
const recent = new Array<WeakRef<PackedText> | undefined>(2048)

function sampleText(text: string): number {
  let sample = text.length
  for (let i = 0; i < 16; i++) {
    sample = Math.imul(sample ^ text.charCodeAt(Math.floor(i * (text.length - 1) / 15)), 16777619)
  }
  return sample ^ (sample >>> 16)
}

function readPacked(packed: PackedText): string {
  const cached = packed.decoded?.deref()
  if (cached) return cached.text
  const text = decoder.decode(uncompress(packed.bytes))
  packed.decoded = new WeakRef({ text })
  return text
}

export class RetainedText {
  private value: string | PackedText

  constructor(text: string) {
    this.value = text
  }

  read(): string {
    return typeof this.value === 'string' ? this.value : readPacked(this.value)
  }

  compact(): boolean {
    if (typeof this.value !== 'string') return false
    try {
      const sample = sampleText(this.value)
      const slot = sample & (recent.length - 1)
      const packed = recent[slot]?.deref()
      // Sampling only picks a candidate. Compare the entire JS string.
      if (packed?.sample === sample && readPacked(packed) === this.value) {
        this.value = packed
        return true
      }
      const compressed = compress(encoder.encode(this.value))
      // Preserve exact JS text, including a leading BOM and isolated surrogates.
      if (compressed.byteLength <= this.value.length * 0.8 &&
          decoder.decode(uncompress(compressed)) === this.value) {
        this.value = { sample, bytes: compressed }
        // On a sample collision keep the decoded candidate warm. Alternating
        // distinct revisions should not force a fresh decode on every check.
        if (packed?.sample !== sample) recent[slot] = new WeakRef(this.value)
        return true
      }
    } catch {
      // Keep the original text if compaction fails.
    }
    return false
  }
}
