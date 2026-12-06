import { describe, expect, it } from 'vitest';

import { dynamicsCompressorStaticOutputDb } from '#/utils/dynamicsCompressorMakeupLaw';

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

describe("compressorOutputDb — the node's ranges", () => {
    it('draws a ratio above 20 as the ratio-20 curve, as the node clamps it', () => {
        for (const inputDb of [-10, -3, 0]) {
            expect(compressorOutputDb(inputDb, -20, 25, 6)).toBe(compressorOutputDb(inputDb, -20, 20, 6));
        }
    });

    it('draws a knee above 40 dB as the 40 dB knee and a threshold below -100 dB as -100 dB', () => {
        for (const inputDb of [-90, -70, -50, -20]) {
            expect(compressorOutputDb(inputDb, -80, 4, 60)).toBe(compressorOutputDb(inputDb, -80, 4, 40));
            expect(compressorOutputDb(inputDb, -110, 4, 6)).toBe(compressorOutputDb(inputDb, -100, 4, 6));
        }
    });

    it("draws the node's own curve across its ranges and beyond them", () => {
        // The port rounds every step to single precision as Blink does, and its knee search branches on those
        // rounded slopes, so the curves part by up to 0.015 dB (measured at the widest knee); drawing an
        // unclamped setting parts them by more than this bound.
        const SINGLE_PRECISION_DB = 0.02;
        for (const thresholdDb of [-40, -20, -110]) {
            for (const ratio of [4, 20, 25]) {
                for (const kneeDb of [0, 6, 60]) {
                    for (const inputDb of [-120, -60, -45, -35, -25, -18, -10, -3, 0, 6]) {
                        const drawn = compressorOutputDb(inputDb, thresholdDb, ratio, kneeDb);
                        const node = dynamicsCompressorStaticOutputDb({ thresholdDb, ratio, kneeDb }, inputDb);
                        expect(Math.abs(drawn - node)).toBeLessThan(SINGLE_PRECISION_DB);
                    }
                }
            }
        }
    });
});
