/**
 * Mirror of the `engine_transport_position` and `engine_transport_set_maps`
 * native command payloads
 * (`crates/sourdaw-native/src/commands/engine_transport.rs`).
 *
 * Hand-maintained on both sides — no binding generator runs, so a change to the
 * Rust payload must land here in the same change. The Rust wire-shape test pins
 * every key below.
 */

import { type NativeGrinderModelReceipt } from './AudioGraphBackend';

/** Where the native engine's transport stands, as of its last rendered block. */
export type ClapAuxReturnReadiness = 'ready' | 'needs-latency-alignment' | 'activation-invalidated';

export type EngineTransportPosition = {
    /** String: witnessed handle; null: modern no-handle; absent: legacy/unavailable. */
    engineIncarnation?: string | null;
    /** Optional only for older in-process providers; the bridge parser emits null when unavailable. */
    captureClock?: EngineCaptureClock | null;
    captureClockQuery?: EngineCaptureClockQuery | null;
    /** Immutable native handle identity, a decimal u64 string without JSON precision loss. */
    engineId?: string;
    /** Actual callback activation/clear readback; absence is never model success. */
    grinderModels?: readonly NativeGrinderModelReceipt[];
    /**
     * False when no native engine has been started, and also false for an
     * engine that exists but whose output stream has produced no render
     * callback within the engine's stall window — a handle existing is not
     * the same as the device rendering it. In the first case every number
     * reads zero, so this flag is the only thing distinguishing a stopped
     * engine from one parked at the song start. In the second, the other
     * fields are the last values the callback published before it stalled,
     * not what anyone is currently hearing.
     */
    running: boolean;
    playing: boolean;
    /** The engine's playhead, in seconds on its own device clock. */
    positionSeconds: number;
    playheadFrame: number;
    /**
     * How many times the playhead crossed the loop end since the engine
     * started. A consumer that sees this change knows the position went
     * backwards deliberately rather than jumping.
     */
    loopWraps: number;
    /**
     * How many fenced command batches the engine has drained since it started.
     *
     * The only field that dates this reading against a command the renderer
     * sent. A native apply resolves once its batch is fenced onto the command
     * ring, not once the audio thread has drained it, so the next position may
     * still be the one from before a locate — and no position, wrap count or
     * timestamp on this reading can say which side of that locate it fell on.
     * A reading whose count has reached the `admittedBatch` an apply reported
     * was taken after that batch reached the audio thread.
     */
    batchesApplied: number;
    /** The native default input served a block for the installed monitor graph. */
    inputMonitorReady?: boolean;
    clapAuxReturnReadiness?: Readonly<Partial<Record<string, ClapAuxReturnReadiness>>>;
    /** The native snapshot explicitly supplied every return, including an empty table. */
    clapAuxReturnReadinessComplete?: true;
    tempo: number;
    timeSigNum: number;
    timeSigDenom: number;
    /**
     * The engine's held master peak, linear and never negative. `+Infinity`
     * is a reading (an output that blew up), not a malformed value.
     *
     * Alone on this reading in making no claim about *when* it was taken: the
     * engine publishes it on its own channel, and it rides this reply only
     * because the renderer already polls this command once a frame. Reading it
     * beside a position is bridge-wakeup economy, not evidence that the two
     * came from one callback.
     *
     * It measures what the engine handed the device, so a shadowed monitor
     * reads zero however loud the graph behind it is.
     */
    masterPeak: number;
    /**
     * The engine's held peak for every track strip its own registry carries,
     * keyed by track id, linear and never negative.
     *
     * Keyed by every strip the native graph knows about, not only the ones
     * this session is sounding — a strip Web Audio still owns audio for can
     * still appear here with a stale or silent reading. A reader that has not
     * confirmed the strip is this session's carried, audible strip has no
     * business trusting the number it finds under its id.
     */
    stripPeaks: Readonly<Record<string, number>>;
    /**
     * What every native Tuner body last detected, keyed by the device id the
     * project knows it by.
     *
     * Keyed by every scoring device the native graph holds, on whatever strip
     * and whether or not this session is the carrier sounding it — the same
     * law {@link EngineTransportPosition.stripPeaks} states. A reader that has
     * not confirmed the device sits on this session's carried, audible strip
     * has no business trusting the reading it finds under that id: the Web
     * Audio twin is what the musician hears then, and its own reading is the
     * true one.
     */
    tunerTelemetry: Readonly<Record<string, NativeTunerReading>>;
    /**
     * What every native Fermenter body last rendered, keyed by the device id
     * the project knows it by.
     *
     * Keyed by every Fermenter device the native graph holds, on whatever strip
     * and whether or not this session is the carrier sounding it — the same
     * law {@link EngineTransportPosition.tunerTelemetry} states. A reader that
     * has not confirmed the device sits on this session's carried, audible
     * strip has no business trusting the reading it finds under that id: the
     * Web Audio twin is what the musician hears then, and its own meter is the
     * true one.
     */
    fermenterTelemetry?: Readonly<Record<string, NativeFermenterReading>>;
};

