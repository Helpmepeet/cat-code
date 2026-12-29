/** Private, bounded, metadata-only delivery tracing with anomaly accounting. */

import { chmodSync, closeSync, fstatSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  ensurePrivateDirectory,
  retainJsonlFiles,
  updateLatestSymlink,
} from './jsonlRetention.js'
import {
  deliveryAnomalyScope,
  deliveryObservationKind,
  isDeliveryMessageKind,
  DELIVERY_STAGES,
  DELIVERY_TRACE_SCHEMA_VERSION,
  type DeliveryFrameFlushReason,
  type DeliveryMessageKind,
  type DeliveryStage,
  type DeliveryTrace,
} from '../shared/deliveryTrace.js'
import { isServerFrameKind, type ServerFrame } from '../shared/protocol.js'

export const MAX_DELIVERY_TRACE_RECORD_BYTES = 2 * 1024
export const MAX_DELIVERY_TRACE_FILE_BYTES = 20 * 1024 * 1024
export const MAX_DELIVERY_TRACE_TOTAL_BYTES = 100 * 1024 * 1024
export const MAX_DELIVERY_TRACE_FILES = 6
export const MAX_DELIVERY_TRACE_AGE_MS = 72 * 60 * 60 * 1000
/**
 * The rollup lane's own files, and the whole reason it is a lane at all. Per-frame
 * detail cost ~8.1 KB per frame and burned 9.85 MB/min under load, so the 100 MB
 * per-frame budget held about ten minutes of history exactly when the app was busy
 * (measured 2026-08-10, `docs/reports/2026-08-10-delivery-trace-retention-measurement.md`).
 * Consolidating the twelve stage records into one measured 1,179 B per frame,
 * which is about 75 minutes in the same budget: longer, still not an overnight
 * hang. A summary sharing those files would be destroyed by the same pressure it
 * exists to outlive. These caps are sized for the 72h age cap instead: 630 B per record
 * measured against real identifier lengths, one per stream per minute at most, so
 * the whole three days of one continuously active stream is 2.7 MB. Concurrent
 * active streams divide that, since the cap is a total across all of them.
 *
 * The file cap is high on purpose. Lane files are named per launch, so a restart
 * always starts a new one and `retain()` drops the oldest on `count > maxFiles`
 * before age or bytes are consulted. At the original 4 that made the age cap
 * unreachable: this machine held four rollup files totalling 79 KB against the
 * 4 MB budget, and the 2026-08-14 freeze onset had already been evicted by
 * ordinary restarts the next day.
 *
 * 128 buys margin, not a guarantee. The lane is still keyed on launch rather
 * than time, so more than ~43 rollup-writing launches a day would evict inside
 * the 72h window again; at a realistic dev rate it holds about six days. A
 * launch that never observes a frame writes no rollup and costs no slot. If
 * that margin is ever spent, key the filename on the UTC day instead — every
 * record already carries `launchId`, so per-launch FILES buy nothing the
 * records do not already answer.
 */
export const MAX_DELIVERY_ROLLUP_FILE_BYTES = 1024 * 1024
export const MAX_DELIVERY_ROLLUP_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_DELIVERY_ROLLUP_FILES = 128
export const DELIVERY_TRACE_FILE_PREFIX = 'delivery-trace-'
export const DELIVERY_ROLLUP_FILE_PREFIX = 'delivery-rollup-'
/**
 * The anomaly kinds a rollup counts, named for the records they summarize so the
 * counter fields invent no second vocabulary. Shared with the export allowlist.
 */
export const DELIVERY_ANOMALY_KINDS = [
  'trace.sequence.gap',
  'trace.sequence.duplicate',
  'trace.sequence.out_of_order',
  'trace.source.incomplete',
  'trace.ack.rejected',
  'trace.stream.quiescent',
] as const
/** In-memory evidence is a bounded diagnostic ring, never a session history. */
export const MAX_DELIVERY_TRACE_SEQUENCES_PER_STREAM = 2_048
export const MAX_DELIVERY_TRACE_STREAMS = 128
/**
 * How long a stream may go without a single delivery mark before it counts as
 * quiet. Every anomaly above is arrival-driven — it needs a LATER frame to
 * fire — so the one shape this trace was built for, frames simply STOPPING,
 * wrote no record at all (2026-08-10 overnight hang). This is the threshold
 * that turns that silence into one record.
 */
export const DELIVERY_TRACE_QUIET_MS = 5 * 60 * 1000
/** How often quiescence is evaluated: a walk of at most 128 in-memory streams. */
export const DELIVERY_TRACE_SWEEP_MS = 60 * 1000

export type DeliveryComponent =
  | 'engine' | 'sidecar' | 'supervisor' | 'host' | 'attachment-gate'
  | 'ipc-bridge' | 'preload' | 'renderer'

export type DeliveryWatermarks = Readonly<{
  produced: number
  socketSent: number
  /**
   * Frame arrival observed on the Unix socket itself. `produced` and
   * `socketSent` ride the sidecar's deliberately lossy FD 3 descriptor, so they
   * are evidence about diagnostic coverage; only this one is evidence about
   * frames. Continuity is judged here.
   */
  socketReceived: number
  hostReceived: number
  ipcSent: number
  preloadReceived: number
  applied: number
  committed: number
  nextExpected: number
}>

export type StuckSessionSummary = Readonly<{
  sessionId: string
  streamEpoch: string
  lastProducedSequence: number
  watermarks: DeliveryWatermarks
  firstMissingStage: string | null
  traceLossCount: number
  anomalies: Readonly<Record<string, number>>
}>

