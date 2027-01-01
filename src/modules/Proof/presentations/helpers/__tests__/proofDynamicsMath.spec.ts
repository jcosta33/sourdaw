import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/ProofPatch';
import {
    type ProofDynBand,
    clampCrossoverFreq,
    computeBandCentres,
    computeBandGrDb,
    computeBandMakeupDb,
    computeBandStepResponse,
    computeLevelMapOutputDb,
    computeLiveBandMarker,
    formatDynDb,
    formatDynHz,
    formatDynMs,
    formatDynRatio,
    formatDynReduction,
    getCrossoverKnobBounds,
    splitLr4Bands,
} from '../proofDynamicsMath';

const SR = 48_000;

type Complex = { re: number; im: number };

function cAdd(a: Complex, b: Complex): Complex {
    return { re: a.re + b.re, im: a.im + b.im };
}

function cMul(a: Complex, b: Complex): Complex {
    return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}

function cDiv(a: Complex, b: Complex): Complex {
    const denom = b.re * b.re + b.im * b.im;
    return { re: (a.re * b.re + a.im * b.im) / denom, im: (a.im * b.re - a.re * b.im) / denom };
}

function cMag(a: Complex): number {
    return Math.hypot(a.re, a.im);
}

/**
 * Independent RBJ Butterworth LR-4 response mirroring
 * `crates/daw-dsp/src/proof/crossover.rs` (`Lr4Crossover` + `FourBandSplitter`).
 */
function rustCrossoverBandMagnitudes(
    crossovers: readonly [number, number, number],
    freqHz: number
): [number, number, number, number] {
    const butterworthQ = Math.SQRT1_2;
    const evalLr4 = (fc: number): { lp: Complex; hp: Complex } => {
        const w0 = (2 * Math.PI * fc) / SR;
        const cosW0 = Math.cos(w0);
        const alpha = Math.sin(w0) / (2 * butterworthQ);
        const a0 = 1 + alpha;
        const a1 = (-2 * cosW0) / a0;
        const a2 = (1 - alpha) / a0;

        const lpB0 = (1 - cosW0) / 2 / a0;
        const lpB1 = (1 - cosW0) / a0;
        const hpB0 = (1 + cosW0) / 2 / a0;
        const hpB1 = -(1 + cosW0) / a0;

        const w = (2 * Math.PI * freqHz) / SR;
        const z1: Complex = { re: Math.cos(w), im: -Math.sin(w) };
        const z2 = cMul(z1, z1);
        const den = cAdd(cAdd({ re: 1, im: 0 }, { re: a1 * z1.re, im: a1 * z1.im }), {
            re: a2 * z2.re,
            im: a2 * z2.im,
        });

        const lpNum = cAdd(cAdd({ re: lpB0, im: 0 }, { re: lpB1 * z1.re, im: lpB1 * z1.im }), {
            re: lpB0 * z2.re,
            im: lpB0 * z2.im,
        });
        const hpNum = cAdd(cAdd({ re: hpB0, im: 0 }, { re: hpB1 * z1.re, im: hpB1 * z1.im }), {
            re: hpB0 * z2.re,
            im: hpB0 * z2.im,
        });

        const lp1 = cDiv(lpNum, den);
        const hp1 = cDiv(hpNum, den);
        return { lp: cMul(lp1, lp1), hp: cMul(hp1, hp1) };
    };

    const x1 = evalLr4(crossovers[0]);
    const x2 = evalLr4(crossovers[1]);
    const x3 = evalLr4(crossovers[2]);
    const ap2 = cAdd(x2.lp, x2.hp);
    const ap3 = cAdd(x3.lp, x3.hp);

    return [
        cMag(cMul(cMul(x1.lp, ap2), ap3)),
        cMag(cMul(cMul(x1.hp, x2.lp), ap3)),
        cMag(cMul(cMul(x1.hp, x2.hp), x3.lp)),
        cMag(cMul(cMul(x1.hp, x2.hp), x3.hp)),
    ];
}

/**
 * Independent soft-knee compressor & makeup evaluation mirroring
 * `crates/daw-dsp/src/proof/multiband.rs` (`BandCompressor::compute_gr`).
 */
