/**
 * Per-session server-frame replay buffer (review finding F2).
 *
 * Server frames arrive from the supervisor the moment a sidecar attaches — the
 * one-shot `ready` handshake and (in P1-0) the probe `tool_use` — which is
 * BEFORE the renderer has mounted and registered its `subscribe`, and there is
 * nothing to receive them at all after a renderer reload. A fire-and-forget
 * `webContents.send` therefore loses those frames permanently, so the renderer
 * hangs at `connecting…`, never learns its `sessionId`, and never sees the probe.
 *
 * This buffer decouples "a frame was produced" from "a renderer is attached":
 * main records every frame here, and when the renderer announces readiness it
 * replays the buffer. It is Electron-free and pure so the attachment lifecycle
 * (the hop the P1-0 tests otherwise cannot exercise) is unit-testable without an
 * Electron process.
 *
 * Retention has four tiers, one per frame kind (`FRAME_RETENTION` below):
 *
 *  - `head` — the single `ready` frame per session, a permanent head outside
 *    the replay budget (a late renderer must recover its session id).
 *  - `sticky` — the once-per-attach state snapshots the sidecar sends in one
 *    burst right after `ready` and before history replay
 *    (`app/sidecar/sidecarServer.ts` `addConnection`). Nothing re-sends them on
 *    a renderer reload — main never re-runs connect() — so an evicted one is
 *    gone until the session is respawned, and the renderer reattaches with no
 *    settings, no model/effort chip, and no permission mode. They therefore get
 *    one slot each, outside the replay budget, replaced (never appended) by a
 *    later snapshot of the same kind, and replayed in the order they first
 *    arrived, which is the order the sidecar deliberately sends them in.
 *  - `ring` — transcript `event` traffic, transcript reset barriers,
 *    request-scoped replies, and lifecycle. Bounded by BOTH count and serialized UTF-8 JSON
 *    bytes; oldest evicted until both limits hold, and a frame larger than the
 *    whole byte budget is not retained. One `event` frame is exempt from
 *    retention entirely — a `recovered` one, see `record` (B2) — and a
 *    finished stream's `stream_event` partials are COMPACTED out of it, see
 *    `record` (stream compaction).
 *  - `preview` — generated-image bytes, keyed by tool-use id and bounded by
 *    their own byte budget. A preview can be larger than the transcript ring;
 *    keeping it outside that ring prevents one image from erasing the result
 *    event it must correlate with after a renderer reload.
 *
 * Sticky storage is bounded by construction: one slot per `sticky` kind in the
 * table, so it can never grow into a second unbounded store. Any
 * eviction/omission inserts one synthetic error boundary between the sticky
 * frames and the retained ring, so consumers cannot mistake a lossy replay
 * for complete history.
 */

import {
  PROTOCOL_VERSION,
  PREVIEW_REPLAY_TRUNCATION_REQUEST_ID,
  REPLAY_BUFFER_TRUNCATION_REQUEST_ID,
  type ServerFrame,
  type SessionId,
} from '../shared/protocol.js'
import { MAX_OUTBOUND_FRAME_BYTES } from '../shared/limits.js'
import { serializedServerFrameUtf8Bytes } from './serverFrameBytes.js'
import { shareToolResultStrings } from '../shared/shareToolResultStrings.js'

/**
 * Default cap on retained `ring` frames per session (`head`/`sticky` are
 * outside it).
 *
 * Sized from MEASURED sessions, 2026-07-27. The previous 512 dated from the
 * P1-0 walking skeleton, when a whole session was a handshake plus one probe
 * tool call; it was never re-measured against real traffic. Six real sessions
 * in this repo's own transcript store held 223–1,413 finished messages
 * (assistant/user/system) for 1.3–4.2 MB on the wire, and each message is
 * several frames once streamed partials are counted — so 512 ran out at
 * roughly a QUARTER of one working session, which is what the operator hit.
 *
 * The count is therefore raised until the BYTE budget below is what actually
 * binds: memory is the thing worth bounding, and a frame tally sitting far
 * beneath the byte ceiling only ever truncates early without saving anything.
 *
 * That intent did NOT hold until 2026-09-02, and the reason was streaming: the
 * partials measured across the operator's 179 transcript caches were 95% of the
 * ring's frames, so this count bound at roughly 210 finished messages with
 * megabytes of the byte budget unspent — the inversion the paragraph above was
 * written to prevent. The fix is the compaction in `record`, not a bigger count;
 * with partials gone the corpus maximum is 2,988 records per session, so 8,000
 * is now unreachable and stands purely as a backstop.
 *
 * The bound this costs is the ELECTRON MAIN process, not an engine process: the
 * engines are N separate processes, while `FrameReplayBuffer.sessions` is one
 * Map in main. Each open session can retain 16 MiB of serialized ring JSON held
 * as parsed objects, plus the separately bounded 32 MiB generated-image preview
 * tier below. The number of live sessions is bounded by `MAX_LIVE_SESSIONS`.
 */