export type DeliveryTraceSink = {
  readonly processInstanceId: string
  mark(input: {
    sessionId: string
    trace: DeliveryTrace
    stage: DeliveryStage
    /** Closed ServerFrame discriminant only; never the frame payload. */
    frameKind?: string
    /**
     * Closed SDK message-type tag for an `event` frame, from
     * `deliveryMessageKindOfFrame`; never the message itself.
     */
    messageKind?: string
    documentId?: string
  subscriptionEpoch?: number
  processInstanceId?: string
  processStartedAt?: string
  wallTimestamp?: string
  monotonicTimestampMs?: number
  }): void
  accepts(sessionId: string, streamEpoch: string, sequence: number, documentId: string, subscriptionEpoch: number): boolean
  traceFor(sessionId: string, streamEpoch: string, sequence: number): DeliveryTrace | null
  recordAcknowledgementRejected(input: {
    sessionId?: string
    streamEpoch?: string
    sequence?: number
    reason: 'invalid_shape' | 'unknown_sequence' | 'stale_document' | 'stale_attempt'
  }): void
  summary(sessionId: string): DeliveryWatermarks | null
  stuckSessionSummaries(): StuckSessionSummary[]
  /**
   * Emit one `trace.stream.quiescent` record per stream that has gone quiet.
   * Driven by this sink's own interval; exposed so a caller (and a test) can
   * evaluate on demand. Diagnosis only: it writes and returns, and never
   * touches a socket, a session, or a frame (OBSERVABILITY-MINIMUM.md §3).
   */
  sweepQuiescentStreams(): void
  /**
   * Emit one `trace.stream.rollup` per stream whose observable state has changed
   * since its last rollup, onto the rollup lane's own files. Rides the same
   * interval as `sweepQuiescentStreams`; exposed for the same reason. Diagnosis
   * only: it writes and returns, and never touches a socket, a session, or a
   * frame (OBSERVABILITY-MINIMUM.md §3).
   */
  emitStreamRollups(): void
  close(): void
}

/**
 * One frame's record while its stages are still arriving. The per-stage records
 * this replaces re-serialized six identical 38-byte identifiers twelve times per
 * frame, so the accumulator holds them once and the record carries the stage
 * timestamps as offsets from the first stage observed.
 */
type PendingFrame = {
  sequence: number
  trace: DeliveryTrace
  /** The first observed stage's wall clock, and the record's own timestamp. */
  wallTimestamp: string
  wallMs: number
  monotonicTimestampMs: number
  /** Stage to wall-clock offset in ms, in observation order. Negative is legal:
   * the sidecar's markers ride FD 3 and can land after a later stage's mark. */
  offsets: Map<string, number>
  documentId?: string
  subscriptionEpoch?: number
  sourceProcessInstanceId?: string
  sourceProcessStartedAt?: string
  rendererProcessInstanceId?: string
  rendererProcessStartedAt?: string
}

// Most sequences have one attempt, with a source and one document. Keep
// those masks on the frame and allocate groups only for additional scopes.
type StageGroup = { context: string | null; attempt: number; mask: number; next: StageGroup | null }
type SequenceState = {
  trace: DeliveryTrace
  frameKind: string | undefined
  messageKind: DeliveryMessageKind | undefined
  ordinal: number | undefined
  sourceMask: number
  documentMask: number
  document: string | null
  extraStages: StageGroup | null
}

const stageBits = new Map(DELIVERY_STAGES.map((stage, index) => [stage, 1 << index]))
if (DELIVERY_STAGES.length > 32) throw new Error('Delivery stage mask exhausted')

type StreamState = {
  sessionId: string
  streamEpoch: string
  sequences: Map<number, SequenceState>
  /** Keyed `sequence:deliveryAttempt`, so a replay accumulates on its own. */
  pending: Map<string, PendingFrame>
  highestByStage: Map<string, number>
  dispatch: {
    context: string
    documentId: string
    subscriptionEpoch: number
    nextOrdinal: number
    // A replay can dispatch sequences already below the eviction watermark.
    // Preserve their order without reopening them for acknowledgements.
    lateOrdinals?: Map<number, number>
    highestByStage: Map<string, number>
  } | null
  watermarks: DeliveryWatermarks
  losses: number
  anomalies: Map<string, number>
  /**
   * The hole each detector has already reported, so one hole costs one record.
   * A pinned watermark otherwise re-reports the same hole for every frame that
   * follows it: the 2026-08-09 incident emitted thousands of `trace.sequence.gap`
   * records for a single lost run of markers.
   */
  reportedGapAt: number | null
  reportedSourceHoleAt: number | null
  lastTouched: number
  /** Monotonic clock at the last mark, so quiet time is a duration not a date. */
  lastMarkedAtMs: number
  highestSequence: number
  evictedThrough: number
  /**
   * The SDK message type of the last message-bearing frame (CC-48's tag). It is
   * what separates a session sitting idle after a `result` from one that went
   * quiet mid-turn, which is the whole difference between noise and the record
   * this sweep exists to write.
   */
  lastMessageKind: DeliveryMessageKind | null
  lastMessageKindSequence: number
  /** One record per quiet episode; cleared by the next mark (§5). */
  quiescenceReported: boolean
  /**
   * The observable state the last rollup reported. An interval that changed
   * nothing writes nothing, so the record count is bounded by the stream's work
   * rather than by how long it sits there (OBSERVABILITY-MINIMUM.md §5).
   */
  lastRollupFingerprint: string | null
}

/** An append-only JSONL file with its own rotation and its own retention. */
type LogLane = {
  append(record: Record<string, unknown>): boolean
  close(): void
}

function createLane({
  directory, prefix, latestName, launchId, maxRecordBytes, maxFileBytes, maxTotalBytes, maxFiles, maxAgeMs, now,
}: {
  directory: string
  prefix: string
  latestName: string
  launchId: string
  maxRecordBytes: number
  maxFileBytes: number
  maxTotalBytes: number
  maxFiles: number
  maxAgeMs: number
  now: () => Date
}): LogLane {
  let fd: number | null = null
  let file = ''

  const ensureOpen = (): boolean => {
    try {
      if (fd === null) {
        ensurePrivateDirectory(directory)
        file = join(directory, `${prefix}${launchId}-${now().getTime()}.jsonl`)
        fd = openSync(file, 'a', 0o600)
        chmodSync(file, 0o600)
        updateLatestSymlink(directory, latestName, file)
        retainJsonlFiles({
          directory,
          prefix,
          current: now().getTime(),
          maxTotalBytes,
          maxFiles,
          maxAgeMs,
          activeFile: file,
        })
      }
      return true
    } catch {
      return false
    }
  }

  return {
    append(record) {
      let line: string
      try {
        line = `${JSON.stringify(record)}\n`
      } catch {
        return false
      }
      if (Buffer.byteLength(line) > maxRecordBytes || !ensureOpen() || fd === null) return false
      try {
        const currentSize = fstatSync(fd).size
        if (currentSize > 0 && currentSize + Buffer.byteLength(line) > maxFileBytes) {
          closeSync(fd)
          fd = null
          file = ''
          if (!ensureOpen() || fd === null) return false
        }
        writeSync(fd, line)
        return true
      } catch {
        return false
      }
    },
    close() {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
        fd = null
      }
    },
  }
}

