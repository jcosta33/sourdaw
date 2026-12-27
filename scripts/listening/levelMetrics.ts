import { amplitudeToDb, rangeRms, windowedRms } from './dsp';

const WINDOW_SECONDS = 0.05;
/** Windows below this carry no signal at all (digital silence or denormal dust). */
const NOISE_WINDOW_MIN_DBFS = -150;
const NOISE_FLOOR_PERCENTILE = 0.1;
/** The audible part of a tail ends at this level. */
const TAIL_END_DBFS = -90;
/** The tail starts once the level falls this far below the loudest window. */
const TAIL_DROP_DB = 20;

export type LevelMetrics = {
    noiseFloorDbfs: number | null;
    tailSeconds: number | null;
    endLevelDbfs: number;
};

function windowLevelsDb(mid: Float32Array, sampleRate: number): number[] {
    const frames = Math.round(WINDOW_SECONDS * sampleRate);
    return Array.from(windowedRms(mid, frames, frames), (rms) => amplitudeToDb(rms));
}

/** 10th percentile of the 50 ms window levels, ignoring windows with no signal. */
export function measureNoiseFloor(levelsDb: readonly number[]): number | null {
    const usable = levelsDb.filter((level) => level > NOISE_WINDOW_MIN_DBFS).sort((a, b) => a - b);
    if (usable.length === 0) {
        return null;
    }
    return usable[Math.floor(NOISE_FLOOR_PERCENTILE * (usable.length - 1))]!;
}

/**
 * Time between the end of the last window within 20 dB of the loudest window
 * and the end of the last window above -90 dBFS. Null when nothing is audible.
 */
export function measureTail(levelsDb: readonly number[]): number | null {
    let loudest = Number.NEGATIVE_INFINITY;
    for (const level of levelsDb) {
        loudest = Math.max(loudest, level);
    }
    let lastLoud = -1;
    let lastAudible = -1;
    for (const [index, level] of levelsDb.entries()) {
        if (level >= loudest - TAIL_DROP_DB) {
            lastLoud = index;
        }
        if (level > TAIL_END_DBFS) {
            lastAudible = index;
        }
    }
    if (lastAudible < 0) {
        return null;
    }
    return Math.max(0, lastAudible - lastLoud) * WINDOW_SECONDS;
}

export function measureLevels(mid: Float32Array, sampleRate: number): LevelMetrics {
    const levels = windowLevelsDb(mid, sampleRate);
    const endFrames = Math.round(WINDOW_SECONDS * sampleRate);
    return {
        noiseFloorDbfs: measureNoiseFloor(levels),
        tailSeconds: measureTail(levels),
        endLevelDbfs: amplitudeToDb(rangeRms(mid, mid.length - endFrames, mid.length)),
    };
}
