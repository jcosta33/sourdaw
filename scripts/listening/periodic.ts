import { amplitudeToDb, type Channels } from './dsp';

/** Absorbs the rounding of a fractional period length to whole samples. */
const SEARCH_SAMPLES = 2;

export type PeriodicIteration = { startSeconds: number; residualDb: number };
export type PeriodicResult = { periodSamples: number; iterations: PeriodicIteration[] };

export type PeriodicOptions = { periodBeats: number; bpm: number; skipSeconds?: number };

function residualBetween(channels: Channels, first: number, second: number, length: number): number {
    let reference = 0;
    let difference = 0;
    for (const channel of channels) {
        for (let index = 0; index < length; index++) {
            const a = channel[first + index]!;
            const b = channel[second + index]!;
            reference += a * a;
            difference += (b - a) * (b - a);
        }
    }
    if (reference <= 0) {
        return difference === 0 ? amplitudeToDb(0) : 0;
    }
    return amplitudeToDb(Math.sqrt(difference / reference));
}

/**
 * Compares each full period of a looping capture with the next one.
 *
 * The period is `periodBeats * 60 / bpm` seconds, which is only meaningful in a
 * constant-tempo region. The period is rounded to whole samples; each pair is
 * tried at +-2 samples and the best fit wins, and the next pair starts where
 * the previous best-fit period ended so rounding never accumulates.
 */
export function analyzePeriodic(
    channels: Channels,
    length: number,
    sampleRate: number,
    options: PeriodicOptions
): PeriodicResult {
    const periodSamples = Math.round(((options.periodBeats * 60) / options.bpm) * sampleRate);
    if (periodSamples < 1) {
        throw new Error('Periodic period is shorter than one sample.');
    }
    const iterations: PeriodicIteration[] = [];
    let start = Math.round((options.skipSeconds ?? 0) * sampleRate);
    while (start + 2 * periodSamples - SEARCH_SAMPLES <= length) {
        let best = { shift: 0, residualDb: Number.POSITIVE_INFINITY };
        for (let shift = -SEARCH_SAMPLES; shift <= SEARCH_SAMPLES; shift++) {
            const next = start + periodSamples + shift;
            if (next < 0 || next + periodSamples > length) {
                continue;
            }
            const residualDb = residualBetween(channels, start, next, periodSamples);
            if (residualDb < best.residualDb) {
                best = { shift, residualDb };
            }
        }
        if (!Number.isFinite(best.residualDb)) {
            break;
        }
        iterations.push({ startSeconds: start / sampleRate, residualDb: best.residualDb });
        start += periodSamples + best.shift;
    }
    return { periodSamples, iterations };
}