function rustBandComputeGr(band: ProofDynBand, envDb: number): { grDb: number; makeupDb: number } {
    if (band.bypassed) {
        return { grDb: 0, makeupDb: 0 };
    }
    const slope = 1 - 1 / band.ratio;
    const halfW = band.knee / 2;
    const overshoot = envDb - band.threshold;

    let grDb = 0;
    if (overshoot > -halfW) {
        if (overshoot >= halfW) {
            grDb = -slope * overshoot;
        } else {
            grDb = (-0.5 * slope * (overshoot + halfW) * (overshoot + halfW)) / band.knee;
        }
    }

    let makeupDb = band.makeup;
    if (band.autoMakeup) {
        makeupDb = (Math.max(0, -band.threshold) * (1 - 1 / band.ratio)) / 2;
    }
    return { grDb, makeupDb };
}

function makeBand(overrides: Partial<ProofDynBand> = {}): ProofDynBand {
    const baseBand = DEFAULT_PATCH.dynBands[0];
    if (!baseBand) {
        throw new TypeError('Expected default Sub dynamics band');
    }
    return { ...baseBand, ...overrides };
}

describe('proofDynamicsMath', () => {
    describe('Rust crossover parity (crossover.rs)', () => {
        const probeFreqs = [20, 60, 120, 350, 1000, 3200, 8000, 16000];

        it.each<[string, [number, number, number]]>([
            ['default triple', [120, 1000, 8000]],
            ['tight low triple', [50, 220, 1400]],
            ['shifted high triple', [240, 2400, 12000]],
        ])('matches LR-4 RBJ Butterworth magnitudes and sums to unity for %s', (_label, crossovers) => {
            for (const freqHz of probeFreqs) {
                const actual = splitLr4Bands(freqHz, crossovers);
                const expected = rustCrossoverBandMagnitudes(crossovers, freqHz);
                expect(Math.abs(actual[0] - expected[0])).toBeLessThan(1e-6);
                expect(Math.abs(actual[1] - expected[1])).toBeLessThan(1e-6);
                expect(Math.abs(actual[2] - expected[2])).toBeLessThan(1e-6);
                expect(Math.abs(actual[3] - expected[3])).toBeLessThan(1e-6);
                const sum = actual[0] + actual[1] + actual[2] + actual[3];
                expect(Math.abs(sum - 1)).toBeLessThan(1e-6);
            }
        });
    });

    describe('Rust multiband compressor parity (multiband.rs)', () => {
        it('matches soft-knee reduction below, inside, and above the 6 dB knee', () => {
            const band = makeBand({ threshold: -20, ratio: 3, knee: 6, autoMakeup: true });
            const envLevels = [-30, -23.5, -23, -21.5, -20, -18.5, -17, -10, 0];

            for (const envDb of envLevels) {
                const expected = rustBandComputeGr(band, envDb);
                expect(computeBandGrDb(band, envDb)).toBeCloseTo(expected.grDb, 10);
                expect(computeBandMakeupDb(band)).toBeCloseTo(expected.makeupDb, 10);
            }
        });

        it('uses saved makeup when autoMakeup is false and returns 0 when bypassed', () => {
            const savedBand = makeBand({ threshold: -24, ratio: 4, autoMakeup: false, makeup: 3.2 });
            expect(computeBandMakeupDb(savedBand)).toBe(3.2);
            expect(computeBandGrDb(savedBand, -12)).toBeCloseTo(rustBandComputeGr(savedBand, -12).grDb, 10);

            const bypassedBand = makeBand({ threshold: -24, ratio: 4, autoMakeup: true, makeup: 5, bypassed: true });
            expect(computeBandGrDb(bypassedBand, 0)).toBe(0);
            expect(computeBandMakeupDb(bypassedBand)).toBe(0);
        });

        it('leaves steady-state output untouched far below threshold when makeup is excluded', () => {
            const bands = DEFAULT_PATCH.dynBands;
            const weights = splitLr4Bands(400, DEFAULT_PATCH.dynCrossoverFreqs);
            const outNoMakeup = computeLevelMapOutputDb({
                inputDb: -42,
                weights,
                bands,
                applyMakeup: false,
            });
            expect(outNoMakeup).toBeCloseTo(-42, 6);
        });
    });

    describe('step response and live marker', () => {
        it('captures attack and release timing differences across the 300 ms step', () => {
            const fast = makeBand({ threshold: -20, ratio: 4, attack: 2, release: 25, knee: 6 });
            const slow = makeBand({ threshold: -20, ratio: 4, attack: 80, release: 600, knee: 6 });

            const fastResp = computeBandStepResponse(fast);
            const slowResp = computeBandStepResponse(slow);

            expect(fastResp).toHaveLength(601);
            expect(fastResp[59]?.grDb).toBe(0);
            expect(fastResp[100]?.grDb).toBeLessThan(slowResp[100]?.grDb ?? 0);
            expect(slowResp[370]?.grDb ?? 0).toBeLessThan(-1);
            expect(Math.abs(fastResp[370]?.grDb ?? 0)).toBeLessThan(Math.abs(slowResp[370]?.grDb ?? 0));
        });

        it('hides live marker when bypassed, unity ratio, or below threshold', () => {
            const band = makeBand({ threshold: -24, ratio: 3, knee: 6, autoMakeup: true });
            const bypassedBand = { ...band, bypassed: true };

            expect(computeLiveBandMarker({ band, grDb: -5.2, bypassed: true })).toBeNull();
            expect(computeLiveBandMarker({ band: bypassedBand, grDb: -5.2, bypassed: false })).toBeNull();
            expect(computeLiveBandMarker({ band: { ...band, ratio: 1 }, grDb: -5.2, bypassed: false })).toBeNull();
            expect(computeLiveBandMarker({ band, grDb: -0.02, bypassed: false })).toBeNull();

            const active = computeLiveBandMarker({ band, grDb: -5.2, bypassed: false });
            expect(active).not.toBeNull();
            if (!active) {
                throw new TypeError('Expected active marker');
            }
            expect(active.topDb).toBeGreaterThan(active.bottomDb);
        });
    });

    describe('crossovers, centres, and formatting', () => {
        it('enforces ascending crossover bounds and clamping', () => {
            const crossovers: [number, number, number] = [120, 1000, 8000];
            expect(getCrossoverKnobBounds(crossovers, 0)).toEqual({ min: 20, max: 999 });
            expect(getCrossoverKnobBounds(crossovers, 1)).toEqual({ min: 121, max: 7999 });
            expect(getCrossoverKnobBounds(crossovers, 2)).toEqual({ min: 1001, max: 20000 });

            expect(clampCrossoverFreq(crossovers, 0, 1500)).toBe(999);
            expect(clampCrossoverFreq(crossovers, 1, 50)).toBe(121);
            expect(clampCrossoverFreq(crossovers, 1, 9000)).toBe(7999);
            expect(clampCrossoverFreq(crossovers, 2, 500)).toBe(1001);
            expect(clampCrossoverFreq(crossovers, 0, Number.NaN)).toBe(120);
        });

        it('computes geometric band centres across 20 Hz .. 20 kHz', () => {
            const centres = computeBandCentres([120, 1000, 8000]);
            expect(centres[0]).toBeCloseTo(Math.sqrt(20 * 120), 6);
            expect(centres[1]).toBeCloseTo(Math.sqrt(120 * 1000), 6);
            expect(centres[2]).toBeCloseTo(Math.sqrt(1000 * 8000), 6);
            expect(centres[3]).toBeCloseTo(Math.sqrt(8000 * 20000), 6);
        });

        it('formats dB, reduction, frequencies, ratio, and ms with Unicode minus', () => {
            expect(formatDynDb(-24)).toBe('−24.0');
            expect(formatDynDb(8, true)).toBe('+8.0');
            expect(formatDynDb(-0.02, true)).toBe('0.0');
            expect(formatDynReduction(-5.2, false)).toBe('5.2');
            expect(formatDynReduction(-5.2, true)).toBe('0.0');
            expect(formatDynHz(120)).toBe('120 Hz');
            expect(formatDynHz(1000)).toBe('1 kHz');
            expect(formatDynHz(1200)).toBe('1.2 kHz');
            expect(formatDynRatio(3)).toBe('3.0:1');
            expect(formatDynMs(140)).toBe('140 ms');
        });
    });
});
