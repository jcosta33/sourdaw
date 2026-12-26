import { amplitudeToDb, windowedRms } from './dsp';

const FRAME_SECONDS = 0.02;
const HOP_SECONDS = 0.01;
/** Number of previous hops (50 ms) whose median level the new frame is compared with. */
const HISTORY_FRAMES = 5;
const MIN_RISE_DB = 6;
const MIN_LEVEL_DBFS = -50;
const MIN_SPACING_SECONDS = 0.05;
const MAX_LISTED_ONSETS = 2000;
/** The onset time is the first sample reaching this fraction of the frame's peak. */
const REFINE_FRACTION = 0.5;

export type OnsetMetrics = { count: number; timesSeconds: number[] };

function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)]!;
}

/** Moves a frame-start time onto the attack inside the frame. */
function refineOnset(mid: Float32Array, frameStart: number, frameLength: number): number {
    const end = Math.min(mid.length, frameStart + frameLength);
    let peak = 0;
    for (let index = frameStart; index < end; index++) {
        peak = Math.max(peak, Math.abs(mid[index]!));
    }
    for (let index = frameStart; index < end; index++) {
        if (Math.abs(mid[index]!) >= peak * REFINE_FRACTION) {
            return index;
        }
    }
    return frameStart;
}

/** Energy-flux onset detector on the mid signal. */
export function measureOnsets(mid: Float32Array, sampleRate: number): OnsetMetrics {
    const frameLength = Math.round(FRAME_SECONDS * sampleRate);
    const hop = Math.round(HOP_SECONDS * sampleRate);
    const levels = Array.from(windowedRms(mid, frameLength, hop), (rms) => amplitudeToDb(rms));
    const times: number[] = [];
    let count = 0;
    let lastOnsetSeconds = Number.NEGATIVE_INFINITY;
    for (let frame = 1; frame < levels.length; frame++) {
        const history = levels.slice(Math.max(0, frame - HISTORY_FRAMES), frame);
        if (levels[frame]! <= MIN_LEVEL_DBFS || levels[frame]! - median(history) <= MIN_RISE_DB) {
            continue;
        }
        const seconds = refineOnset(mid, frame * hop, frameLength) / sampleRate;
        if (seconds - lastOnsetSeconds < MIN_SPACING_SECONDS) {
            continue;
        }
        lastOnsetSeconds = seconds;
        count++;
        if (times.length < MAX_LISTED_ONSETS) {
            times.push(seconds);
        }
    }
    return { count, timesSeconds: times };
}
