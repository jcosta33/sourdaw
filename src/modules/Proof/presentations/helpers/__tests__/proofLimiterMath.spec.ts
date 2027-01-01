import { describe, expect, it } from 'vitest';

import {
    BS1770_PHASE_COEFFS,
    LIMITER_DITHER_HEIGHT,
    LIMITER_MAIN_HEIGHT,
    LIMITER_MAIN_HEIGHT_ALERT,
    LIMITER_SAMPLE_RATE,
    buildDitherPlotData,
    buildDitherTestTone,
    buildLimiterPlotData,
    buildLimiterTestPassage,
    detectTruePeaks,
    simulateDither,
    simulateLimiter,
} from '../proofLimiterMath';

function makeQuarterRateSine(amplitude: number, phaseOffset: number, count: number): Float64Array {
    const out = new Float64Array(count);
    for (let i = 0; i < count; i += 1) {
        const phase = (i % 4) * (Math.PI / 2) + phaseOffset;
        out[i] = amplitude * Math.sin(phase);
    }
    return out;
}

describe('proofLimiterMath', () => {
    it('defines the symmetric 4x12 BS.1770-4 Table 3 polyphase filter bank', () => {
        expect(BS1770_PHASE_COEFFS).toHaveLength(4);
        for (const phase of BS1770_PHASE_COEFFS) {
            expect(phase).toHaveLength(12);
        }
        const [phase0, phase1, phase2, phase3] = BS1770_PHASE_COEFFS;
        if (!phase0 || !phase1) {
            throw new TypeError('Expected BS1770 phases 0 and 1');
        }
        expect(phase3).toEqual([...phase0].reverse());
        expect(phase2).toEqual([...phase1].reverse());
    });

    it('reconstructs fs/4 45-degree inter-sample peaks matching true_peak.rs', () => {
        const signal = makeQuarterRateSine(1, Math.PI / 4, 256);
        const samplePeak = Math.max(...Array.from(signal, Math.abs));
        const truePeaks = detectTruePeaks(signal);
        const steadyTruePeak = Math.max(...Array.from(truePeaks.slice(32)));

        expect(samplePeak).toBeCloseTo(Math.SQRT1_2, 4);
        expect(steadyTruePeak).toBeGreaterThanOrEqual(0.99);
        expect(steadyTruePeak).toBeLessThanOrEqual(1.02);
    });

    it('limits inter-sample peaks below sample ceiling and recovers faster after isolated transients', () => {
        const ceilingDb = -1;
        const ceilingLin = 10 ** (ceilingDb / 20);
        const hotIsP = makeQuarterRateSine(0.99, Math.PI / 4, 2400);
        const { output, gain } = simulateLimiter(hotIsP, {
            ceilingDb,
            lookaheadMs: 5,
            releaseMs: 100,
        });

        const steadyGain = gain[1200] ?? 1;
        expect(steadyGain).toBeLessThan(1);
        expect(Math.max(...Array.from(output.slice(600, 1800), Math.abs))).toBeLessThanOrEqual(ceilingLin);

        // Two-speed release: isolated 2 ms impulse vs 300 ms sustained drive.
        const impulse = new Float64Array(4800);
        impulse[480] = 2.0;
        const { gain: impulseGain } = simulateLimiter(impulse, {
            ceilingDb: -1,
            lookaheadMs: 5,
            releaseMs: 200,
            sampleRate: LIMITER_SAMPLE_RATE,
        });

        const sustained = new Float64Array(24_000);
        for (let i = 480; i < 14_880; i += 1) {
            sustained[i] = 2.0;
        }
        const { gain: sustainedGain } = simulateLimiter(sustained, {
            ceilingDb: -1,
            lookaheadMs: 5,
            releaseMs: 200,
            sampleRate: LIMITER_SAMPLE_RATE,
        });

        const impulseAfter10Ms = impulseGain[480 + 480] ?? 0;
        const sustainedAfter10Ms = sustainedGain[14_880 + 480] ?? 0;
        expect(impulseAfter10Ms).toBeGreaterThan(sustainedAfter10Ms);
    });

    it('shifts the first gain-reduction onset earlier as lookahead increases', () => {
        const passage = buildLimiterTestPassage();
        const shortPlot = buildLimiterPlotData({
            ceilingDb: -1,
            lookaheadMs: 1,
            releaseMs: 100,
            height: LIMITER_MAIN_HEIGHT,
        });
        const longPlot = buildLimiterPlotData({
            ceilingDb: -1,
            lookaheadMs: 8,
            releaseMs: 100,
            height: LIMITER_MAIN_HEIGHT,
        });

        expect(passage.length).toBe(23_040);
        expect(shortPlot.hasDrop).toBe(true);
        expect(longPlot.hasDrop).toBe(true);
        expect(longPlot.dropX).toBeLessThan(shortPlot.dropX);
        expect(longPlot.meetX - longPlot.dropX).toBeGreaterThan(shortPlot.meetX - shortPlot.dropX);
        expect(shortPlot.gainMaxDb).toBe(6);

        const alertPlot = buildLimiterPlotData({
            ceilingDb: -12,
            lookaheadMs: 5,
            releaseMs: 100,
            height: LIMITER_MAIN_HEIGHT_ALERT,
        });
        expect(alertPlot.height).toBe(LIMITER_MAIN_HEIGHT_ALERT);
        expect(alertPlot.gainMaxDb).toBe(24);
    });

    it('matches dither.rs for off, TPDF (xorshift32 + half-away-from-zero), and noise-shaped modes', () => {
        const tone = buildDitherTestTone();
        expect(tone).toHaveLength(480);

        const offOut = simulateDither(tone, { mode: 'off', bits: 16 });
        expect(Array.from(offOut)).toEqual(Array.from(tone));

        const lsb16 = 2 ** -15;
        const tpdfOut = simulateDither(tone, { mode: 'tpdf', bits: 16 });
        for (const sample of tpdfOut) {
            const steps = sample / lsb16;
            expect(Math.abs(steps - Math.round(steps))).toBeLessThan(1e-9);
        }

        // Verify deterministic first sample against xorshift32(0xDEADBEEF) + f32::round half-away-from-zero.
        const negHalfInput = new Float64Array([-0.5 * lsb16, 0.5 * lsb16]);
        const tpdfNeg = simulateDither(negHalfInput, { mode: 'tpdf', bits: 16 });
        expect(tpdfNeg[0]).toBe(-lsb16);
        expect(tpdfNeg[1]).toBe(lsb16);

        const shapedOut = simulateDither(tone, { mode: 'noise_shaped', bits: 16 });
        expect(shapedOut).toHaveLength(480);

        const offPlot = buildDitherPlotData({ mode: 'off', bits: 16 });
        expect(offPlot.lsbLabel).toBeNull();
        expect(offPlot.axisY).toBe((LIMITER_DITHER_HEIGHT - 24) / 2);

        const tpdfPlot16 = buildDitherPlotData({ mode: 'tpdf', bits: 16 });
        expect(tpdfPlot16.lsbLabel).toBe('−90');
        expect(tpdfPlot16.steppedPath.startsWith('M')).toBe(true);

        const tpdfPlot24 = buildDitherPlotData({ mode: 'tpdf', bits: 24 });
        expect(tpdfPlot24.lsbLabel).toBe('−90');
    });
});
