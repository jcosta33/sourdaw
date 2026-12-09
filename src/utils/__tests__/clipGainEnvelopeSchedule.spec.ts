import { describe, expect, it } from 'vitest';

import {
    applyGainCurveAnchorsToParam,
    envelopeGainDbToLinear,
    foldGainCurveAnchorsToAudibleStart,
    type GainCurveAnchor,
} from '../clipGainEnvelopeSchedule';

type ParamCall =
    | Readonly<{ method: 'setValueAtTime'; value: number; time: number }>
    | Readonly<{ method: 'exponentialRampToValueAtTime'; value: number; time: number }>;

function createStrictAudioParamDouble(): { param: AudioParam; calls: ParamCall[] } {
    const calls: ParamCall[] = [];
    const assertNonNegativeTime = (method: string, time: number): void => {
        if (time < 0) {
            throw new RangeError(`${method}: time must be non-negative (received ${time})`);
        }
    };

    const param = {
        setValueAtTime(value: number, startTime: number) {
            assertNonNegativeTime('setValueAtTime', startTime);
            calls.push({ method: 'setValueAtTime', value, time: startTime });
            return param;
        },
        exponentialRampToValueAtTime(value: number, endTime: number) {
            assertNonNegativeTime('exponentialRampToValueAtTime', endTime);
            calls.push({ method: 'exponentialRampToValueAtTime', value, time: endTime });
            return param;
        },
    } as unknown as AudioParam;

    return { param, calls };
}

describe('foldGainCurveAnchorsToAudibleStart', () => {
    it('drops pre-start anchors when an anchor lands exactly on audibleStart (including negative timestamps)', () => {
        const anchors: readonly GainCurveAnchor[] = [
            { time: -1.0, gain: envelopeGainDbToLinear(-12) },
            { time: -0.25, gain: envelopeGainDbToLinear(-6) },
            { time: 0, gain: envelopeGainDbToLinear(-3) },
            { time: 1.5, gain: envelopeGainDbToLinear(0) },
        ];

        const folded = foldGainCurveAnchorsToAudibleStart(anchors, 0);

        expect(folded).toEqual([
            { time: 0, gain: envelopeGainDbToLinear(-3) },
            { time: 1.5, gain: envelopeGainDbToLinear(0) },
        ]);
    });

    it('drops pre-start anchors on an exact boundary match at a positive audibleStart', () => {
        const anchors: readonly GainCurveAnchor[] = [
            { time: 0.5, gain: envelopeGainDbToLinear(-18) },
            { time: 2.0, gain: envelopeGainDbToLinear(-6) },
            { time: 3.5, gain: envelopeGainDbToLinear(3) },
        ];

        const folded = foldGainCurveAnchorsToAudibleStart(anchors, 2.0);

        expect(folded).toEqual([
            { time: 2.0, gain: envelopeGainDbToLinear(-6) },
            { time: 3.5, gain: envelopeGainDbToLinear(3) },
        ]);
    });

    it('feeds folded exact-boundary anchors into applyGainCurveAnchorsToParam without throwing RangeError on negative times', () => {
        const anchors: readonly GainCurveAnchor[] = [
            { time: -1.0, gain: envelopeGainDbToLinear(-12) },
            { time: 0, gain: envelopeGainDbToLinear(-6) },
            { time: 2.0, gain: envelopeGainDbToLinear(0) },
        ];
        const { param, calls } = createStrictAudioParamDouble();

        const folded = foldGainCurveAnchorsToAudibleStart(anchors, 0);
        expect(() => applyGainCurveAnchorsToParam(param, folded)).not.toThrow();

        expect(calls).toEqual([
            { method: 'setValueAtTime', value: envelopeGainDbToLinear(-6), time: 0 },
            { method: 'exponentialRampToValueAtTime', value: envelopeGainDbToLinear(0), time: 2.0 },
        ]);
    });

    it('returns the original anchor array unchanged when no anchor precedes audibleStart', () => {
        const atBoundary: readonly GainCurveAnchor[] = [
            { time: 0, gain: envelopeGainDbToLinear(-6) },
            { time: 1.0, gain: envelopeGainDbToLinear(0) },
        ];
        const strictlyAfter: readonly GainCurveAnchor[] = [
            { time: 0.5, gain: envelopeGainDbToLinear(-6) },
            { time: 1.5, gain: envelopeGainDbToLinear(0) },
        ];

        expect(foldGainCurveAnchorsToAudibleStart(atBoundary, 0)).toBe(atBoundary);
        expect(foldGainCurveAnchorsToAudibleStart(strictlyAfter, 0)).toBe(strictlyAfter);
    });

    it('interpolates an exponentially held anchor at audibleStart when pre-start anchors straddle it', () => {
        const startGain = envelopeGainDbToLinear(-12);
        const endGain = envelopeGainDbToLinear(0);
        const anchors: readonly GainCurveAnchor[] = [
            { time: -1.0, gain: startGain },
            { time: 3.0, gain: endGain },
            { time: 4.0, gain: envelopeGainDbToLinear(-3) },
        ];

        // audibleStart = 0 is 1/4 of the way across [-1, 3], so linear-in-dB
        // puts the held level at -9 dB (distinct from linear-in-amplitude).
        const folded = foldGainCurveAnchorsToAudibleStart(anchors, 0);

        expect(folded).toHaveLength(3);
        expect(folded[0]!.time).toBe(0);
        expect(folded[0]!.gain).toBeCloseTo(envelopeGainDbToLinear(-9), 12);
        expect(folded.slice(1)).toEqual([
            { time: 3.0, gain: endGain },
            { time: 4.0, gain: envelopeGainDbToLinear(-3) },
        ]);
    });

    it('holds the final anchor gain at audibleStart when every anchor precedes it', () => {
        const anchors: readonly GainCurveAnchor[] = [
            { time: -2.0, gain: envelopeGainDbToLinear(-12) },
            { time: -0.5, gain: envelopeGainDbToLinear(-4) },
        ];

        expect(foldGainCurveAnchorsToAudibleStart(anchors, 0)).toEqual([{ time: 0, gain: envelopeGainDbToLinear(-4) }]);
    });

    it('returns an empty anchor list unchanged', () => {
        const empty: readonly GainCurveAnchor[] = [];
        expect(foldGainCurveAnchorsToAudibleStart(empty, 0)).toBe(empty);
    });
});