export function createDeliveryTraceSink({
  configDir,
  launchId,
  maxRecordBytes = MAX_DELIVERY_TRACE_RECORD_BYTES,
  maxFileBytes = MAX_DELIVERY_TRACE_FILE_BYTES,
  maxTotalBytes = MAX_DELIVERY_TRACE_TOTAL_BYTES,
  maxFiles = MAX_DELIVERY_TRACE_FILES,
  maxAgeMs = MAX_DELIVERY_TRACE_AGE_MS,
  rollupFileBytes = MAX_DELIVERY_ROLLUP_FILE_BYTES,
  rollupTotalBytes = MAX_DELIVERY_ROLLUP_TOTAL_BYTES,
  rollupFiles = MAX_DELIVERY_ROLLUP_FILES,
  quietMs = DELIVERY_TRACE_QUIET_MS,
  sweepIntervalMs = DELIVERY_TRACE_SWEEP_MS,
  now = () => new Date(),
  monotonicNow = () => performance.now(),
}: {
  configDir: string
  launchId: string
  maxRecordBytes?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  maxFiles?: number
  maxAgeMs?: number
  /** Deliberately separate from the per-frame caps: see the constants above. */
  rollupFileBytes?: number
  rollupTotalBytes?: number
  rollupFiles?: number
  quietMs?: number
  /** Zero or less leaves the sweep unarmed, for a caller that drives it itself. */
  sweepIntervalMs?: number
  now?: () => Date
  monotonicNow?: () => number
}): DeliveryTraceSink {
  const directory = join(configDir, 'logs')
  const processInstanceId = randomUUID()
  const streams = new Map<string, StreamState>()
  /**
   * One pending loss per reason, not one in total. `mark()` reaches `noteLoss`
   * from `trimState` and again from the stream eviction after the same `write()`,
   * and a single slot silently discarded the first of the two: the per-stream
   * counter survives, the sequence range and the reason do not. Keyed on the
   * reason because that is the one field a merge cannot honestly widen, which
   * bounds this map by the closed set of reasons `noteLoss` is called with and
   * leaves no eviction policy to get wrong. A further loss of a reason already
   * pending widens that entry's range and count instead of replacing it, and
   * drops the stream attribution when the two streams disagree.
   */
  const pendingLosses = new Map<string, {
    first: number; last: number; count: number; reason: string
    sessionId?: string; streamEpoch?: string
  }>()

  const traceLane = createLane({
    directory, prefix: DELIVERY_TRACE_FILE_PREFIX, latestName: 'latest-delivery', launchId,
    maxRecordBytes, maxFileBytes, maxTotalBytes, maxFiles, maxAgeMs, now,
  })
  const rollupLane = createLane({
    directory, prefix: DELIVERY_ROLLUP_FILE_PREFIX, latestName: 'latest-delivery-rollup', launchId,
    maxRecordBytes, maxFileBytes: rollupFileBytes, maxTotalBytes: rollupTotalBytes, maxFiles: rollupFiles,
    maxAgeMs, now,
  })
  const appendLine = (record: Record<string, unknown>): boolean => traceLane.append(record)

  const noteLoss = (
    sequence: number,
    reason: string,
    attribution?: { state: StreamState; sessionId: string; streamEpoch: string },
  ): void => {
    if (attribution) attribution.state.losses++
    const pending = pendingLosses.get(reason)
    if (pending) {
      pending.first = Math.min(pending.first, sequence)
      pending.last = Math.max(pending.last, sequence)
      pending.count++
      if (pending.sessionId !== attribution?.sessionId || pending.streamEpoch !== attribution?.streamEpoch) {
        delete pending.sessionId
        delete pending.streamEpoch
      }
      return
    }
    pendingLosses.set(reason, {
      first: sequence, last: sequence, count: 1, reason,
      ...(attribution ? { sessionId: attribution.sessionId, streamEpoch: attribution.streamEpoch } : {}),
    })
  }

  /** Stops at the first failed append, so the queue drains in the order it was noted. */
  const flushPendingLoss = (includeRingEvictions = false): void => {
    for (const [reason, loss] of pendingLosses) {
      // The diagnostic ring advances during healthy traffic too. Keep its
      // exact count/range, but publish at rollup cadence rather than per frame.
      if (reason === 'in_memory_eviction' && !includeRingEvictions) continue
      if (!appendLine({
        schemaVersion: 1,
        recordKind: 'trace.loss',
        wallTimestamp: now().toISOString(),
        monotonicTimestampMs: monotonicNow(),
        launchId,
        processName: 'electron-main',
        processInstanceId,
        sequenceStart: loss.first,
        sequenceEnd: loss.last,
        droppedCount: loss.count,
        reason: loss.reason,
        ...(loss.sessionId ? { sessionId: loss.sessionId } : {}),
        ...(loss.streamEpoch ? { streamEpoch: loss.streamEpoch } : {}),
      })) return
      pendingLosses.delete(reason)
    }
  }

  const write = (
    record: Record<string, unknown>,
    sequence: number,
    attribution?: { state: StreamState; sessionId: string; streamEpoch: string },
  ): void => {
    flushPendingLoss()
    if (!appendLine(record)) noteLoss(sequence, 'writer_unavailable_or_record_oversize', attribution)
  }

  const stateFor = (sessionId: string, streamEpoch: string): StreamState => {
    const key = `${sessionId}\u0000${streamEpoch}`
    let state = streams.get(key)
    if (!state) {
      state = {
        sessionId,
        streamEpoch,
        sequences: new Map(),
        pending: new Map(),
        highestByStage: new Map(),
        dispatch: null,
        watermarks: {
          produced: 0, socketSent: 0, socketReceived: 0, hostReceived: 0, ipcSent: 0,
          preloadReceived: 0, applied: 0, committed: 0, nextExpected: 1,
        },
        losses: 0,
        anomalies: new Map(),
        reportedGapAt: null,
        reportedSourceHoleAt: null,
        lastTouched: Date.now(),
        lastMarkedAtMs: monotonicNow(),
        highestSequence: 0,
        evictedThrough: 0,
        lastMessageKind: null,
        lastMessageKindSequence: 0,
        quiescenceReported: false,
        lastRollupFingerprint: null,
      }
      streams.set(key, state)
    }
    return state
  }

  /**
   * Write one frame's single record and forget the accumulator. EVERY exit runs
   * through here — terminal stage, quiescence, eviction, shutdown — because the
   * shape this lane exists to record is a frame that STOPS, and a design that
   * wrote only frames reaching their last stage would delete exactly the
   * evidence a hang leaves behind.
   */
  const flushFrame = (
    state: StreamState, key: string, pending: PendingFrame, reason: DeliveryFrameFlushReason,
  ): void => {
    state.pending.delete(key)
    const { trace, sequence } = pending
    const frame = state.sequences.get(sequence)
    const frameKind = frame?.frameKind
    const messageKind = frame?.messageKind
    write({
      schemaVersion: DELIVERY_TRACE_SCHEMA_VERSION,
      recordKind: 'delivery.trace',
      wallTimestamp: pending.wallTimestamp,
      monotonicTimestampMs: pending.monotonicTimestampMs,
      launchId,
      processName: 'electron-main',
      processInstanceId,
      sessionId: state.sessionId,
      streamEpoch: trace.streamEpoch,
      sequence,
      traceId: trace.traceId,
      deliveryAttempt: trace.deliveryAttempt,
      replay: trace.replay,
      connectionEpoch: trace.connectionEpoch,
      ...(frameKind ? { frameKind } : {}),
      ...(messageKind ? { messageKind } : {}),
      ...(pending.documentId ? { documentId: pending.documentId } : {}),
      ...(pending.subscriptionEpoch === undefined ? {} : { subscriptionEpoch: pending.subscriptionEpoch }),
      // The field a reader checks first: false is a frame that stopped partway,
      // and `flushReason` says which silence ended the wait for it.
      complete: reason === 'terminal',
      flushReason: reason,
      stages: Object.fromEntries(pending.offsets),
      // Kept because the per-stage records carried them and the bundle builds
      // its process inventory from them: a renderer instance appears in no
      // other lane.
      ...(pending.sourceProcessInstanceId ? { sourceProcessInstanceId: pending.sourceProcessInstanceId } : {}),
      ...(pending.sourceProcessStartedAt ? { sourceProcessStartedAt: pending.sourceProcessStartedAt } : {}),
      ...(pending.rendererProcessInstanceId ? { rendererProcessInstanceId: pending.rendererProcessInstanceId } : {}),
      ...(pending.rendererProcessStartedAt ? { rendererProcessStartedAt: pending.rendererProcessStartedAt } : {}),
    }, sequence, { state, sessionId: state.sessionId, streamEpoch: trace.streamEpoch })
  }

  /** Deleting the current entry mid-iteration is defined; the rest still run. */
  const flushPendingFrames = (
    state: StreamState, reason: DeliveryFrameFlushReason, sequence?: number,
  ): void => {
    for (const [key, pending] of state.pending) {
      if (sequence !== undefined && pending.sequence !== sequence) continue
      flushFrame(state, key, pending, reason)
    }
  }

  const appendAnomaly = (
    state: StreamState,
    sessionId: string,
    trace: DeliveryTrace,
    stage: DeliveryStage,
    anomaly: 'trace.sequence.gap' | 'trace.sequence.duplicate' | 'trace.sequence.out_of_order'
      | 'trace.source.incomplete',
    expected?: number,
  ): void => {
    state.anomalies.set(anomaly, (state.anomalies.get(anomaly) ?? 0) + 1)
    write({
      schemaVersion: 1,
      recordKind: anomaly,
      wallTimestamp: now().toISOString(),
      monotonicTimestampMs: monotonicNow(),
      launchId,
      processName: 'electron-main',
      processInstanceId,
      sessionId,
      streamEpoch: trace.streamEpoch,
      sequence: trace.sequence,
      stage,
      observationKind: deliveryObservationKind(stage),
      anomalyScope: deliveryAnomalyScope(anomaly),
      ...(expected === undefined ? {} : { expectedSequence: expected }),
    }, trace.sequence, { state, sessionId, streamEpoch: trace.streamEpoch })
  }

  const sweepQuiescentStreams = (): void => {
    const nowMs = monotonicNow()
    for (const [key, state] of streams) {
      const quiet = nowMs - state.lastMarkedAtMs
      if (quiet < quietMs) continue
      // A frame still waiting on a stage when its stream fell silent IS the
      // stall. Flushed before the latch below, and unaffected by it: the next
      // mark on this stream starts new accumulators, so a repeated sweep has
      // nothing left to write.
      flushPendingFrames(state, 'quiescent')
      if (state.quiescenceReported) continue
      // Latch either way: a stream that is quiet by design costs one evaluation
      // per episode rather than one per sweep, and the next mark clears it.
      state.quiescenceReported = true
      // A stream whose last SDK message was the turn's `result` has finished and
      // is idle. Reporting that as a stall is the mistake OBSERVABILITY-MINIMUM
      // §4 names: a designed terminal state must stay distinguishable from a
      // failure to reach one. A stream that carried no message at all has no
      // turn to be mid-way through.
      if (state.lastMessageKind === null || state.lastMessageKind === 'result') continue
      const { sessionId, streamEpoch } = state
      const verdict = deliveryVerdict(state.watermarks)
      state.anomalies.set('trace.stream.quiescent', (state.anomalies.get('trace.stream.quiescent') ?? 0) + 1)
      write({
        schemaVersion: 1,
        recordKind: 'trace.stream.quiescent',
        wallTimestamp: now().toISOString(),
        monotonicTimestampMs: nowMs,
        launchId,
        processName: 'electron-main',
        processInstanceId,
        sessionId: sessionId!,
        streamEpoch: streamEpoch!,
        sequence: state.highestSequence,
        quietMs: Math.round(quiet),
        lastMessageKind: state.lastMessageKind,
        // `complete` is the load-bearing verdict: every frame the engine
        // produced reached the renderer and the stream still went quiet, so the
        // engine stopped producing and the pipeline is exonerated. That is the
        // 2026-08-10 shape, and reading it off a perfect trace took hours.
        ...verdict,
      }, state.highestSequence, { state, sessionId: sessionId!, streamEpoch: streamEpoch! })
    }
  }

  const emitStreamRollups = (): void => {
    const nowMs = monotonicNow()
    for (const state of streams.values()) {
      // A stream with no marked frame has no watermark to summarize; its rollup
      // would be an all-zero record standing for nothing observed.
      if (state.highestSequence < 1) continue
      const verdict = deliveryVerdict(state.watermarks)
      const anomalies = Object.fromEntries(
        DELIVERY_ANOMALY_KINDS
          .map(kind => [kind, state.anomalies.get(kind) ?? 0] as const)
          .filter(([, count]) => count > 0),
      )
      // Everything the record asserts, and nothing time-derived: `quietMs` grows
      // every interval by definition, so including it would defeat suppression
      // and put the record count back on the clock.
      const fingerprint = JSON.stringify([
        state.highestSequence, state.watermarks, state.lastMessageKind, verdict, anomalies, state.losses,
      ])
      if (fingerprint === state.lastRollupFingerprint) continue
      const written = rollupLane.append({
        schemaVersion: 1,
        recordKind: 'trace.stream.rollup',
        wallTimestamp: now().toISOString(),
        monotonicTimestampMs: nowMs,
        launchId,
        processName: 'electron-main',
        processInstanceId,
        sessionId: state.sessionId,
        streamEpoch: state.streamEpoch,
        sequence: state.highestSequence,
        quietMs: Math.max(0, Math.round(nowMs - state.lastMarkedAtMs)),
        ...(state.lastMessageKind ? { lastMessageKind: state.lastMessageKind } : {}),
        ...verdict,
        produced: state.watermarks.produced,
        socketSent: state.watermarks.socketSent,
        socketReceived: state.watermarks.socketReceived,
        hostReceived: state.watermarks.hostReceived,
        ipcSent: state.watermarks.ipcSent,
        preloadReceived: state.watermarks.preloadReceived,
        applied: state.watermarks.applied,
        committed: state.watermarks.committed,
        ...(state.losses > 0 ? { traceLossCount: state.losses } : {}),
        ...anomalies,
      })
      // Left unset on a failed write, so the next interval retries this state
      // instead of suppressing it as already reported. The rollup lane carries
      // no `trace.loss` of its own: a lost summary is re-derivable from state
      // that is still in memory, which is exactly what makes the retry correct.
      if (written) state.lastRollupFingerprint = fingerprint
    }
  }

  const sweepTimer = sweepIntervalMs > 0
    ? setInterval(() => {
      sweepQuiescentStreams()
      emitStreamRollups()
      flushPendingLoss(true)
    }, sweepIntervalMs)
    : null
  sweepTimer?.unref?.()

  return {
    processInstanceId,
    mark({ sessionId, trace, stage, frameKind, messageKind, documentId, subscriptionEpoch, processInstanceId: stageInstanceId, processStartedAt: stageStartedAt, wallTimestamp: stageWallTimestamp, monotonicTimestampMs: stageMonotonicTimestampMs }) {
      const state = stateFor(sessionId, trace.streamEpoch)
      state.lastTouched = Date.now()
      state.lastMarkedAtMs = monotonicNow()
      state.quiescenceReported = false
      state.highestSequence = Math.max(state.highestSequence, trace.sequence)
      const active = state.dispatch
      const context = !documentId || subscriptionEpoch === undefined
        ? null
        : active?.documentId === documentId && active.subscriptionEpoch === subscriptionEpoch
          ? active.context
          : JSON.stringify([documentId, subscriptionEpoch])
      if (stage === 'main.ipc.sent' && context && state.dispatch?.context !== context) {
        // The old document cannot acknowledge this one. Flush its unfinished
        // delivery records, then release its per-sequence stage keys.
        for (const [key, pending] of state.pending) {
          if (key.startsWith('delivery:') && !key.startsWith(`delivery:${context}:`)) {
            flushFrame(state, key, pending, 'evicted')
          }
        }
        for (const frame of state.sequences.values()) {
          frame.ordinal = undefined
          if (frame.document !== context) {
            frame.document = null
            frame.documentMask = 0
          }
          frame.extraStages = skipOtherDocuments(frame.extraStages, context)
          for (let group = frame.extraStages; group; group = group.next) {
            group.next = skipOtherDocuments(group.next, context)
          }
        }
        state.dispatch = {
          context, documentId: documentId!, subscriptionEpoch: subscriptionEpoch!,
          nextOrdinal: 0, highestByStage: new Map(),
        }
      }
      const sourceOrdered = isSourceOrderedStage(stage)
      const scope = sourceOrdered ? null : context
      let frame = state.sequences.get(trace.sequence)
      if (!frame) {
        frame = {
          trace, frameKind: undefined, messageKind: undefined, ordinal: undefined,
          sourceMask: 0, documentMask: 0, document: null, extraStages: null,
        }
        state.sequences.set(trace.sequence, frame)
      } else if (stage === 'attachment.replayed' || stage === 'main.ipc.sent') {
        frame.trace = trace
      }
      const duplicateStage = markStage(frame, trace.deliveryAttempt, scope, stage)
      if (duplicateStage) {
        appendAnomaly(state, sessionId, trace, stage, 'trace.sequence.duplicate')
      }

      if (sourceOrdered) {
        const previousAtStage = state.highestByStage.get(stage) ?? 0
        if (trace.sequence < previousAtStage) {
          appendAnomaly(state, sessionId, trace, stage, 'trace.sequence.out_of_order', previousAtStage + 1)
        }
        state.highestByStage.set(stage, Math.max(previousAtStage, trace.sequence))
      } else if (context && state.dispatch?.context === context) {
        if (stage === 'main.ipc.sent' && !duplicateStage) {
          frame.ordinal = ++state.dispatch.nextOrdinal
          if (trace.sequence <= state.evictedThrough) {
            state.dispatch.lateOrdinals ??= new Map()
            state.dispatch.lateOrdinals.set(trace.sequence, frame.ordinal)
          }
        } else if (isRendererOrderedStage(stage)) {
          const ordinal = frame.ordinal ?? state.dispatch.lateOrdinals?.get(trace.sequence)
          if (ordinal !== undefined) {
            const previous = state.dispatch.highestByStage.get(stage) ?? 0
            if (ordinal < previous) appendAnomaly(state, sessionId, trace, stage, 'trace.sequence.out_of_order')
            state.dispatch.highestByStage.set(stage, Math.max(previous, ordinal))
          }
        }
      }
      // Frame continuity is judged where frames actually arrive. A hole here
      // means a conversation frame did not cross the socket.
      if (stage === 'supervisor.socket.received' && trace.sequence > state.watermarks.nextExpected) {
        if (state.reportedGapAt !== state.watermarks.nextExpected) {
          state.reportedGapAt = state.watermarks.nextExpected
          appendAnomaly(state, sessionId, trace, stage, 'trace.sequence.gap', state.watermarks.nextExpected)
        }
      }
      // A hole in the sidecar's own markers means the FD 3 diagnostics queue
      // shed them (`app/sidecar/operationalLogger.ts` drops on saturation by
      // design). That is missing evidence, not a missing frame, and saying so
      // is the whole point of keeping the two apart.
      if (stage === 'engine.produced' && trace.sequence > state.watermarks.produced + 1) {
        if (state.reportedSourceHoleAt !== state.watermarks.produced + 1) {
          state.reportedSourceHoleAt = state.watermarks.produced + 1
          appendAnomaly(state, sessionId, trace, stage, 'trace.source.incomplete', state.watermarks.produced + 1)
        }
      }
      if (trace.sequence > state.evictedThrough && frameKind && isSafeFrameKind(frameKind)) frame.frameKind = frameKind
      // Gated against the closed vocabulary exactly as `frameKind` is: this
      // field is persisted and exported, so it is never an arbitrary string.
      if (trace.sequence > state.evictedThrough && messageKind && isDeliveryMessageKind(messageKind)) {
        frame.messageKind = messageKind
        // Keyed on the sequence, not on arrival order: a renderer acknowledgement
        // for an older frame is marked after newer ones, and it must not make an
        // earlier `assistant` look like the stream's last word.
        if (trace.sequence >= state.lastMessageKindSequence) {
          state.lastMessageKindSequence = trace.sequence
          state.lastMessageKind = messageKind
        }
      }
      state.watermarks = updateWatermarks(state, state.watermarks)

      const component = componentFor(stage)
      const sourceStage = component === 'engine' || component === 'sidecar'
      const stageWall = stageWallTimestamp ?? (sourceStage ? trace.sourceWallTimestamp : now().toISOString())
      const stageMonotonic = stageMonotonicTimestampMs ?? (sourceStage ? trace.sourceMonotonicTimestampMs : monotonicNow())
      const stageWallMs = Date.parse(stageWall)
      const pendingKey = trace.deliveryAttempt === 1 || !context
        ? `${trace.sequence}:${trace.deliveryAttempt}`
        : `delivery:${context}:${trace.sequence}:${trace.deliveryAttempt}`
      let pending = state.pending.get(pendingKey)
      // A stage observed AFTER this frame's record was written reopens the
      // accumulator, so late evidence is kept rather than dropped: in practice
      // that is `renderer.ui.committed`, which follows `renderer.state.applied`
      // for the active session alone and appeared zero times across 144k real
      // records. A repeat of a stage already recorded reopens nothing, which is
      // what bounds a frame at one record per distinct stage instead of one per
      // acknowledgement the renderer resends.
      if (pending || !duplicateStage) {
        if (!pending) {
          pending = {
            sequence: trace.sequence,
            trace,
            wallTimestamp: stageWall,
            wallMs: Number.isFinite(stageWallMs) ? stageWallMs : 0,
            monotonicTimestampMs: stageMonotonic,
            offsets: new Map(),
          }
          state.pending.set(pendingKey, pending)
        }
        pending.offsets.set(stage, Number.isFinite(stageWallMs) ? Math.round(stageWallMs - pending.wallMs) : 0)
        if (documentId) pending.documentId = documentId
        if (subscriptionEpoch !== undefined) pending.subscriptionEpoch = subscriptionEpoch
        // Per-stage process identity, kept once per process rather than once per
        // stage: the sidecar owns the source stages and the renderer document
        // owns the acknowledgements, and main is the writer of the record.
        if (sourceStage) {
          if (stageInstanceId) pending.sourceProcessInstanceId = stageInstanceId
          if (stageStartedAt) pending.sourceProcessStartedAt = stageStartedAt
        } else if (component === 'preload' || component === 'renderer') {
          if (stageInstanceId) pending.rendererProcessInstanceId = stageInstanceId
          if (stageStartedAt) pending.rendererProcessStartedAt = stageStartedAt
        }
        if (trace.sequence <= state.evictedThrough || isTerminalStage(stage, frame.frameKind)) {
          flushFrame(state, pendingKey, pending, trace.sequence <= state.evictedThrough ? 'evicted' : stage === 'attachment.buffered' ? 'buffered' : 'terminal')
        }
      }
      // Late evidence can fill a watermark hole above, but must never reopen
      // an evicted sequence for future acknowledgements.
      if (trace.sequence <= state.evictedThrough) state.sequences.delete(trace.sequence)
      trimState(state, sessionId, trace.streamEpoch, trace.sequence, noteLoss, flushPendingFrames)
      if (streams.size > MAX_DELIVERY_TRACE_STREAMS) {
        const oldest = [...streams.entries()].sort((a, b) => a[1].lastTouched - b[1].lastTouched)[0]
        if (oldest && oldest[0] !== `${sessionId}\u0000${trace.streamEpoch}`) {
          const [oldSession, oldEpoch] = oldest[0].split('\u0000')
          const sequence = Math.max(...oldest[1].sequences.keys(), 1)
          // Before the eviction, not after: the frames this stream was still
          // waiting on are the ones a stall investigation opens, and this is the
          // last moment they can be written at all.
          flushPendingFrames(oldest[1], 'evicted')
          noteLoss(sequence, 'stream_evicted', { state: oldest[1], sessionId: oldSession!, streamEpoch: oldEpoch! })
          streams.delete(oldest[0])
        }
      }
    },
    accepts(sessionId, streamEpoch, sequence, _documentId, _subscriptionEpoch) {
      return streams.get(`${sessionId}\u0000${streamEpoch}`)?.sequences.has(sequence) ?? false
    },
    traceFor(sessionId, streamEpoch, sequence) {
      return streams.get(`${sessionId}\u0000${streamEpoch}`)?.sequences.get(sequence)?.trace ?? null
    },
    recordAcknowledgementRejected({ sessionId, streamEpoch, sequence, reason }) {
      if (!sessionId || !streamEpoch || !sequence) return
      const state = stateFor(sessionId, streamEpoch)
      const kind = 'trace.ack.rejected'
      state.anomalies.set(kind, (state.anomalies.get(kind) ?? 0) + 1)
      write({
        schemaVersion: 1,
        recordKind: kind,
        wallTimestamp: now().toISOString(),
        monotonicTimestampMs: monotonicNow(),
        launchId,
        processName: 'electron-main',
        processInstanceId,
        sessionId,
        streamEpoch,
        sequence,
        reason,
      }, sequence, { state, sessionId, streamEpoch })
    },
    summary(sessionId) {
      for (const [key, state] of streams) if (key.startsWith(`${sessionId}\u0000`)) return state.watermarks
      return null
    },
    stuckSessionSummaries() {
      return [...streams.entries()].map(([key, state]) => {
        const [sessionId, streamEpoch] = key.split('\u0000')
        const watermarks = state.watermarks
        const firstMissingStage = firstMissing(watermarks)
        return {
          sessionId: sessionId!,
          streamEpoch: streamEpoch!,
          lastProducedSequence: watermarks.produced,
          watermarks,
          firstMissingStage,
          traceLossCount: state.losses,
          anomalies: Object.fromEntries(state.anomalies),
        }
      })
    },
    sweepQuiescentStreams,
    emitStreamRollups() {
      emitStreamRollups()
      flushPendingLoss(true)
    },
    close() {
      // A quit between two sweeps would otherwise lose the only account of a
      // stream that had already gone quiet. The per-episode latch keeps this
      // from double-reporting one that the interval already named.
      sweepQuiescentStreams()
      // Whatever the sweep did not reach: a frame mid-flight at quit is still a
      // frame whose record has to exist, and this is its last chance to be
      // written. The sweep already emptied the streams it found quiet.
      for (const state of streams.values()) flushPendingFrames(state, 'shutdown')
      // After the sweep, so the last rollup carries the quiescence it just
      // counted; suppressed when the interval already reported this state.
      emitStreamRollups()
      flushPendingLoss(true)
      if (sweepTimer) clearInterval(sweepTimer)
      traceLane.close()
      rollupLane.close()
    },
  }
}

