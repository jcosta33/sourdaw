import { describe, expect, it } from 'vitest';

import { DECAY_LEVELS_DB, type DecayBand } from '../../models/DutchOvenDecay';
import { measureBandDecay } from '../measureBandDecay';

const SAMPLE_RATE = 48_000;
const TOLERANCE_SECONDS = 0.02;

/** A sine whose energy is 60 dB down `t60Seconds` after `startFrame`. */
function decayingTone(length: number, startFrame: number, frequencyHz: number, t60Seconds: number): Float32Array {
    return Float32Array.from({ length }, (_, frame) => {
        const seconds = (frame - startFrame) / SAMPLE_RATE;
        if (seconds < 0) {
            return 0;
        }
        return Math.sin(2 * Math.PI * frequencyHz * seconds) * 10 ** ((-3 * seconds) / t60Seconds);
    });
}

function mix(first: Float32Array, second: Float32Array): Float32Array {
    return first.map((sample, frame) => sample + second[frame]!);
}

function measure(signal: Float32Array, arrivalFrame: number, frequenciesHz: number[]): DecayBand[] {
    return measureBandDecay({ left: signal, right: signal, arrivalFrame }, SAMPLE_RATE, frequenciesHz);
}

function expectExponentialDecay(band: DecayBand | undefined, t60Seconds: number): void {
    for (const level of DECAY_LEVELS_DB) {
        const expected = (t60Seconds * level) / 60;
        expect(Math.abs(band!.secondsToDrop[level] - expected)).toBeLessThan(TOLERANCE_SECONDS);
    }
}

describe('measureBandDecay', () => {
    it('times each band by its own tail, from the first arrival', () => {
        const length = 4 * SAMPLE_RATE;
        const arrivalFrame = SAMPLE_RATE / 10;
        const slow = decayingTone(length, arrivalFrame, 250, 2);
        const fast = decayingTone(length, arrivalFrame, 4000, 0.5);

        const [low, high] = measure(mix(slow, fast), arrivalFrame, [250, 4000]);

        expectExponentialDecay(low, 2);
        expectExponentialDecay(high, 0.5);
    });

    it('carries a tail the window cut off on at its measured slope', () => {
        const signal = decayingTone(2.5 * SAMPLE_RATE, 0, 1000, 4);

        const [band] = measure(signal, 0, [1000]);

        expectExponentialDecay(band, 4);
    });

    it('reads a decayed high band while a low one is still sounding where the window ends', () => {
        const length = 3 * SAMPLE_RATE;
        const sustained = decayingTone(length, 0, 100, Number.POSITIVE_INFINITY);
        const fast = decayingTone(length, 0, 8000, 0.4);

        const [low, high] = measure(mix(sustained, fast), 0, [100, 8000]);

        expect(DECAY_LEVELS_DB.map((level) => low!.secondsToDrop[level])).toEqual(
            DECAY_LEVELS_DB.map(() => Number.POSITIVE_INFINITY)
        );
        expectExponentialDecay(high, 0.4);
    });
});
