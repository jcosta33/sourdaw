/**
 * Transport-map wire shapes shared between the live graph command contract
 * (`AudioGraphBackend.ts`) and the engine transport mirror
 * (`EngineTransportPosition.ts`).
 *
 * Hand-maintained alongside `crates/sourdaw-native/src/commands/engine_transport.rs`.
 */

/**
 * One tempo segment, in seconds on the engine clock.
 *
 * Seconds rather than frames because the renderer does not know which sample
 * rate the engine's device actually opened; the native side derives frames
 * against the rate it is running at.
 */
export type EngineTempoSegment = {
    startSeconds: number;
    beatsPerMinute: number;
};

export type EngineTimeSignatureSegment = {
    startSeconds: number;
    numerator: number;
    denominator: number;
};

export type EngineLoopRegion = {
    enabled: boolean;
    startSeconds: number;
    endSeconds: number;
    authoredBounds?: Readonly<{ startBeat: number; endBeat: number }>;
};

/** Everything the engine's transport follows, as one replacing write. */
export type EngineTransportMaps = {
    tempo: EngineTempoSegment[];
    timeSignature: EngineTimeSignatureSegment[];
    loopRegion: EngineLoopRegion | null;
};
