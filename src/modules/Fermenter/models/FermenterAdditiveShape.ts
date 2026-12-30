import { engineCount } from './FermenterEngineCount';
import { type FermenterPatch } from './FermenterPatch';
import { REFERENCE_FREQUENCY, REFERENCE_SAMPLE_COUNT, REFERENCE_SAMPLE_RATE } from './FermenterWaveReference';

export type FermenterAdditivePatch = Pick<
    FermenterPatch,
    'additivePartials' | 'additiveTilt' | 'additiveOdd' | 'additiveInharm'
>;

const TAU = Math.fround(2 * Math.PI);
const NYQUIST = REFERENCE_SAMPLE_RATE / 2;
const SILENT_PARTIAL = Math.fround(0.0001);

function received(stored: number, lowest: number, highest: number): number {
    return Math.min(Math.fround(highest), Math.max(Math.fround(lowest), Math.fround(stored)));
}

/**
 * Amplitude of partial `number`, counted from 1. The engine's tilt follows `log2(number - 1)`, so the first
 * two partials keep their plain 1/n level whatever the tilt.
 */
function partialAmplitude(number: number, tilt: number, odd: number): number {
    const octaves = Math.fround(Math.max(Math.log2(number - 1), 0));
    const tiltFactor = Math.fround(2 ** Math.fround(Math.fround(tilt * octaves) / 6));
    const evenLevel = number % 2 === 0 ? Math.fround(1 - odd) : 1;
    const amplitude = Math.fround(Math.fround(Math.fround(1 / number) * tiltFactor) * evenLevel);
    return Math.min(1, Math.max(0, amplitude));
}

/** Two periods of the reference note from note start as the sum of the engine's partials. */
export function additiveShape(patch: FermenterAdditivePatch): Float32Array {
    const count = engineCount(patch.additivePartials, 64);
    const tilt = received(patch.additiveTilt, -6, 6);
    const odd = received(patch.additiveOdd, 0, 1);
    const stretch = received(patch.additiveInharm, 0, 0.1);

    const sums = new Float32Array(REFERENCE_SAMPLE_COUNT);
    for (let number = 1; number <= count; number += 1) {
        const stretched = Math.fround(1 + Math.fround(Math.fround(stretch * number) * number));
        const frequency = Math.fround(Math.fround(REFERENCE_FREQUENCY * number) * stretched);
        if (frequency >= NYQUIST) {
            break;
        }

        const amplitude = partialAmplitude(number, tilt, odd);
        if (amplitude < SILENT_PARTIAL) {
            continue;
        }

        const step = Math.fround(frequency / REFERENCE_SAMPLE_RATE);
        let phase = 0;
        for (let index = 0; index < sums.length; index += 1) {
            const sine = Math.fround(Math.sin(Math.fround(phase * TAU)));
            sums[index] = (sums[index] ?? 0) + Math.fround(sine * amplitude);
            phase = Math.fround(phase + step);
            if (phase >= 1) {
                phase = Math.fround(phase - 1);
            }
        }
    }

    // The engine divides by the root of the partial count it was asked for, silent partials included.
    const divisor = Math.fround(Math.sqrt(count));
    return Float32Array.from(sums, (sum) => sum / divisor);
}