export const DEFAULT_MAX_BUFFERED_FRAMES = 8_000
/**
 * Default UTF-8 JSON byte budget for retained `ring` frames, per session.
 *
 * 8 → 16 MiB on 2026-09-02, and deliberately only AFTER the stream compaction in
 * `record` landed: before it, 16 MiB bought about 420 finished messages because
 * partials ate 78% of the bytes, and the frame count bound first anyway. With
 * partials compacted out, a finished message serializes to p50 1,341 B / mean
 * 4,252 B across the same 179-cache corpus, so 16 MiB holds roughly 3,950 of
 * them at the mean — enough that every transcript in the operator's last 14 days
 * replays whole on a renderer reload and in a relaunch preview.
 *
 * `MAX_TRANSCRIPT_CACHE_BYTES` (app/main/transcriptCache.ts) is derived from this
 * and follows it. `MAX_HISTORY_REPLAY_BYTES` (4 MiB) deliberately does NOT: every
 * replayed row stays mounted for the pane's life, its per-row cost is unmeasured,
 * and the replay-below-ring invariant in `app/shared/limits.ts` needs the
 * headroom this widens.
 */
export const DEFAULT_MAX_BUFFERED_BYTES = 16 * 1024 * 1024
/**
 * Generated-image previews use a separate per-session budget. Matching the
 * outbound frame cap guarantees that any preview delivered live can occupy the
 * bounded replay slot without consuming the transcript ring.
 */
export const DEFAULT_MAX_BUFFERED_PREVIEW_BYTES = MAX_OUTBOUND_FRAME_BYTES
/** Max retained generated-image preview frames per live session. */
export const DEFAULT_MAX_BUFFERED_PREVIEWS = 32

type FrameRetention = 'head' | 'sticky' | 'ring' | 'preview' | 'none'

/**
 * Retention tier per frame kind. Exhaustive by construction — a
 * `Record<ServerFrame['kind'], …>` makes tsc fail when the protocol union
 * grows, so a NEW once-per-attach snapshot has to be classified here instead of
 * silently landing in the evictable ring (the defect this table fixes).
 *
 * `sticky` lists exactly the once-per-attach state frames, in the send order of
 * `SidecarServer.addConnection`. A few of them also re-broadcast on change
 * (settings / run-controls / accounts / goal / tasks / workers /
 * workspace-trust / remoteSettings / permission.context / queued-prompts); a
 * re-broadcast replaces the slot's value and keeps its original position,
 * because these are point-in-time state a reader applies wholesale, not
 * transcript rows whose position carries meaning.
 *
 * `ring` covers transcript traffic (`event` and `transcript.reset`), request-scoped replies
 * (`*.result`, `pong`, `error`), `lifecycle`, and the
 * two kinds this buffer never sees: `session-title` (main consumes it and
 * relays it to the durable registry, `main.ts:674`) and `sessions.snapshot`
 * (catalog decision #4 — a main-supervised worker owns the catalog, the sidecar
 * no longer emits it on attach).
 *
 * `none` covers frames forwarded live only and never retained for replay
 * (`context-breakdown.snapshot`: an expensive, on-demand estimate that reloads
 * should not replay stale; reopening the popover queries the sidecar cache).
 */
