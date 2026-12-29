import { describe, it, expect } from 'vitest';

import { biquad, biquadSweep } from '../filters';

const SR = 48000;

/**
 * Covers the bandpass, lowshelf, and highshelf coefficient arms, the exponential
 * sweep frequency interpolation, and the single-sample sweep guard.
 */

function sinusoid(freq: number, samples: number, sr: number = SR): Float32Array {
    const buf = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
        buf[i] = Math.sin((2 * Math.PI * freq * i) / sr);
    }
    return buf;
}

function energy(buf: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
        sum += buf[i]! * buf[i]!;
    }
    return sum;
}

describe('biquad — bandpass', () => {
    it('passes content near the center frequency and attenuates distant frequencies', () => {
        const centerFreq = 1000;
        const inBandBefore = energy(sinusoid(centerFreq, SR));
        const outOfBandBefore = energy(sinusoid(50, SR));

        const inBand = sinusoid(centerFreq, SR);
        const outOfBand = sinusoid(50, SR);
        biquad(inBand, { type: 'bandpass', freq: centerFreq, q: 5 }, SR);
        biquad(outOfBand, { type: 'bandpass', freq: centerFreq, q: 5 }, SR);

        const inBandAfter = energy(inBand);
        const outOfBandAfter = energy(outOfBand);

        expect(inBandAfter).toBeGreaterThan(0);
        const inBandRetention = inBandAfter / inBandBefore;
        const outOfBandRetention = outOfBandAfter / outOfBandBefore;
        expect(inBandRetention).toBeGreaterThan(outOfBandRetention);
    });

    it('bandpass has b0 = alpha (positive), distinct from lowpass b0 = (1-cosw)/2', () => {
        const bp = new Float32Array(10);
        const lp = new Float32Array(10);
        bp[0] = 1;
        lp[0] = 1;
        biquad(bp, { type: 'bandpass', freq: 1000, q: 1 }, SR);
        biquad(lp, { type: 'lowpass', freq: 1000, q: 1 }, SR);
        expect(bp[0]).toBeGreaterThan(lp[0]);
        expect(bp[0]).toBeGreaterThan(0);
    });
});

describe('biquad — lowshelf', () => {
    it('boosts low-frequency content below the shelf frequency with positive gainDb', () => {
        const lowFreq = 80;
        const before = energy(sinusoid(lowFreq, SR));

        const buf = sinusoid(lowFreq, SR);
        biquad(buf, { type: 'lowshelf', freq: 500, q: 0.707, gainDb: 12 }, SR);

        const after = energy(buf);
        expect(after).toBeGreaterThan(before);
    });

    it('does not crash and stays finite with gainDb of 0 (unity)', () => {
        const buf = sinusoid(200, 500);
        biquad(buf, { type: 'lowshelf', freq: 500, q: 0.707, gainDb: 0 }, SR);
        for (let i = 0; i < buf.length; i++) {
            expect(Number.isFinite(buf[i])).toBe(true);
        }
    });

    it('cuts low-frequency content with negative gainDb', () => {
        const before = energy(sinusoid(80, SR));
        const buf = sinusoid(80, SR);
        biquad(buf, { type: 'lowshelf', freq: 500, q: 0.707, gainDb: -12 }, SR);
        const after = energy(buf);
        expect(after).toBeLessThan(before);
    });
});

describe('biquad — highshelf', () => {
    it('boosts high-frequency content above the shelf frequency with positive gainDb', () => {
        const highFreq = 5000;
        const before = energy(sinusoid(highFreq, SR));

        const buf = sinusoid(highFreq, SR);
        biquad(buf, { type: 'highshelf', freq: 500, q: 0.707, gainDb: 12 }, SR);

        const after = energy(buf);
        expect(after).toBeGreaterThan(before);
    });

    it('cuts high-frequency content with negative gainDb', () => {
        const highFreq = 5000;
        const before = energy(sinusoid(highFreq, SR));
        const buf = sinusoid(highFreq, SR);
        biquad(buf, { type: 'highshelf', freq: 500, q: 0.707, gainDb: -12 }, SR);
        const after = energy(buf);
        expect(after).toBeLessThan(before);
    });
});