/** One callback's exclusive-end presentation estimate, in native monotonic seconds. */
export type EngineCaptureClock = Readonly<{
    epoch: number;
    streamEpoch: number;
    sampleRate: number;
    presentationSeconds: number;
    quality: 'estimated' | 'degraded';
    /** Local measurement bracket only; null is an unknown bound, never zero hardware error. */
    uncertaintySeconds: number | null;
}>;

/** Measured inside the native query in the same epoch as the callback date. */
export type EngineCaptureClockQuery = Readonly<{
    epoch: number;
    enteredSeconds: number;
    leavingSeconds: number;
}>;

/**
 * One Tuner body's detection, as the native payload carries it.
 *
 * `active` is what says whether the rest means anything: a tuner hearing
 * nothing publishes `false` with the numbers it last held, and a panel that
 * ignored the flag would leave the needle parked on a pitch nobody is playing.
 * The reading carries no note name — that projection belongs to the renderer,
 * which spells one name for both carriers.
 */
export type NativeTunerReading = Readonly<{
    active: boolean;
    frequency: number;
    cents: number;
    confidence: number;
    noteIndex: number;
    octave: number;
    midiNote: number;
}>;

/**
 * One Fermenter body's meter and voice count, as the native payload carries it.
 *
 * `activeVoices` is the instrument's own count after the window rendered, not
 * the worklet slot's encoded-zero convention. `scope` is the fixed 128-sample
 * left-channel window; the renderer copies it into a fresh `Float32Array` for
 * the panel.
 */
export type NativeFermenterReading = Readonly<{
    activeVoices: number;
    peakL: number;
    peakR: number;
    scope: readonly number[];
}>;

/** The shape a stopped engine reports, and the shape the browser build reports. */
export const stoppedEngineTransportPosition: EngineTransportPosition = {
    captureClock: null,
    captureClockQuery: null,
    running: false,
    playing: false,
    positionSeconds: 0,
    playheadFrame: 0,
    loopWraps: 0,
    batchesApplied: 0,
    tempo: 0,
    timeSigNum: 0,
    timeSigDenom: 0,
    masterPeak: 0,
    stripPeaks: {},
    tunerTelemetry: {},
    fermenterTelemetry: {},
};

export type {
    EngineLoopRegion,
    EngineTempoSegment,
    EngineTimeSignatureSegment,
    EngineTransportMaps,
} from './EngineTransportMaps';

/** What the engine reports it did with a maps write. */
export type EngineTransportMapsApplied = {
    /** The rate the engine derived its frames against. */
    sampleRate: number;
    tempoSegments: number;
    timeSignatureSegments: number;
    /**
     * The fence number {@link EngineTransportPosition.batchesApplied} reaches
     * once this install has drained. Numbered from the same counter the graph
     * batches are numbered from, because the engine counts one stream of
     * fences whichever command published them.
     */
    admittedBatch: number;
    /**
     * Whether the engine will actually wrap. A region shorter than the engine's
     * floor is held but not honoured, so this is not an echo of the requested
     * `enabled`.
     */
    loopEnabled: boolean;
    authoredLoopFramesMatch?: boolean;
};
