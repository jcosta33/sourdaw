import { beforeAll, describe, expect, it } from 'vitest';

import {
    DECAY_BAND_FREQUENCIES_HZ,
    type DecayBand,
    type DecayEngineHost,
    type DutchOvenDecay,
} from '../../models/DutchOvenDecay';
import { shippedWasmModule } from '../../testing/shippedWasmModules';
import { initSync, ProofChamberInstance } from '../../wasm/proof_chamber.js';
import { computeDutchOvenDecay } from '../computeDutchOvenDecay';

const SAMPLE_RATE = 48_000;
/** The engine and the measure are deterministic; this only absorbs harmless numeric drift. */
const TOLERANCE_RATIO = 0.03;
const RENDER_TIMEOUT_MS = 30_000;

const PLATE = {
    algorithm: 0,
    mix: 0.3,
    decay: 0.5,
    damping: 0.3,
    predelay: 15,
    size: 0.75,
    mod_rate: 1,
    mod_depth: 0.3,
    diffusion: 0.75,
    high_cut: 12_000,
    low_cut: 80,
    width: 1,
    freeze: 0,
    shimmer: 0,
    shimmer_amount: 0.2,
    shimmer_pitch: 1,
    gravity: 0.5,
    saturation: 0,
    saturation_type: 0,
    early_late: 0.4,
    density: 1,
    vintage: 0,
    fdn_damping_version: 2,
};
const CATHEDRAL = { ...PLATE, size: 1, decay: 0.85, damping: 0.2, diffusion: 0.9, mod_depth: 0.4, predelay: 40 };
const FDN_8 = { ...PLATE, algorithm: 1 };

/** `[frequency in Hz, seconds to -20 dB, seconds to -60 dB]`. */
type Reading = readonly [number, number, number];

const CASES: ReadonlyArray<readonly [string, Record<string, number>, readonly Reading[]]> = [
    [
        'the default plate',
        PLATE,
        [
            [100, 0.488, 1.878],
            [1000, 0.435, 1.819],
            [8000, 0.35, 1.417],
        ],
    ],
    [
        'the default plate with 20% shimmer',
        { ...PLATE, shimmer: 1 },
        [
            [100, 0.456, 1.596],
            [1000, 0.387, 1.628],
            [8000, 0.323, 1.305],
        ],
    ],
    [
        'a cathedral plate',
        CATHEDRAL,
        [
            [100, 2.136, 7.852],
            [1000, 2.26, 7.976],
            [8000, 1.215, 4.551],
        ],
    ],
    [
        'a cathedral plate with 20% shimmer',
        { ...CATHEDRAL, shimmer: 1 },
        [
            [100, 1.27, 5.123],
            [1000, 1.383, 5.164],
            [8000, 0.902, 3.505],
        ],
    ],
    [
        // This mode adds its own noise to the output, which would otherwise never decay.
        'a cathedral plate in 1970s vintage mode',
        { ...CATHEDRAL, vintage: 2 },
        [
            [100, 2.01, 7.712],
            [1000, 2.262, 7.984],
            [8000, 1.216, 4.57],
        ],
    ],
    [
        'the 8-line network',
        FDN_8,
        [
            [100, 0.475, 1.621],
            [1000, 0.322, 1.317],
            [8000, 0.166, 0.796],
        ],
    ],
    [
        'the 16-line network at its longest decay',
        { ...PLATE, algorithm: 2, decay: 0.999 },
        [
            [100, 9.91, 29.515],
            [1000, 7.605, 24.415],
            [8000, 4.961, 15.921],
        ],
    ],
    [
        'the spring',
        { ...PLATE, algorithm: 3, size: 0.5, decay: 0.7, diffusion: 0.5, predelay: 0 },
        [
            [100, 1.208, 3.478],
            [1000, 1.227, 3.509],
            [8000, 0.703, 2.108],
        ],
    ],
];

let host: DecayEngineHost;

function compute(parameterValues: Record<string, number>, sampleRate = SAMPLE_RATE): DutchOvenDecay {
    return computeDutchOvenDecay(host, { parameterValues, sampleRate });
}

function bandsOf(decay: DutchOvenDecay): readonly DecayBand[] {
    if (decay.state !== 'decays') {
        throw new Error(`Expected a decaying reverb, got ${decay.state}: ${decay.cause}`);
    }
    return decay.bands;
}

function expectWithinTolerance(actual: number, expected: number): void {
    expect(Math.abs(actual / expected - 1)).toBeLessThan(TOLERANCE_RATIO);
}

describe('computeDutchOvenDecay', () => {
    beforeAll(() => {
        const { memory } = initSync({ module: shippedWasmModule('/wasm/proof-chamber/proof_chamber_bg.wasm') });
        host = { memory, createEngine: (sampleRate) => new ProofChamberInstance(sampleRate) };
    });

    it.each(CASES)(
        'measures how long %s rings',
        (_name, parameterValues, readings) => {
            const bands = bandsOf(compute(parameterValues));

            expect(bands.map((band) => band.frequencyHz)).toEqual(DECAY_BAND_FREQUENCIES_HZ);
            for (const [frequencyHz, secondsTo20, secondsTo60] of readings) {
                const band = bands.find((candidate) => candidate.frequencyHz === frequencyHz)!;
                expectWithinTolerance(band.secondsToDrop[20], secondsTo20);
                expectWithinTolerance(band.secondsToDrop[60], secondsTo60);
            }
        },
        RENDER_TIMEOUT_MS
    );

    it('measures the wet signal alone, whatever the mix', () => {
        expect(compute({ ...PLATE, mix: 0 })).toEqual(compute(PLATE));
    });

    it('leaves out the bands the sample rate cannot carry', () => {
        const bands = bandsOf(compute(PLATE, 16_000));

        expect(bands.at(-1)!.frequencyHz).toBe(6300);
    });

    it('gives a reverse reverb no decay time', () => {
        expect(compute({ ...PLATE, algorithm: 6 })).toEqual({ state: 'no-decay-time', cause: 'reverse' });
    });

    it('gives a frozen plate no decay time', () => {
        expect(compute({ ...PLATE, freeze: 1 })).toEqual({ state: 'no-decay-time', cause: 'freeze' });
    });

    it('measures an engine that does not answer to a stored freeze', () => {
        expect(compute({ ...FDN_8, freeze: 1 })).toEqual(compute(FDN_8));
    });
});
