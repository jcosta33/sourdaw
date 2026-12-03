import { describe, expect, it } from 'vitest';

import { compressorOutputDb } from '../compressorTransferCurve';

const THRESHOLD = -24;
const KNEE = 30;
const RATIO = 4;

describe('compressorOutputDb — the knee runs from the threshold to threshold + knee', () => {
    it('is exactly unity at and below the threshold', () => {
        for (const inputDb of [-60, -45, -39, -30, -24.0001, -24]) {
            expect(compressorOutputDb(inputDb, THRESHOLD, RATIO, KNEE)).toBe(inputDb);
        }
    });

    it('compresses inside the knee without reaching the ratio line', () => {
        for (const inputDb of [-23, -15, -9]) {
            const output = compressorOutputDb(inputDb, THRESHOLD, RATIO, KNEE);
            expect(output).toBeLessThan(inputDb);
            expect(output).toBeGreaterThan(THRESHOLD + (inputDb - THRESHOLD) / RATIO);
        }
    });

    it('follows the ratio slope above threshold + knee, joined to the knee without a step', () => {
        const kneeEnd = THRESHOLD + KNEE;
        const atEnd = compressorOutputDb(kneeEnd, THRESHOLD, RATIO, KNEE);
        const justBelow = compressorOutputDb(kneeEnd - 0.001, THRESHOLD, RATIO, KNEE);
        expect(atEnd - justBelow).toBeGreaterThan(0);
        expect(atEnd - justBelow).toBeLessThan(0.001);
        for (const inputDb of [kneeEnd + 3, kneeEnd + 10, kneeEnd + 20]) {
            const slope =
                compressorOutputDb(inputDb + 1, THRESHOLD, RATIO, KNEE) -
                compressorOutputDb(inputDb, THRESHOLD, RATIO, KNEE);
            expect(slope).toBeCloseTo(1 / RATIO, 10);
        }
    });

    it('bends the slope smoothly: it falls from 1 toward 1/ratio across the knee', () => {
        const slopeAt = (inputDb: number): number =>
            (compressorOutputDb(inputDb + 0.01, THRESHOLD, RATIO, KNEE) -
                compressorOutputDb(inputDb, THRESHOLD, RATIO, KNEE)) /
            0.01;
        expect(slopeAt(-23.9)).toBeGreaterThan(0.95);
        expect(slopeAt(-9)).toBeLessThan(slopeAt(-20));
        expect(slopeAt(THRESHOLD + KNEE - 0.02)).toBeCloseTo(1 / RATIO, 1);
    });

    it('is a hard knee at the threshold when the knee is 0', () => {
        expect(compressorOutputDb(-24, THRESHOLD, RATIO, 0)).toBe(-24);
        expect(compressorOutputDb(-12, THRESHOLD, RATIO, 0)).toBeCloseTo(-21, 10);
    });
});