const FRAME_RETENTION: Record<ServerFrame['kind'], FrameRetention> = {
  'question.result': 'none',
  'work.status': 'none',
  'lid.work': 'none',
  ready: 'head',
  'history.replay.complete': 'none',
  // Branch availability must survive renderer reload independently of the
  // evictable main transcript and its prefix-recovery completion.
  'history.availability': 'sticky',
  // Main consumes these operation acknowledgements before renderer forwarding.
  // Replaying them must never admit work or reconcile a saved operation.
  'workspace.handoff.result': 'none',
  'workspace.handoff.state': 'none',

  'permission.context': 'sticky',
  'settings.snapshot': 'sticky',
  'agent-config.snapshot': 'sticky',
  'thread-goal.snapshot': 'sticky',
  'tasks.snapshot': 'sticky',
  'workers.snapshot': 'sticky',
  'lease.snapshot': 'sticky',
  'run-controls.snapshot': 'sticky',
  'inline-command.snapshot': 'sticky',
  // On-demand snapshot: forwarded live, not retained in replay buffer.
  'context-breakdown.snapshot': 'none',
  'accounts.snapshot': 'sticky',
  'workspace-trust.snapshot': 'sticky',
  'diagnostics.snapshot': 'sticky',
  'diagnostics.facts': 'sticky',
  'remoteSettings.snapshot': 'sticky',
  'slash-catalog.snapshot': 'sticky',
  // Sticky, not ring: this is the list of messages waiting for the running
  // response, applied wholesale and replaced by the next one. A reload during a
  // long turn would otherwise lose the rows for messages the user has already
  // sent, putting them back in the state D1a exists to fix — invisible.
  //
  // What makes that classification correct rather than merely safe is that the
  // slot's value is always replaced by a LATER list for the same session — but
  // the sidecar does NOT republish on every change: a change with no connection
  // open is deliberately not published at all, so its own list can move on while
  // this slot still holds the last one it sent. The corrective is at attach,
  // where the sidecar re-sends its current list (including the EMPTY one) if the
  // last list it published was not empty. On a fresh session with nothing ever
  // waiting there is no frame and no slot, which is also correct.
  'queued-prompts.snapshot': 'sticky',
  // Ring, with the same request-scoped reasoning as the `*.result` frames below:
  // it answers ONE submit, addressed to a correlation id the renderer minted, so
  // a reader that did not mint it has nothing to do with it. A replayed one is
  // inert for the same reason (a reload starts with no retained submits).
  'submit.result': 'ring',

  event: 'ring',
  'transcript.reset': 'ring',
  'generated-image-preview': 'preview',
  pong: 'ring',
  error: 'ring',
  lifecycle: 'ring',
  'session-title': 'ring',
  'sessions.snapshot': 'ring',
  'task-control.result': 'ring',
  'run-control.result': 'ring',
  'session-action.result': 'ring',
  'account.result': 'ring',
  'workspace.trust.result': 'ring',
  'remoteSettings.result': 'ring',
  'settings.result': 'ring',
  // Ring, with the same request-scoped reasoning as its `*.result` siblings, and
  // deliberately NOT sticky: it is the answer to one recall the user asked for,
  // not state a fresh reader should be brought up to date on. Pinning it would
  // hand the recalled text back to every later attach, long after the user
  // resent or discarded it. The renderer additionally ignores a replayed result
  // it did not mint the requestId for, so an evicting ring is the only thing
  // this classification has to get right.
  'prompt-recall.result': 'ring',
  // Ring for the same reason: this answers one send-now request, while the queue
  // state it acted on is already represented by the sticky queued snapshot.
  'prompt-force.result': 'ring',
  // Ring, same request-scoped reasoning: it closes ONE load-earlier the user
  // asked for, addressed to a requestId that reader minted. The messages it
  // completes ride `event` frames and are retained as transcript traffic like
  // every other event; pinning the completion itself would replay a finished
  // answer to every later attach.
  'history.loadEarlier.result': 'ring',
  // Sticky, per HOST-REQUEST-PLANE §5: point-in-time state a reader applies
  // wholesale and the next frame replaces, exactly like the snapshots above.
  // Nothing re-sends it on a renderer reload — the sidecar emits it at attach
  // and then only on a real change — so an evicted one would leave main's
  // per-row presence blank until the peer's next turn boundary, which is
  // precisely the window `peers.list` exists to answer for.
  activity: 'sticky',
  // Ring, and deliberately UNREACHABLE — the third kind this buffer never sees
  // (`session-title` and `sessions.snapshot` above are the other two).
  //
  // `host.request` is consumed by MAIN, not by the renderer: it carries a
  // model-authored request payload, and `wireRendererBridge` returns on it
  // before the attachment gate for the same reason it returns on
  // `session-title`. So `record` is never called with one, and this entry
  // exists only because `FRAME_RETENTION` is a total `Record` — the property
  // that makes a new outbound kind impossible to land silently in the evictable
  // ring. Ring rather than `sticky`/`head` on purpose: those two tiers pin a
  // slot outside the replay budget and would be a live memory claim if the
  // intercept were ever removed, whereas a ring entry degrades to ordinary
  // evictable traffic. It is not evidence the frame may be forwarded; the
  // intercept is what makes that true, and `peerRequestPlane.test.ts` holds it.
  'host.request': 'ring',
}

