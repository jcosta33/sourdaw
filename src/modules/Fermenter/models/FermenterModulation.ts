/**
 * The modulation sources the panel shows but cannot edit, as the engine plays them (`mseg.rs`, `stepseq.rs`),
 * and the floor below which the engine leaves a modulation amount or a glide out (`voice.rs`).
 */

const ENGINE_FLOOR = 0.001;

/** Whether the engine applies a modulation amount, or glides for a time in seconds. It compares in single precision. */
export function isAboveEngineFloor(value: number): boolean {
    return Math.abs(Math.fround(value)) > Math.fround(ENGINE_FLOOR);
}

export type ContourSegment = {
    from: number;
    to: number;
    /** How long the segment takes, or null while it lasts as long as the key is down. */
    seconds: number | null;
    /** The engine's curve: 0 is straight, and the further below 0 the faster the start. */
    curve: number;
};

export const CONTOUR_SEGMENTS: readonly ContourSegment[] = [
    { from: 0, to: 1, seconds: 0.01, curve: 0 },
    { from: 1, to: 0.7, seconds: 0.2, curve: -1 },
    { from: 0.7, to: 0.7, seconds: null, curve: 0 },
    { from: 0.7, to: 0, seconds: 0.3, curve: -2 },
];

/** The level a share of the way through a segment whose curve is 0 or below. */
export function contourLevel({ from, to, curve }: ContourSegment, progress: number): number {
    return from + (to - from) * (1 - (1 - progress) ** (1 - curve));
}

/** The eight steps as they reach the pitch, from -1 to 1, without the smoothing between them. */
export const SEQUENCE_STEPS: readonly number[] = [0.6, -0.6, 0.6, -0.6, 0.6, -0.6, 0.6, -0.6];

/** How long one pass through the steps takes at a rate in steps per second. */
export function sequencePassSeconds(rate: number): number {
    return SEQUENCE_STEPS.length / rate;
}
