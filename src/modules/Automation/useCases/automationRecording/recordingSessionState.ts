/**
 * Recording session state for automation recording.
 * This state is internal to the recording subsystem — not reusable elsewhere.
 *
 * The mutable session collections (active sessions, buffered points, touch
 * flags) are grouped under a single `sessionState` holder that is the one source
 * of truth. The collections are exported as bindings onto that holder and are
 * mutated in place by the recording use-cases; the holder is never reseated, so
 * there is no second view of the state that could drift from these bindings.
 * Specs that need isolation `vi.mock` this module (or clear the collections in
 * `beforeEach`); they never reseat the holder.
 */

import { type AutomationPoint } from '../../models/Automation';
// Automation-local enum (docs/architecture/03-typescript-module.md
// §Model isolation across modules). Mirrors Arrangement's AutomationMode.
type AutomationMode = 'read' | 'write' | 'touch' | 'latch' | 'off';

export type GesturePointProvenance =
    | { kind: 'baseline'; baselineSlot: number }
    | { kind: 'gesture'; baselineSlot: number | null }
    | { kind: 'peer'; baselineSlot: number | null };

export type GestureLaneSnapshot = {
    points: AutomationPoint[];
    origins: GesturePointProvenance[];
};

export type RecordingSession = {
    parameterId: string;
    trackId: string;
    startBeat: number;
    lastValue: number | null;
    /** Producer of the latest recording sample; independent of DSP runtime ownership. */
    recordingOwner?: symbol;
    /**
     * Tempo (BPM) captured when the session first records a value. Reused for
     * every subsequent value so a mid-session tempo change does not silently
     * re-time the already-recorded beats. Absent/`null` until the first value
     * lands (older sessions seeded before this field omit it entirely).
     */
    tempoAtStart?: number | null;
    /**
     * The raw playhead beat of the previous recorded value — the transport's own
     * position, before latency compensation. Compared against the next one to
     * spot a loop wrap: forward playback only ever moves this forward, so a
     * decrease is the playhead having jumped back, which ends the current pass.
     * The *raw* position is used deliberately; the compensated beat shifts with
     * PDC and would make a delay recomputation look like a wrap.
     * Absent/`null` until the first value lands.
     */
    lastRawBeat?: number | null;
    lastNativeLoopWraps?: number;
    /**
     * The compensated beat of the FIRST gesture of the current writing span —
     * where latch's overwrite begins. Tracked on the session rather than read
     * off the buffer, because a mid-pass touch release flushes the buffer empty
     * while the writing span itself continues. Reset when a pass ends (loop
     * wrap); absent/`null` until the span's first gesture lands.
     */
    passWriteStartBeat?: number | null;
    /**
     * The lane's points as they stood before the current Touch gesture began.
     * A loop wrap flushes mid-gesture, so by release the lane carries samples
     * from an earlier lap of the same gesture; the return anchor must sample
     * the curve the gesture started from, not those samples. Captured at the
     * gesture's first value and used only when the gesture ends.
     */
    gestureBaseline?: AutomationPoint[];
    /** Whether the current gesture began in Touch, even if the track mode changed since. */
    touchGesture?: boolean;
    /**
     * The live lane after the gesture's most recent flush, with each point's
     * authoritative provenance: an untouched baseline slot, a peer-owned point,
     * or a gesture point whose baseline slot is the one its actual live merge
     * claimed (or `null` when it claimed none). The next flush matches the live
     * lane against this snapshot so peer changes remain identifiable without an
     * independently merged expected lane.
     */
    gestureLaneSnapshot?: GestureLaneSnapshot;
};

export const RECORDING_MODES: ReadonlySet<AutomationMode> = new Set(['write', 'touch', 'latch']);

/** The mutable per-session recording state, grouped under the single holder. */
type RecordingSessionState = {
    /** Active recording sessions keyed by `makeKey(trackId, parameterId)`. */
    activeRecording: Map<string, RecordingSession>;
    /** Points buffered during a session, flushed to the store on release/stop. */
    pendingPoints: Map<string, AutomationPoint[]>;
    /**
     * Producer ledger for `pendingPoints`: the recording owner (or undefined
     * for ownerless samples, a class of its own) that pushed each buffered
     * point, index-for-index with the point array. Every site that creates,
     * clears, or flushes a `pendingPoints` entry keeps this aligned, so a
     * discard can remove only the discarding producer's own samples without
     * destroying points other producers recorded into the same per-key buffer.
     */
    pendingOwners: Map<string, Array<symbol | undefined>>;
    /** Keys whose parameter is currently being touched (touch/latch arm). */
    touchActive: Set<string>;
    /**
     * Each touched lane's points as they stood *before* this session's first
     * write to it, keyed by lane id. The undo entry built at stop has to diff
     * against this, not against a stop-time snapshot: a touch release flushes
     * into the lane mid-session, so by stop the store already contains the pass
     * and a stop-time "before" would produce an empty diff and no undo entry.
     */
    laneBaselines: Map<string, AutomationPoint[]>;
};

function createRecordingSessionState(): RecordingSessionState {
    return {
        activeRecording: new Map<string, RecordingSession>(),
        pendingPoints: new Map<string, AutomationPoint[]>(),
        pendingOwners: new Map<string, Array<symbol | undefined>>(),
        touchActive: new Set<string>(),
        laneBaselines: new Map<string, AutomationPoint[]>(),
    };
}

// The single source of truth for recording-session state. Holder identity is
// fixed for the module's lifetime; the collections below are mutated in place,
// never reseated, so every consumer observes the same Map/Set.
const sessionState: RecordingSessionState = createRecordingSessionState();

// Named bindings onto the single holder — the canonical collections the
// recording use-cases mutate directly (`.clear()`/`.set()`/`.get()`/`.add()`).
export const activeRecording = sessionState.activeRecording;
export const pendingPoints = sessionState.pendingPoints;
export const pendingOwners = sessionState.pendingOwners;
export const touchActive = sessionState.touchActive;
export const laneBaselines = sessionState.laneBaselines;