/** The once-per-attach kinds that survive ring eviction, for tests + callers. */
export const STICKY_FRAME_KINDS: readonly ServerFrame['kind'][] = (
  Object.keys(FRAME_RETENTION) as ServerFrame['kind'][]
).filter(kind => FRAME_RETENTION[kind] === 'sticky')

// Keep a number per finished frame. Only partials need a stream key, and
// only until the stream stops. Both are captured at admission because the
// caller can reuse a frame object and snapshots expose the original frames.
type RingCharge = number | { bytes: number; streamKey: string }

type SessionEntry = {
  ready: ServerFrame | null
  questionSnapshot: ServerFrame | null
  turnRest: ServerFrame | null
  /**
   * One slot per `sticky` kind. Keyed by kind so a later snapshot REPLACES the
   * earlier one; a `Map` because re-setting an existing key keeps its original
   * insertion position, which is what preserves the sidecar's deliberate
   * attach-burst order across a replay.
   */
  sticky: Map<ServerFrame['kind'], ServerFrame>
  recent: ServerFrame[]
  /** One charge per recent frame, kept in the same order. */
  charges: RingCharge[]
  recentBytes: number
  partialCount: number
  previews: Map<
    string,
    { frame: Extract<ServerFrame, { kind: 'generated-image-preview' }>; bytes: number }
  >
  previewBytes: number
  truncated: boolean
  previewTruncated: boolean
}

// Rereading a file can repeat a large payload across many sessions. The
// replay buffers own the strings. Slots borrow their containing objects weakly,
// so eviction or a closed session can still release the last copy.
function replayTextPool() {
  const slots = new Array<{ owner: WeakRef<object>; key: PropertyKey } | undefined>(2048)
  return <T extends object>(record: T, field: keyof T): T => {
    const text: unknown = Object.getOwnPropertyDescriptor(record, field)?.value
    if (typeof text !== 'string' || text.length < 4096) return record
    let hash = text.length
    for (let i = 0; i < 16; i++) {
      hash = Math.imul(hash ^ text.charCodeAt(Math.floor(i * (text.length - 1) / 15)), 16777619)
    }
    const index = (hash ^ (hash >>> 16)) & (slots.length - 1)
    const slot = slots[index]
    const owner = slot?.owner.deref()
    const previous: unknown = slot && owner && Object.getOwnPropertyDescriptor(owner, slot.key)?.value
    // A sample only selects a candidate. Keep this frame's IDs and metadata
    // even on an exact textual match, and leave the live frame untouched.
    const entry = previous === text ? { ...record, [field]: previous } : record
    slots[index] = { owner: new WeakRef(entry), key: field }
    return entry
  }
}

export class FrameReplayBuffer {
  private readonly reuseText = replayTextPool()
  private readonly sessions = new Map<SessionId, SessionEntry>()

  constructor(
    private readonly maxRecent: number = DEFAULT_MAX_BUFFERED_FRAMES,
    private readonly maxRecentBytes: number = DEFAULT_MAX_BUFFERED_BYTES,
    private readonly maxPreviewBytes: number = DEFAULT_MAX_BUFFERED_PREVIEW_BYTES,
    private readonly maxPreviews: number = DEFAULT_MAX_BUFFERED_PREVIEWS,
  ) {}

