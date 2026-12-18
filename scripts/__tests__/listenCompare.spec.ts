import { describe, expect, it } from 'vitest';

import { compareSignals, type SignalData } from '../listening/compareSignals.ts';
import { analyzePeriodic } from '../listening/periodic.ts';

import { filled, noise, SAMPLE_RATE, scaled, shifted, sum } from './helpers/listenSignals.ts';

function mono(signal: Float32Array, sampleRate = SAMPLE_RATE): SignalData {
    return { sampleRate, channels: [signal], length: signal.length };
}

describe('alignment', () => {
    it.each([37, -100, 1000])('recovers a known lag of %i samples', (lag) => {
        const reference = noise(2, 0.5, 11);

        const comparison = compareSignals(mono(shifted(reference, lag)), mono(reference));

        expect(comparison.lagSamples).toBe(lag);
        expect(comparison.lagSeconds).toBeCloseTo(lag / SAMPLE_RATE, 9);
        expect(comparison.correlation).toBeGreaterThan(0.999);
        expect(comparison.nullResidualDb).toBeLessThan(-100);
    });

    it('rejects mismatched sample rates and channel counts explicitly', () => {
        const signal = noise(0.5, 0.5, 2);

        expect(() => compareSignals(mono(signal, 44100), mono(signal))).toThrow(/Sample rates differ/);
        expect(() =>
            compareSignals({ sampleRate: SAMPLE_RATE, channels: [signal, signal], length: signal.length }, mono(signal))
        ).toThrow(/Channel counts differ/);
    });

    it('compares a mono capture against the channel mean of a stereo reference', () => {
        const left = noise(1, 0.5, 3);
        const right = noise(1, 0.5, 4);
        const mean = Float32Array.from(left, (value, index) => (value + right[index]!) / 2);
        const stereo: SignalData = { sampleRate: SAMPLE_RATE, channels: [left, right], length: left.length };

        const comparison = compareSignals(mono(mean), stereo);

        expect(comparison.referenceDownmix).toBe('mean');
        expect(comparison.lagSamples).toBe(0);
        expect(comparison.nullResidualDb).toBeLessThan(-100);
        expect(compareSignals(mono(mean), mono(mean)).referenceDownmix).toBeNull();
    });
});

describe('null residual', () => {
    it('measures a known residual level and puts the worst window where the error is loudest', () => {
        const reference = noise(2, 0.5, 5);
        // Gain error of +50 % in 1.0 s to 1.1 s only, so the error there is half the reference.
        const capture = Float32Array.from(reference, (value, index) =>
            index >= 48000 && index < 52800 ? 1.5 * value : value
        );

        const comparison = compareSignals(mono(capture), mono(reference));

        expect(comparison.lagSamples).toBe(0);
        expect(comparison.worstWindow!.startSeconds).toBeCloseTo(1, 3);
        expect(comparison.worstWindow!.residualDb).toBeCloseTo(-6.02, 1);
        // Over 2 s the error energy is 0.25 * 0.05 of the reference energy: about -19 dB.
        expect(comparison.nullResidualDb).toBeGreaterThan(-19.6);
        expect(comparison.nullResidualDb).toBeLessThan(-18.4);
    });

    it('measures a 0.2 % gain error as -53.98 dB null residual', () => {
        const reference = noise(2, 0.5, 5);

        const comparison = compareSignals(mono(scaled(reference, 1.002)), mono(reference));

        expect(comparison.nullResidualDb).toBeCloseTo(-53.98, 1);
        expect(comparison.gainMatchedResidualDb).toBeLessThan(-100);
    });

    it('separates a gain error from a residual with gain matching', () => {
        const reference = noise(1, 0.5, 9);

        const comparison = compareSignals(mono(scaled(reference, 0.5)), mono(reference));

        expect(comparison.nullResidualDb).toBeCloseTo(-6.02, 1);
        expect(comparison.gainDb).toBeCloseTo(-6.02, 1);
        expect(comparison.gainMatchedResidualDb).toBeLessThan(-100);
    });

    it('excludes windows where the reference is silent from the worst window', () => {
        const quietStart = filled(noise(2, 0.5, 4), 0, 0.5, 0);
        const hiss = filled(new Float32Array(quietStart.length), 0, 0.5, 1).map(
            (gate, index) => gate * 0.001 * Math.sin(index / 3)
        );

        const comparison = compareSignals(mono(sum(quietStart, hiss)), mono(quietStart));

        expect(comparison.windows[0]!.quiet).toBe(true);
        expect(comparison.windows[0]!.residualDb).toBeGreaterThan(-10);
        expect(comparison.worstWindow!.startSeconds).toBeGreaterThanOrEqual(0.5);
        expect(comparison.worstWindow!.residualDb).toBeLessThan(-100);
    });
});

describe('periodic repetition', () => {
    const period = noise(0.5, 0.5, 21);
    const looped = Float32Array.from({ length: 6 * period.length }, (_, index) => period[index % period.length]!);
    const options = { periodBeats: 1, bpm: 120 };

    it('reports every period of an exact loop as identical to the next', () => {
        const result = analyzePeriodic([looped], looped.length, SAMPLE_RATE, options);

        expect(result.periodSamples).toBe(24000);
        expect(result.iterations.map((entry) => entry.startSeconds)).toEqual([0, 0.5, 1, 1.5, 2]);
        expect(result.iterations.every((entry) => entry.residualDb < -100)).toBe(true);
    });

    it('names the periods around a glitch and honours skipSeconds', () => {
        const glitched = filled(looped, 1.7, 1.71, 0.4);

        const result = analyzePeriodic([glitched], glitched.length, SAMPLE_RATE, options);
        const failing = result.iterations.filter((entry) => entry.residualDb > -60).map((entry) => entry.startSeconds);
        const skipped = analyzePeriodic([glitched], glitched.length, SAMPLE_RATE, { ...options, skipSeconds: 2 });

        expect(failing).toEqual([1, 1.5]);
        expect(skipped.iterations.map((entry) => entry.startSeconds)).toEqual([2]);
        expect(skipped.iterations[0]!.residualDb).toBeLessThan(-100);
    });
});