function updateWatermarks(state: StreamState, watermarks: DeliveryWatermarks): DeliveryWatermarks {
  const contiguous = (stage: DeliveryStage, current: number): number => {
    let next = current + 1
    while (stageCovered(state, next, stage)) next++
    return next - 1
  }
  const socketReceived = contiguous('supervisor.socket.received', watermarks.socketReceived)
  const hostReceived = contiguous('host.received', watermarks.hostReceived)
  return {
    produced: contiguous('engine.produced', watermarks.produced),
    socketSent: contiguous('sidecar.socket.sent', watermarks.socketSent),
    socketReceived,
    hostReceived,
    ipcSent: contiguous('main.ipc.sent', watermarks.ipcSent),
    preloadReceived: contiguousEither(state, ['preload.received', 'renderer.subscription.received'], watermarks.preloadReceived),
    applied: contiguous('renderer.state.applied', watermarks.applied),
    committed: contiguous('renderer.ui.committed', watermarks.committed),
    nextExpected: arrived(socketReceived, hostReceived) + 1,
  }
}

/**
 * Main marks `supervisor.socket.received` and then `host.received` back to back
 * for every frame off the socket (`app/main/main.ts`), and neither rides FD 3.
 * Take the furthest of the two so attribution stays truthful for a caller that
 * marks only one of them.
 */