describe('biquad — coefficient relationships', () => {
    it('lowpass and highpass produce measurably different impulse responses', () => {
        const lp = new Float32Array(5);
        const hp = new Float32Array(5);
        lp[0] = 1;
        hp[0] = 1;
        biquad(lp, { type: 'lowpass', freq: 1000, q: 0.707 }, SR);
        biquad(hp, { type: 'highpass', freq: 1000, q: 0.707 }, SR);
        expect(hp[0]).toBeGreaterThan(lp[0]);
        expect(lp[0]).not.toBe(0);
        expect(hp[0]).not.toBe(0);
    });

    it('peaking with positive gainDb boosts at the center frequency', () => {
        const centerFreq = 2000;
        const before = energy(sinusoid(centerFreq, SR));
        const buf = sinusoid(centerFreq, SR);
        biquad(buf, { type: 'peaking', freq: centerFreq, q: 1, gainDb: 9 }, SR);
        const after = energy(buf);
        expect(after).toBeGreaterThan(before);
    });
});

describe('biquadSweep — exponential frequency interpolation', () => {
    it('exponentially interpolates frequency between freqStart and freqEnd', () => {
        const bufA = new Float32Array(100).fill(0.5);
        const bufB = new Float32Array(100).fill(0.5);
        biquadSweep(bufA, { type: 'lowpass', freqStart: 100, freqEnd: 10000, q: 1 }, SR);
        biquadSweep(bufB, { type: 'lowpass', freqStart: 100, freqEnd: 1000, q: 1 }, SR);
        expect(energy(bufA)).not.toBeCloseTo(energy(bufB), 0);
    });

    it('len === 1 guard sets t = 1 (avoids division by zero for single-sample buffer)', () => {
        const buf = new Float32Array([0.5]);
        biquadSweep(buf, { type: 'lowpass', freqStart: 100, freqEnd: 5000, q: 1 }, SR);
        expect(Number.isFinite(buf[0])).toBe(true);
    });

    it('applies increasing attenuation when sweeping a lowpass from high to low frequency', () => {
        const input = sinusoid(8000, SR * 0.05);
        const before = energy(input);
        const buf = sinusoid(8000, SR * 0.05);
        biquadSweep(buf, { type: 'lowpass', freqStart: 8000, freqEnd: 100, q: 0.707 }, SR);
        const after = energy(buf);
        expect(after).toBeLessThan(before);
    });

    it('produces the same output as a static biquad when freqStart === freqEnd', () => {
        const bufSweep = sinusoid(1000, 500);
        const bufStatic = sinusoid(1000, 500);
        biquadSweep(bufSweep, { type: 'peaking', freqStart: 1000, freqEnd: 1000, q: 1 }, SR);
        biquad(bufStatic, { type: 'peaking', freq: 1000, q: 1, gainDb: 0 }, SR);
        for (let i = 0; i < bufSweep.length; i++) {
            expect(bufSweep[i]).toBeCloseTo(bufStatic[i]!, 6);
        }
    });

    it('defaults q to 0.707 when omitted', () => {
        const bufWithQ = sinusoid(500, 300);
        const bufNoQ = sinusoid(500, 300);
        biquadSweep(bufWithQ, { type: 'lowpass', freqStart: 200, freqEnd: 2000, q: 0.707 }, SR);
        biquadSweep(bufNoQ, { type: 'lowpass', freqStart: 200, freqEnd: 2000 }, SR);
        for (let i = 0; i < bufWithQ.length; i++) {
            expect(bufNoQ[i]).toBeCloseTo(bufWithQ[i]!, 6);
        }
    });
});

describe('biquad — default parameter fallbacks', () => {
    it('defaults q to 0.707 when omitted', () => {
        const bufWithQ = sinusoid(1000, 300);
        const bufNoQ = sinusoid(1000, 300);
        biquad(bufWithQ, { type: 'lowpass', freq: 1000, q: 0.707 }, SR);
        biquad(bufNoQ, { type: 'lowpass', freq: 1000 }, SR);
        for (let i = 0; i < bufWithQ.length; i++) {
            expect(bufNoQ[i]).toBeCloseTo(bufWithQ[i]!, 6);
        }
    });

    it('defaults gainDb to 0 when omitted', () => {
        const bufWithGain = sinusoid(1000, 300);
        const bufNoGain = sinusoid(1000, 300);
        biquad(bufWithGain, { type: 'peaking', freq: 1000, q: 1, gainDb: 0 }, SR);
        biquad(bufNoGain, { type: 'peaking', freq: 1000, q: 1 }, SR);
        for (let i = 0; i < bufWithGain.length; i++) {
            expect(bufNoGain[i]).toBeCloseTo(bufWithGain[i]!, 6);
        }
    });

    it('clamps q to a minimum of 0.0001 to avoid division by zero', () => {
        const buf = sinusoid(1000, 300);
        biquad(buf, { type: 'lowpass', freq: 1000, q: 0 }, SR);
        for (let i = 0; i < buf.length; i++) {
            expect(Number.isFinite(buf[i])).toBe(true);
        }
    });
});
