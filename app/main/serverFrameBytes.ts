import type { ServerFrame } from '../shared/protocol.js'

/** Measure the exact JSON wire size without allocating an encoded byte array. */
export function serializedServerFrameUtf8Bytes(frame: ServerFrame): number {
  return Buffer.byteLength(JSON.stringify(frame), 'utf8')
}