function arrived(socketReceived: number, hostReceived: number): number {
  return Math.max(socketReceived, hostReceived)
}

function contiguousEither(state: StreamState, stages: readonly DeliveryStage[], current: number): number {
  let next = current + 1
  while (stages.some(stage => stageCovered(state, next, stage))) next++
  return next - 1
}

function stageCovered(state: StreamState, sequence: number, stage: DeliveryStage): boolean {
  if (hasStage(state, sequence, stage)) return true
  // `session-title` terminates in main by design: host persists it and publishes
  // a HostEvent instead of forwarding the sidecar frame to the renderer.
  if (state.sequences.get(sequence)?.frameKind !== 'session-title') return false
  return stage === 'main.ipc.sent' ||
    stage === 'preload.received' ||
    stage === 'renderer.subscription.received' ||
    stage === 'renderer.state.applied'
}

function skipOtherDocuments(group: StageGroup | null, context: string): StageGroup | null {
  while (group && group.context !== null && group.context !== context) group = group.next
  return group
}

/** Record a stage and return whether this same attempt and scope already saw it. */
function markStage(frame: SequenceState, attempt: number, scope: string | null, stage: DeliveryStage): boolean {
  const bit = stageBits.get(stage)!
  if (attempt === 1) {
    if (scope === null) {
      const previous = frame.sourceMask
      frame.sourceMask |= bit
      return (previous & bit) !== 0
    }
    // A queued mark can precede a document switch. If there are extra
    // groups, the newly active document might already have one there.
    if (frame.document === null && !frame.extraStages) frame.document = scope
    if (frame.document === scope) {
      const previous = frame.documentMask
      frame.documentMask |= bit
      return (previous & bit) !== 0
    }
  }
  let group = frame.extraStages
  while (group && (group.attempt !== attempt || group.context !== scope)) group = group.next
  if (!group) {
    frame.extraStages = { context: scope, attempt, mask: bit, next: frame.extraStages }
    return false
  }
  const previous = group.mask
  group.mask |= bit
  return (previous & bit) !== 0
}