  /**
   * Record one frame. The `ready` head and each once-per-attach snapshot kind
   * replace their own slot; everything else ring-buffers. Return the measured
   * JSON size when available for the gate's synchronous replay budget.
   */
  record(sessionId: SessionId, frame: ServerFrame): number | undefined {
    let entry = this.sessions.get(sessionId)
    if (!entry) {
      entry = {
        ready: null,
        questionSnapshot: null,
        turnRest: null,
        sticky: new Map(),
        recent: [],
        charges: [],
        recentBytes: 0,
        partialCount: 0,
        previews: new Map(),
        previewBytes: 0,
        truncated: false,
        previewTruncated: false,
      }
      this.sessions.set(sessionId, entry)
    }
    const retention = FRAME_RETENTION[frame.kind]
    if (frame.kind === 'event' && frame.event.type === 'question.snapshot') {
      entry.questionSnapshot = frame
      return
    }
    if (frame.kind === 'event' && frame.event.type === 'turn.status' && frame.event.activeTurn) {
      entry.turnRest = null
    }
    if (frame.kind === 'event' && frame.event.type === 'turn.persistent') {
      entry.turnRest = frame
      return
    }
    if (retention === 'none') {
      return
    }
    // This verdict describes recovered rows that the ring deliberately drops.
    // Keep the initial availability snapshot for the retained view on reload.
    if (frame.kind === 'history.availability' && frame.recovered === true) return
    if (frame.kind === 'transcript.reset') {
      entry.sticky.delete('history.availability')
      entry.sticky.delete('inline-command.snapshot')
      entry.recent = []
      entry.charges = []
      entry.recentBytes = 0
      entry.partialCount = 0
      entry.truncated = false
      entry.previews.clear()
      entry.previewBytes = 0
      entry.previewTruncated = false
    }
    if (retention === 'head') {
      // A new attach may belong to a replacement execution generation.
      entry.sticky.delete('inline-command.snapshot')
      entry.ready = frame
      entry.questionSnapshot = null
      entry.turnRest = null
      return
    }
    if (retention === 'sticky') {
      // An inspector result includes the earlier facts. Replay only the
      // latest state, including when a replacement process starts fresh.
      const key = frame.kind === 'diagnostics.facts' ? 'diagnostics.snapshot' : frame.kind
      entry.sticky.set(key, frame)
      return
    }
    if (retention === 'preview') {
      if (frame.kind !== 'generated-image-preview') return
      const frameBytes = serializedServerFrameUtf8Bytes(frame)
      const existing = entry.previews.get(frame.toolUseId)
      if (existing) {
        entry.previewBytes -= existing.bytes
        entry.previews.delete(frame.toolUseId)
      }
      if (frameBytes > this.maxPreviewBytes) {
        entry.previewTruncated = true
        return frameBytes
      }
      entry.previews.set(frame.toolUseId, { frame, bytes: frameBytes })
      entry.previewBytes += frameBytes
      while (
        entry.previews.size > this.maxPreviews ||
        entry.previewBytes > this.maxPreviewBytes
      ) {
        const oldest = entry.previews.entries().next().value
        if (!oldest) break
        const [toolUseId, retained] = oldest
        entry.previews.delete(toolUseId)
        entry.previewBytes -= retained.bytes
        entry.previewTruncated = true
      }
      return frameBytes
    }
    // B2 (decisions/HISTORY-LOAD-EARLIER.md). Recovered history is NOT retained.
    //
    // It cannot be discriminated in `FRAME_RETENTION` above: that table is keyed
    // by frame KIND, and a recovered frame and a restore replay are both
    // `event`. So the decision lives here, where the ring decides to retain, and
    // the table's exhaustiveness tripwire is left alone.
    //
    // The ring evicts oldest-BY-ARRIVAL, and recovered frames are the oldest
    // messages arriving LAST. Retaining them would evict live frames from the
    // middle of the session while keeping ancient ones, so a renderer reload
    // would replay a transcript with a hole in it — strictly worse than the
    // contiguous tail the boundary row promises. Recovered history is
    // re-fetchable from disk on demand, so dropping it costs one more click and
    // keeps every retained tail contiguous.
    //
    // Mark the retained view incomplete even without ring eviction. Main must
    // stamp its oldest retained message as the next view anchor after reload;
    // otherwise a sidecar that previously reached disk head would answer from
    // its completeness latch forever while this renderer still lacks the
    // intentionally unretained recovered prefix.
    if (frame.kind === 'event' && frame.recovered === true) {
      entry.truncated = true
      return
    }
    // A completion verdict is meaningful only alongside the recovered prefix
    // that produced it. Replaying it alone would clear the renderer boundary
    // over the retained tail and hide the route back to disk.
    if (frame.kind === 'history.loadEarlier.result') return

