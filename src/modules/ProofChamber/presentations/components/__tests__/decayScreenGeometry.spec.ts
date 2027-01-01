import { describe, expect, it } from 'vitest';

import { measuredCurve, type DecayScreenBand } from '../decayScreenGeometry';

const MEASURED = [
    { frequencyHz: 100, seconds: 1 },
    { frequencyHz: 200, seconds: 1 },
    { frequencyHz: 400, seconds: 4 },
    { frequencyHz: 800, seconds: 4.2 },
    { frequencyHz: 1600, seconds: 0.5 },
];

function band({ frequencyHz, seconds }: (typeof MEASURED)[number]): DecayScreenBand {
    return { frequencyHz, secondsToDrop: { 10: 0, 20: 0, 30: 0, 40: 0, 50: 0, 60: seconds } };
}

describe('measuredCurve', () => {
    it('bends smoothly through each measured point without overshooting its neighbours', () => {
        const curve = measuredCurve(MEASURED.map(band), 60);
        function secondsAt(hz: number): number {
            return curve(hz) ?? Number.NaN;
        }

        for (const [index, upper] of MEASURED.entries()) {
            expect(secondsAt(upper.frequencyHz)).toBeCloseTo(upper.seconds, 10);
            const lower = MEASURED[index - 1] ?? upper;
            for (let step = 1; step < 20; step++) {
                const between = secondsAt(lower.frequencyHz * (upper.frequencyHz / lower.frequencyHz) ** (step / 20));
                expect(between).toBeGreaterThanOrEqual(Math.min(lower.seconds, upper.seconds) - 1e-9);
                expect(between).toBeLessThanOrEqual(Math.max(lower.seconds, upper.seconds) + 1e-9);
            }
        }

        // Straight lines would change slope abruptly at 400 Hz.
        const nudge = 1e-6;
        const slopeBelow = (secondsAt(400) - secondsAt(400 * Math.exp(-nudge))) / nudge;
        const slopeAbove = (secondsAt(400 * Math.exp(nudge)) - secondsAt(400)) / nudge;
        expect(slopeBelow).toBeCloseTo(slopeAbove, 3);
    });
});