function hasStage(state: StreamState, sequence: number, stage: DeliveryStage): boolean {
  const frame = state.sequences.get(sequence)
  if (!frame) return false
  const bit = stageBits.get(stage)!
  if (((frame.sourceMask | frame.documentMask) & bit) !== 0) return true
  let group = frame.extraStages
  while (group) {
    if ((group.mask & bit) !== 0) return true
    group = group.next
  }
  return false
}

function isSourceOrderedStage(stage: DeliveryStage): boolean {
  return stage === 'engine.produced' || stage === 'sidecar.received' ||
    stage === 'sidecar.socket.queued' || stage === 'sidecar.socket.sent' ||
    stage === 'supervisor.socket.received' || stage === 'host.received' ||
    stage === 'attachment.buffered'
}

function isRendererOrderedStage(stage: DeliveryStage): boolean {
  return stage === 'preload.received' || stage === 'renderer.subscription.received' ||
    stage === 'renderer.state.queued' || stage === 'renderer.state.applied' ||
    stage === 'renderer.ui.committed'
}

function trimState(
  state: StreamState,
  sessionId: string,
  streamEpoch: string,
  sequence: number,
  noteLoss: (sequence: number, reason: string, attribution?: { state: StreamState; sessionId: string; streamEpoch: string }) => void,
  flushPendingFrames: (state: StreamState, reason: DeliveryFrameFlushReason, sequence?: number) => void,
): void {
  while (state.sequences.size > MAX_DELIVERY_TRACE_SEQUENCES_PER_STREAM) {
    // Ordinarily the next sequence is present. Gaps and reordered delivery
    // still evict the lowest sequence, independent of insertion order.
    let oldest = state.evictedThrough + 1
    if (!state.sequences.has(oldest)) {
      oldest = Infinity
      for (const key of state.sequences.keys()) oldest = Math.min(oldest, key)
    }
    // The record for a frame that never reached a terminal stage is written
    // here or nowhere: past this line its stages are gone from memory.
    flushPendingFrames(state, 'evicted', oldest)
    state.sequences.delete(oldest)
    state.evictedThrough = Math.max(state.evictedThrough, oldest)
    noteLoss(oldest, 'in_memory_eviction', { state, sessionId, streamEpoch })
  }
}

