/** Shared pure helpers for the listening analyzer. */

export type Channels = readonly Float32Array[];

/** Level reported for digital silence; JSON cannot carry -Infinity. */
export const DB_FLOOR = -200;

/** Lists of events in a report are capped; the `count` beside them stays exact. */
export const MAX_LISTED_EVENTS = 1000;

/**
 * Level of a linear amplitude. Digital silence (zero or negative input) is the floor.
 * NaN stays NaN and +Infinity stays +Infinity so a broken measurement can never read as
 * silence or as a perfect null.
 */
export function amplitudeToDb(amplitude: number): number {
    if (Number.isNaN(amplitude)) {
        return Number.NaN;
    }
    if (!(amplitude > 0)) {
        return DB_FLOOR;
    }
    return Math.max(DB_FLOOR, 20 * Math.log10(amplitude));
}

export function dbToAmplitude(db: number): number {
    return 10 ** (db / 20);
}

/** Mean of all channels; the "mid" signal used by spectral and level analysis. */
export function mixToMono(channels: Channels, length: number): Float32Array {
    const mono = new Float32Array(length);
    if (channels.length === 0) {
        return mono;
    }
    for (const channel of channels) {
        for (let index = 0; index < length; index++) {
            mono[index] = mono[index]! + (channel[index] ?? 0);
        }
    }
    const scale = 1 / channels.length;
    for (let index = 0; index < length; index++) {
        mono[index] = mono[index]! * scale;
    }
    return mono;
}

/** RMS (linear) of each full window, computed from a prefix sum of squares. */
export function windowedRms(signal: Float32Array, windowSamples: number, hopSamples: number): Float64Array {
    if (windowSamples < 1 || hopSamples < 1 || signal.length < windowSamples) {
        return new Float64Array(0);
    }
    const prefix = new Float64Array(signal.length + 1);
    for (let index = 0; index < signal.length; index++) {
        prefix[index + 1] = prefix[index]! + signal[index]! * signal[index]!;
    }
    const count = Math.floor((signal.length - windowSamples) / hopSamples) + 1;
    const values = new Float64Array(count);
    for (let window = 0; window < count; window++) {
        const start = window * hopSamples;
        values[window] = Math.sqrt(Math.max(0, prefix[start + windowSamples]! - prefix[start]!) / windowSamples);
    }
    return values;
}

/** RMS (linear) of `signal[start, end)`. */
export function rangeRms(signal: Float32Array, start: number, end: number): number {
    const from = Math.max(0, start);
    const to = Math.min(signal.length, end);
    if (to <= from) {
        return 0;
    }
    let sum = 0;
    for (let index = from; index < to; index++) {
        sum += signal[index]! * signal[index]!;
    }
    return Math.sqrt(sum / (to - from));
}

/** Formats seconds as `m:ss.mmm`. */
export function formatTimestamp(seconds: number): string {
    const totalMs = Math.round(Math.max(0, seconds) * 1000);
    const minutes = Math.floor(totalMs / 60000);
    const remainder = totalMs % 60000;
    const wholeSeconds = Math.floor(remainder / 1000);
    const millis = remainder % 1000;
    return `${minutes}:${String(wholeSeconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
