import { describe, it, expect } from 'vitest';

import { makeBitcrusherCurve } from '../makeBitcrusherCurve';
import { makeDistortionCurve } from '../makeDistortionCurve';

function sampleWaveShaper(curve: Float32Array, input: number): number {
    const pos = ((input + 1) / 2) * (curve.length - 1);
    const lowIndex = Math.floor(pos);
    const highIndex = Math.min(curve.length - 1, lowIndex + 1);
    const frac = pos - lowIndex;
    return curve[lowIndex]! * (1 - frac) + curve[highIndex]! * frac;
}

describe('makeDistortionCurve', () => {
    it('should build a tanh waveshaper curve of fixed length', () => {
        const curve = makeDistortionCurve(2);
        expect(curve).toHaveLength(44100);
        expect(sampleWaveShaper(curve, 0)).toBe(0);
    });

    it('should clamp drive to at least 0.1', () => {
        const low = makeDistortionCurve(0);
        const high = makeDistortionCurve(0.1);
        const high_first = high[0];
        if (high_first === undefined) {
            throw new Error('expected curve sample');
        }
        expect(low[0]).toBeCloseTo(high_first, 5);
    });

    it.each([0.1, 20, 100])('is odd-symmetric and maps silence to zero for drive %s', (drive) => {
        const curve = makeDistortionCurve(drive);
        const lastIndex = curve.length - 1;

        expect(sampleWaveShaper(curve, 0)).toBe(0);
        expect(curve[lastIndex]).toBe(Math.fround(Math.tanh(Math.max(0.1, drive))));
        expect(curve[0]).toBe(-curve[lastIndex]!);

        let firstMismatch: { index: number; left: number; right: number } | null = null;
        for (let i = 0; i < curve.length / 2; i++) {
            const left = curve[i]!;
            const right = curve[lastIndex - i]!;
            if (left !== -right) {
                firstMismatch = { index: i, left, right };
                break;
            }
        }
        expect(firstMismatch).toBeNull();
    });
});

describe('makeBitcrusherCurve', () => {
    it('should build a fixed-length curve for the given bit depth', () => {
        const curve = makeBitcrusherCurve(8);
        expect(curve).toHaveLength(65536);
        const mid = Math.floor(65536 / 2);
        expect(curve[mid]).toBeCloseTo(0, 5);
    });

    it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])(
        'is odd-symmetric and maps silence to zero for %i bits',
        (bits) => {
            const curve = makeBitcrusherCurve(bits);
            const lastIndex = curve.length - 1;

            expect(sampleWaveShaper(curve, 0)).toBe(0);
            expect(curve[0]).toBe(-1);
            expect(curve[lastIndex]).toBe(1);
            expect(curve[0]).toBe(-curve[lastIndex]!);

            let firstMismatch: { index: number; left: number; right: number } | null = null;
            for (let i = 0; i < curve.length / 2; i++) {
                const left = curve[i]!;
                const right = curve[lastIndex - i]!;
                if (left !== -right) {
                    firstMismatch = { index: i, left, right };
                    break;
                }
            }
            expect(firstMismatch).toBeNull();
        }
    );
});