/**
 * The stage after which nothing more is expected for this frame, so its one
 * record can be written. `renderer.ui.committed` is sent only for the active
 * session once its projection is terminal, so waiting for it would leave every
 * ordinary frame pending until a sweep; `renderer.state.applied` is the last hop
 * every delivered frame reaches. A `session-title` frame terminates in main by
 * design (host persists it and publishes a HostEvent instead of forwarding it),
 * and a buffered frame is held by the attachment gate until a replay mints it a
 * new delivery attempt, which accumulates on its own.
 */
function isTerminalStage(stage: DeliveryStage, frameKind: string | undefined): boolean {
  if (frameKind === 'session-title') return stage === 'host.received'
  return stage === 'renderer.state.applied' ||
    stage === 'renderer.ui.committed' ||
    stage === 'attachment.buffered'
}

function componentFor(stage: DeliveryStage): DeliveryComponent {
  if (stage === 'engine.produced') return 'engine'
  if (stage.startsWith('sidecar.')) return 'sidecar'
  if (stage.startsWith('supervisor.')) return 'supervisor'
  if (stage.startsWith('host.')) return 'host'
  if (stage.startsWith('attachment.')) return 'attachment-gate'
  if (stage.startsWith('main.')) return 'ipc-bridge'
  if (stage.startsWith('preload.')) return 'preload'
  return 'renderer'
}

