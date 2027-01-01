import { beforeAll, describe, expect, it } from 'vitest';

import {
    DECAY_BAND_FREQUENCIES_HZ,
    DECAY_LEVELS_DB,
    type DecayBand,
    type DecayEngine,
    type DecayEngineHost,
    type DecayLevelDb,
    type DutchOvenDecay,
} from '../../models/DutchOvenDecay';
import { applyProofChamberParam, listOfflineReplayedParameters } from '../../models/OfflineParamReplay';
import { shippedWasmModule } from '../../testing/shippedWasmModules';
import { initSync, ProofChamberInstance } from '../../wasm/proof_chamber.js';
import { computeDutchOvenDecay } from '../computeDutchOvenDecay';
import { renderWetImpulseResponse, type WetImpulseResponse } from '../renderWetImpulseResponse';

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
const SPRING = { ...PLATE, algorithm: 3, size: 0.5, decay: 0.7, diffusion: 0.5, predelay: 0 };

/** `[frequency in Hz, seconds to -20 dB, seconds to -60 dB]`. */
type Reading = readonly [number, number, number];

const CASES: ReadonlyArray<readonly [string, Record<string, number>, readonly Reading[]]> = [
    [
        'the default plate',
        PLATE,
        [
            [100, 0.526, 1.909],
            [1000, 0.439, 1.823],
            [8000, 0.351, 1.418],
        ],
    ],
    [
        'the default plate with 20% shimmer',
        { ...PLATE, shimmer: 1 },
        [
            [100, 0.486, 1.632],
            [1000, 0.391, 1.631],
            [8000, 0.324, 1.305],
        ],
    ],
    [
        'a cathedral plate',
        CATHEDRAL,
        [
            [100, 2.171, 7.887],
            [1000, 2.263, 7.977],
            [8000, 1.215, 4.551],
        ],
    ],
    [
        'a cathedral plate with 20% shimmer',
        { ...CATHEDRAL, shimmer: 1 },
        [
            [100, 1.307, 5.158],
            [1000, 1.387, 5.168],
            [8000, 0.902, 3.505],
        ],
    ],
    [
        // This mode adds its own noise to the output, which would otherwise never decay.
        'a cathedral plate in 1970s vintage mode',
        { ...CATHEDRAL, vintage: 2 },
        [
            [100, 2.043, 7.746],
            [1000, 2.265, 7.985],
            [8000, 1.216, 4.57],
        ],
    ],
    [
        'the 8-line network',
        FDN_8,
        [
            [100, 0.497, 1.652],
            [1000, 0.326, 1.321],
            [8000, 0.166, 0.797],
        ],
    ],
    [
        'the 16-line network at its longest decay',
        { ...PLATE, algorithm: 2, decay: 0.999 },
        [
            [100, 9.925, 29.512],
            [1000, 7.609, 24.419],
            [8000, 4.961, 15.922],
        ],
    ],
    [
        'the spring',
        SPRING,
        [
            [100, 0.043, 2.117],
            [1000, 0.88, 3.162],
            [8000, 0.703, 2.109],
        ],
    ],
    [
        // Most of these times lie past the rendered minute and are extrapolated from its slope.
        'the plate at its longest decay',
        { ...PLATE, decay: 0.999 },
        [
            [100, 377.194, 1132.044],
            [1000, 102.517, 313.464],
            [8000, 2.278, 16.127],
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

function secondsAt(bands: readonly DecayBand[], frequencyHz: number): Readonly<Record<DecayLevelDb, number>> {
    const seconds = bands.find((band) => band.frequencyHz === frequencyHz)?.secondsToDrop;
    if (!seconds) {
        throw new Error(`Expected a decay time at ${frequencyHz} Hz`);
    }
    return seconds;
}

function expectWithinTolerance(actual: number, expected: number): void {
    expect(Math.abs(actual / expected - 1)).toBeLessThan(TOLERANCE_RATIO);
}

function renderWet(parameterValues: Record<string, number>): WetImpulseResponse {
    const engine = host.createEngine(SAMPLE_RATE);
    for (const [name, value] of listOfflineReplayedParameters('dutch-oven', parameterValues)) {
        applyProofChamberParam(engine, name, value);
    }
    applyProofChamberParam(engine, 'mix', 1);
    return renderWetImpulseResponse(host.memory, engine, () => host.createEngine(SAMPLE_RATE), SAMPLE_RATE);
}

/**
 * Power in the 63 Hz third octave of the half second centred `seconds` after the
 * first arrival, from a Hann-windowed Fourier transform of the rendered signal.
 */
function levelAt63HzDb({ left, right, arrivalFrame }: WetImpulseResponse, seconds: number): number {
    const length = SAMPLE_RATE / 2;
    const start = arrivalFrame + Math.round(seconds * SAMPLE_RATE) - length / 2;
    const firstBin = Math.ceil((63 * 2 ** (-1 / 6) * length) / SAMPLE_RATE);
    const lastBin = Math.floor((63 * 2 ** (1 / 6) * length) / SAMPLE_RATE);
    let power = 0;
    for (const channel of [left, right]) {
        for (let bin = firstBin; bin <= lastBin; bin++) {
            let real = 0;
            let imaginary = 0;
            for (let n = 0; n < length; n++) {
                const taper = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / length);
                const phase = (2 * Math.PI * bin * n) / length;
                real += channel[start + n]! * taper * Math.cos(phase);
                imaginary -= channel[start + n]! * taper * Math.sin(phase);
            }
            power += real * real + imaginary * imaginary;
        }
    }
    return 10 * Math.log10(power);
}

/** An engine that answers everything with samples that are not numbers. */
function poisonedHost(): DecayEngineHost {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const engine: DecayEngine = {
        set_param: () => {},
        process: (frames) => {
            new Float32Array(memory.buffer, 0, frames).fill(Number.NaN);
            return frames;
        },
        get_left_ptr: () => 0,
        get_right_ptr: () => 4096,
        get_param_names: () => '[]',
        free: () => {},
    };
    return { memory, createEngine: () => engine };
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
            const times = bands.flatMap((band) => Object.values(band.secondsToDrop ?? {}));
            expect(times).toHaveLength(bands.length * DECAY_LEVELS_DB.length);
            expect(times.every((seconds) => Number.isFinite(seconds) && seconds > 0)).toBe(true);
            for (const [frequencyHz, secondsTo20, secondsTo60] of readings) {
                const seconds = secondsAt(bands, frequencyHz);
                expectWithinTolerance(seconds[20], secondsTo20);
                expectWithinTolerance(seconds[60], secondsTo60);
            }
        },
        RENDER_TIMEOUT_MS
    );

    it('times a sharp low-band onset by how it falls after it arrives', () => {
        const seconds = secondsAt(bandsOf(compute({ ...PLATE, algorithm: 3 })), 63);

        expectWithinTolerance(seconds[10], 0.048);
        expectWithinTolerance(seconds[20], 0.067);
        expect(seconds[20]).toBeGreaterThan(seconds[10]);
    });

    /*
     * The terms of this figure. Settings: SPRING. Band: the 63 Hz third octave,
     * three band-pass biquads run forward in time. Seconds: from the first
     * arrival until the band's remaining energy is 60 dB below its total. The
     * onset pulse is 20 dB down within 70 ms, so the echo train after it sets
     * the later times, and a second method can read its rate.
     */
    it('times the Spring at 63 Hz at the rate its rendered echoes fall', () => {
        const seconds = secondsAt(bandsOf(compute(SPRING)), 63);
        expectWithinTolerance(seconds[60], 1.801);

        const response = renderWet(SPRING);
        const dropDb = levelAt63HzDb(response, seconds[40]) - levelAt63HzDb(response, seconds[60]);

        // The echoes are 0.17 s apart and the tail falls about 3 dB from one to the next.
        expect(dropDb).toBeGreaterThan(18);
        expect(dropDb).toBeLessThan(22);
    });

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

    it('refuses an engine whose output is not a number', () => {
        const request = { parameterValues: PLATE, sampleRate: SAMPLE_RATE };

        expect(() => computeDutchOvenDecay(poisonedHost(), request)).toThrow('not a number');
    });
});
