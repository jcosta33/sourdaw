import { describe, expect, it } from 'vitest';

import { waveformWindow } from '../FermenterWaveformWindow';

/** 20 ms is 20 samples at this rate. */
const RATE = 1000;

/** A sine with a period of 16 samples, shifted by `offset` samples. */
const sine = (offset: number, length = 64) =>
    Float32Array.from({ length }, (_, index) => Math.sin((2 * Math.PI * (index + offset + 0.5)) / 16));

describe('waveformWindow', () => {
    it.each([0, 3, 7, 11])('starts a held note at a rising zero crossing, whatever its phase (%i)', (offset) => {
        const shown = waveformWindow(sine(offset), RATE)!;

        expect(shown).toHaveLength(20);
        expect(shown[0]).toBeCloseTo(Math.sin(Math.PI / 16), 5);
        expect(shown[1]).toBeGreaterThan(shown[0]!);
    });

    it('takes the latest crossing that still has 20 ms after it', () => {
        const samples = new Float32Array(64).fill(0.5);
        samples.set([-0.5, 0.1], 9);
        samples.set([-0.5, 0.2], 29);
        samples.set([-0.5, 0.3], 49);

        expect(waveformWindow(samples, RATE)![0]).toBeCloseTo(0.2, 6);
    });

    it('shows the last 20 ms where the signal never crosses zero upwards', () => {
        const samples = Float32Array.from({ length: 64 }, (_, index) => (index + 1) / 100);

        const shown = waveformWindow(samples, RATE)!;

        expect(shown[0]).toBeCloseTo(0.45, 6);
        expect(shown[19]).toBeCloseTo(0.64, 6);
    });

    it('is nothing where the stretch is silent', () => {
        expect(waveformWindow(new Float32Array(64), RATE)).toBeNull();
        expect(waveformWindow(new Float32Array(64).fill(0.00001), RATE)).toBeNull();
        expect(waveformWindow(new Float32Array(64).fill(0.0001), RATE)).not.toBeNull();
    });
});