/**
 * `deliveredOnly` stops the chain at the preload, which is the last hop every
 * frame is unconditionally marked at (measured 2026-08-10 across 144k real
 * records: `preload.received` tracks `main.ipc.sent` one for one). The two
 * renderer stages after it are acknowledgements sent by POLICY — `App.tsx`
 * emits `renderer.ui.committed` only for the ACTIVE session and only once its
 * projection is terminal, so it is absent for essentially every conversation
 * frame. A stall verdict that read that absence as a lost frame would accuse
 * the renderer on every stall it ever reported.
 */
function firstMissing(watermarks: DeliveryWatermarks, deliveredOnly = false): string | null {
  // FD 3 loss only ever depresses the source watermarks, never inflates them,
  // so a source watermark that still EXCEEDS what arrived is trustworthy in
  // that one direction: those frames really did not reach main. The reverse
  // comparison is not evidence of anything, which is why the old chain accused
  // the sidecar of a stall whenever the diagnostics queue shed a run.
  const reached = arrived(watermarks.socketReceived, watermarks.hostReceived)
  if (watermarks.socketSent > reached) return 'supervisor.socket.received'
  // `produced` outruns arrival with no send marker to place the frame. That is
  // trustworthy about ONE thing — the frame never reached main — and silent
  // about which of the two hops swallowed it: the sidecar may never have sent
  // it, or FD 3 may have shed the send marker for a frame lost in transit. The
  // comparison cannot separate them, so naming the sidecar here was a label
  // read off absent evidence (OBSERVABILITY-MINIMUM.md §4). The watermarks that
  // travel beside this verdict still say what did and did not arrive.
  if (watermarks.produced > reached) return 'unknown'
  if (reached > watermarks.hostReceived) return 'host.received'
  if (watermarks.hostReceived > watermarks.ipcSent) return 'main.ipc.sent'
  if (watermarks.ipcSent > watermarks.preloadReceived) return 'preload.received'
  if (deliveredOnly) return null
  if (watermarks.preloadReceived > watermarks.applied) return 'renderer.state.applied'
  if (watermarks.applied > watermarks.committed) return 'renderer.ui.committed'
  return null
}

/**
 * The delivered-through verdict both non-arrival records carry. `complete` means
 * every frame the engine produced reached the renderer, which exonerates the
 * pipeline; `unknown` is the deliberate non-answer where the evidence cannot
 * separate two hops (OBSERVABILITY-MINIMUM.md §4). A named stage rides only
 * `incomplete`, so the pairing is what the export validates.
 */
function deliveryVerdict(watermarks: DeliveryWatermarks): { deliveryStatus: string; stage?: string } {
  const missing = firstMissing(watermarks, true)
  if (missing === null) return { deliveryStatus: 'complete' }
  if (missing === 'unknown') return { deliveryStatus: 'unknown' }
  return { deliveryStatus: 'incomplete', stage: missing }
}

/** Server-frame kinds are fixed protocol discriminants, not user-authored text. */
function isSafeFrameKind(value: string): boolean {
  return isServerFrameKind(value)
}

/**
 * The SDK message type an `event` frame carries, read off the frame main already
 * holds. Nothing new crosses the wire: the sidecar already ships the whole
 * `AppSessionEvent` (raw-fidelity, TRANSPORT-DECISION.md §2), so the tag is
 * derivable at every main-side mark site and `protocol.ts` stays untouched.
 * Undefined for every frame that carries no SDK message.
 */
export function deliveryMessageKindOfFrame(frame: ServerFrame): DeliveryMessageKind | undefined {
  if (frame.kind !== 'event' || frame.event.type !== 'message') return undefined
  const messageKind = frame.event.message.type
  return isDeliveryMessageKind(messageKind) ? messageKind : undefined
}