    // Stream compaction (2026-09-02 assessment §4, §5 item 2). The desktop runs
    // the engine with `includePartialMessages`, so every streamed token arrives
    // as its own `stream_event` frame BESIDE the finished message it is a
    // partial of. Measured across the operator's 179 transcript caches those
    // partials are 95% of the ring's frames and 78% of its bytes, which is why
    // the 8,000-frame count bound at ~210 real messages instead of the byte
    // budget the sizing comment above intended.
    //
    // A partial is only worth retaining while its message is still arriving: a
    // reload mid-turn has to redraw the half-written block. Once the message has
    // fully stopped the finished `assistant` frames say everything the partials
    // did, so the partials are dropped from the ring.
    //
    // WHERE THE BOUNDARY LANDS, and why it is not the first `assistant` frame:
    // the provider loop yields one `assistant` message per `content_block_stop`
    // and only reaches `message_stop` later (`src/services/api/claude.ts`), while
    // the renderer's projector opens a stream on `message_start`, needs that id
    // for every later delta, and closes it on `message_stop`
    // (`app/renderer/src/transcriptProjector.ts` `projectStreamEvent`).
    // Compacting at the first `assistant` would therefore strip the
    // `message_start` a SECOND block's deltas require after a reload, and the
    // second block would stream into nothing. So the boundary is the stream's
    // own `message_stop`, or failing that the turn's `result`; an interrupted
    // stream keeps its partials until one of those arrives.
    //
    // Keyed by stream because a subagent's stream and the main loop's can be
    // open at once and a stop must close only its own. Every partial measured on
    // this wire carries `parent_tool_use_id: null` (assessment §10.2), so the
    // keyed branch is a correctness guard rather than an observed case.
    //
    // Deliberately NOT marking `entry.truncated`: nothing a reader can see was
    // lost. The finished messages are all still here, which is the opposite of
    // what the boundary row reports.
    const partial = streamPartialOf(frame)
    if (partial?.stopsStream) {
      dropStreamPartials(entry, partial.streamKey)
      return
    }
    const resultKey = turnResultStreamKey(frame)
    if (resultKey !== null) {
      // A top-level result ends the whole turn, subagent streams included.
      dropStreamPartials(entry, resultKey === TOP_LEVEL_STREAM_KEY ? null : resultKey)
    }

    const frameBytes = serializedServerFrameUtf8Bytes(frame)
    if (frameBytes > this.maxRecentBytes) {
      // Drop ONLY the oversized frame. `MAX_OUTBOUND_FRAME_BYTES` (32 MiB) is
      // deliberately four times this ring's default budget so a base64 image or
      // a large tool result still reaches the renderer, which makes this branch
      // reachable in a healthy session — clearing the ring here would erase an
      // entire session's replayable transcript (and, via `persistTranscriptCache`,
      // its at-rest preview) because one frame was big.
      entry.truncated = true
      return frameBytes
    }

    entry.recent.push(shareToolResultStrings(frame, this.reuseText))
    entry.charges.push(partial ? { bytes: frameBytes, streamKey: partial.streamKey } : frameBytes)
    entry.recentBytes += frameBytes
    if (partial) entry.partialCount++
    while (
      entry.recent.length > this.maxRecent ||
      entry.recentBytes > this.maxRecentBytes
    ) {
      const charge = entry.charges.shift()
      if (charge === undefined) break
      entry.recent.shift()
      entry.recentBytes -= typeof charge === 'number' ? charge : charge.bytes
      if (typeof charge !== 'number') entry.partialCount--
      entry.truncated = true
    }
    return frameBytes
  }

  /**
   * Everything a freshly-attached (or reloaded) renderer must receive to catch
   * up, in delivery order: each session's `ready` head first, then its buffered
   * frames. P1-0 has one session; the shape is already N-session ready.
   * Concatenates `snapshotSession` so the two can never drift apart.
   */
  snapshot(): ServerFrame[] {
    const frames: ServerFrame[] = []
    for (const sessionId of this.sessions.keys()) {
      frames.push(...this.snapshotSession(sessionId))
    }
    return frames
  }

  /**
   * One session's frames in delivery order: its `ready` head, then its sticky
   * once-per-attach snapshots in first-arrival order, then the truncation marker
   * if lossy, then its buffered recent frames and generated-image previews —
   * the single-session slice of `snapshot()`. Preview-after-result ordering is
   * intentional; the renderer projector supports either arrival order. Empty
   * when the session was never buffered.
   * Used by the transcript-cache persist path (IS-A); the permanent `ready` head
   * is INCLUDED here (like `snapshot()`) and dropped by the cache's `distill`
   * allowlist, so the ready-drop decision lives in exactly one place — the same
   * allowlist drops every sticky snapshot, so none of them reach a cached
   * transcript.
   */
  snapshotSession(sessionId: SessionId): ServerFrame[] {
    const entry = this.sessions.get(sessionId)
    if (!entry) return []
    const frames: ServerFrame[] = []
    if (entry.ready) frames.push(entry.ready)
    frames.push(...entry.sticky.values())
    if (entry.truncated) {
      frames.push(
        replayTruncationFrame(sessionId, retainedMessageCount(entry.recent)),
      )
    }
    frames.push(...entry.recent)
    if (entry.questionSnapshot) frames.push(entry.questionSnapshot)
    if (entry.turnRest) frames.push(entry.turnRest)
    if (entry.previewTruncated) {
      frames.push(previewReplayTruncationFrame(sessionId))
    }
    frames.push(...Array.from(entry.previews.values(), retained => retained.frame))
    return frames
  }

  /**
   * The uuid of the oldest transcript message this session's ring still holds —
   * the anchor main stamps onto an outbound `history.loadEarlier`
   * (decisions/HISTORY-LOAD-EARLIER.md §The view anchor).
   *
   * Returned ONLY when the ring is lossy. A whole ring tells the sidecar
   * nothing it does not already know: the reader holds everything main was ever
   * handed for the session, which is exactly what the sidecar's own
   * per-connection anchor already describes. A lossy one is the case the
   * sidecar cannot see — its idea of what this reader holds is now older than
   * what a reloaded pane would rebuild from this ring — so that, and only that,
   * is worth a byte on the wire and a disk read at the far end.
   *
   * "Message" here means what the display transcript on disk means by it: a
   * `user` or `assistant` frame carrying a uuid. Streamed partials are excluded
   * for the same reason `retainedMessageCount` excludes them (they are pieces
   * of a message, not one), and `result`/`system` frames because the engine's
   * display projection does not emit them — an anchor the deeper read cannot
   * find is a refusal, so it must be a uuid that read is certain to contain.
   *
   * Top-level frames only. The deeper read splices each subagent's steps right
   * after the tool use that launched it, but a background run's steps arrive
   * later, after parent frames the read places below them. Anchored on such a
   * step, "everything above the anchor" would skip those parent frames for good.
   */
  viewAnchorUuid(sessionId: SessionId): string | undefined {
    const entry = this.sessions.get(sessionId)
    if (!entry || !entry.truncated) return undefined
    for (const frame of entry.recent) {
      if (isNestedMessageFrame(frame)) continue
      const uuid = displayMessageUuid(frame)
      if (uuid !== undefined) return uuid
    }
    return undefined
  }

  /** A lossy retained view can have no message UUID left to use as an anchor. */
  viewTruncated(sessionId: SessionId): boolean {
    return this.sessions.get(sessionId)?.truncated ?? false
  }

  /** Forget a session's buffer (e.g. its sidecar was torn down). */
  clearSession(sessionId: SessionId): void {
    this.sessions.delete(sessionId)
  }

  /** Forget every session's buffer (e.g. the desktop host was torn down). */
  clear(): void {
    this.sessions.clear()
  }
}

export function isReplayTruncationFrame(
  frame: ServerFrame | undefined,
): boolean {
  return (
    frame?.kind === 'error' &&
    frame.requestId === REPLAY_BUFFER_TRUNCATION_REQUEST_ID
  )
}

export function isPreviewReplayTruncationFrame(
  frame: ServerFrame | undefined,
): boolean {
  return (
    frame?.kind === 'error' &&
    frame.requestId === PREVIEW_REPLAY_TRUNCATION_REQUEST_ID
  )
}

/**
 * The stream key of a top-level (non-subagent) stream. `parent_tool_use_id` is
 * `null` on every partial this wire has been measured carrying, so this is the
 * only key a real session uses today.
 */
const TOP_LEVEL_STREAM_KEY = ''

function streamKeyOf(parentToolUseId: unknown): string {
  return typeof parentToolUseId === 'string' && parentToolUseId.length > 0
    ? parentToolUseId
    : TOP_LEVEL_STREAM_KEY
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The stream a `stream_event` frame belongs to, and whether this frame is that
 * stream's terminator — `null` when the frame is not a streamed partial at all.
 * The inner `event` is `unknown` on the SDK type, so it is narrowed at runtime
 * rather than cast.
 */
function streamPartialOf(
  frame: ServerFrame,
): { streamKey: string; stopsStream: boolean } | null {
  if (frame.kind !== 'event') return null
  if (frame.event.type !== 'message') return null
  const message = frame.event.message
  if (message.type !== 'stream_event') return null
  const streamed: unknown = message.event
  return {
    streamKey: streamKeyOf(message.parent_tool_use_id),
    stopsStream: isRecord(streamed) && streamed.type === 'message_stop',
  }
}

/**
 * The stream key a finished `result` message closes, or `null` when the frame is
 * not a result. The fallback boundary: a stream the provider never stopped (an
 * abort, a dropped connection) still has its partials compacted once the turn
 * they belong to is over.
 */
function turnResultStreamKey(frame: ServerFrame): string | null {
  if (frame.kind !== 'event') return null
  if (frame.event.type !== 'message') return null
  const message = frame.event.message
  if (message.type !== 'result') return null
  return streamKeyOf(message.parent_tool_use_id)
}

/**
 * Compact in place, preserving arrival order. A null key closes all streams.
 * Only retained entries carry a charge, so eviction and a later stop cannot
 * subtract the same partial twice.
 */
function dropStreamPartials(entry: SessionEntry, streamKey: string | null): void {
  if (entry.partialCount === 0) return
  let kept = 0
  for (let i = 0; i < entry.recent.length; i++) {
    const charge = entry.charges[i]
    if (typeof charge !== 'number' && (streamKey === null || charge.streamKey === streamKey)) {
      entry.recentBytes -= charge.bytes
      entry.partialCount--
      continue
    }
    if (kept !== i) {
      entry.recent[kept] = entry.recent[i]
      entry.charges[kept] = charge
    }
    kept++
  }
  entry.recent.length = kept
  entry.charges.length = kept
}

/**
 * How many MESSAGES survived in the ring, which is not how many frames did.
 *
 * The ring budget is spent by everything that rides it: lifecycle, pongs,
 * request-scoped results, and — while a stream is still open — one
 * `stream_event` frame per delta alongside the finished assistant message.
 * Reporting `recent.length` as a message count therefore overstated it, on a
 * chatty session by several times (2026-08-19 review, finding 3). The retained
 * count varies per session because the BYTE budget is what actually binds
 * (re-measured 2026-09-02 over 179 caches: mean retained message 4,267 B against
 * a 2,097 B count/byte crossover), so it is counted here at the moment of the
 * cut and never derived from a constant.
 *
 * Still true after stream compaction, and still load-bearing: an OPEN stream's
 * partials are in the ring by design, and a partial is a piece of a message the
 * ring also holds in full, so counting it would double-count that message rather
 * than measure history.
 */
function retainedMessageCount(frames: readonly ServerFrame[]): number {
  let retained = 0
  for (const frame of frames) {
    if (frame.kind !== 'event') continue
    if (frame.event.type !== 'message') continue
    if (frame.event.message.type === 'stream_event') continue
    retained += 1
  }
  return retained
}

/**
 * The uuid a frame contributes to the display transcript, or `undefined` when it
 * contributes none. Deliberately narrow: only the two message types the engine's
 * display projection emits (`toSDKMessages`, via `projectResumedHistory`), so an
 * anchor built from this is a uuid the sidecar's deeper read can actually find.
 */
function isNestedMessageFrame(frame: ServerFrame): boolean {
  if (frame.kind !== 'event' || frame.event.type !== 'message') return false
  const parent: unknown = frame.event.message.parent_tool_use_id
  return typeof parent === 'string' && parent.length > 0
}

function displayMessageUuid(frame: ServerFrame): string | undefined {
  if (frame.kind !== 'event') return undefined
  if (frame.event.type !== 'message') return undefined
  const message = frame.event.message
  if (message.type !== 'user' && message.type !== 'assistant') return undefined
  const uuid: unknown = message.uuid
  return typeof uuid === 'string' && uuid.length > 0 ? uuid : undefined
}

function replayTruncationFrame(
  sessionId: SessionId,
  retained: number,
): ServerFrame {
  return {
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    requestId: REPLAY_BUFFER_TRUNCATION_REQUEST_ID,
    code: 'internal_error',
    message: `Only the ${retained} most recent messages are shown.`,
    retryable: false,
  }
}

function previewReplayTruncationFrame(sessionId: SessionId): ServerFrame {
  return {
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    requestId: PREVIEW_REPLAY_TRUNCATION_REQUEST_ID,
    code: 'internal_error',
    message: 'Some earlier generated image previews are no longer available.',
    retryable: false,
  }
}
