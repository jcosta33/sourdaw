import { describe, expect, it } from 'vitest';

import { bandShare, cornerTakenBy, crossoverCurve, frequencyLabelRows, stepFrequency } from '../signalPathCrossover';

const twoBands = {
    bandCount: 2,
    frequencies: [1000],
    slope: 1,
    crossoverType: 'lr4',
    correctedLinear: true,
} as const;

describe('bandShare', () => {
    it.each([0, 1, 2, 3])('halves a two-band split at its corner for slope %i', (slope) => {
        const split = { ...twoBands, slope };

        expect(bandShare(split, 0, 1000)).toBeCloseTo(0.5, 6);
        expect(bandShare(split, 1, 1000)).toBeCloseTo(0.5, 6);
    });

    it('falls faster above the corner with a steeper slope', () => {
        const gentle = bandShare({ ...twoBands, slope: 0 }, 0, 4000);
        const steep = bandShare({ ...twoBands, slope: 3 }, 0, 4000);

        expect(steep).toBeLessThan(gentle / 10);
    });

    // Fixed numbers from the engine's linear-phase formula at 48 kHz and 24 dB per octave, worked out apart from
    // the panel: a 512-frame impulse of the two Butterworth sections, its autocorrelation to lag 63 under the
    // revision's window, scaled to unity at DC; the gains are those of the 127 taps and of the delayed input less
    // them. The old revision is not scaled where its sum is not above zero, as at 2500 Hz.
    it.each([
        { correctedLinear: true, corner: 2500, hz: 100, below: 0.9996, above: 0.0004 },
        { correctedLinear: true, corner: 200, hz: 200, below: 0.8786, above: 0.1214 },
        { correctedLinear: true, corner: 200, hz: 400, below: 0.5889, above: 0.4111 },
        { correctedLinear: true, corner: 800, hz: 800, below: 0.4129, above: 0.5871 },
        { correctedLinear: true, corner: 800, hz: 1600, below: 0.0177, above: 0.9823 },
        { correctedLinear: true, corner: 2500, hz: 2500, below: 0.2763, above: 0.7237 },
        { correctedLinear: true, corner: 2500, hz: 5000, below: 0.0033, above: 0.9967 },
        { correctedLinear: false, corner: 200, hz: 200, below: 0.6694, above: 0.3306 },
        { correctedLinear: false, corner: 200, hz: 400, below: 0.0352, above: 1.0352 },
        { correctedLinear: false, corner: 800, hz: 800, below: 0.4836, above: 1.4836 },
        { correctedLinear: false, corner: 800, hz: 1600, below: 0.043, above: 1.043 },
        { correctedLinear: false, corner: 2500, hz: 100, below: 0.009, above: 1.009 },
        { correctedLinear: false, corner: 2500, hz: 2500, below: 0.0374, above: 1.0374 },
        { correctedLinear: false, corner: 2500, hz: 5000, below: 0.0001, above: 0.9999 },
    ])(
        'splits $hz Hz at a linear-phase $corner Hz corner as the engine does (corrected: $correctedLinear)',
        ({ correctedLinear, corner, hz, below, above }) => {
            const split = {
                ...twoBands,
                frequencies: [corner],
                crossoverType: 'linear-phase',
                correctedLinear,
            } as const;

            expect(bandShare(split, 0, hz)).toBeCloseTo(below, 3);
            expect(bandShare(split, 1, hz)).toBeCloseTo(above, 3);
        }
    );

    it('draws a linear-phase band that stands over unity at the peak line and no further', () => {
        const split = {
            ...twoBands,
            frequencies: [800],
            crossoverType: 'linear-phase',
            correctedLinear: false,
        } as const;

        const reaches = crossoverCurve(split, 1)
            .slice(1)
            .split('L')
            .map((point) => Number(point.split(' ')[0]));

        expect(Math.max(...reaches)).toBe(178);
    });

    it('passes everything to a single band', () => {
        expect(bandShare({ ...twoBands, bandCount: 1 }, 0, 5000)).toBe(1);
    });
});

describe('crossover order', () => {
    it('takes, of corners on one value, the lower one going down and the upper one going up', () => {
        const corners = [200, 900, 900, 900, 5000];

        expect(cornerTakenBy(corners, 3, -1)).toBe(1);
        expect(cornerTakenBy(corners, 1, 1)).toBe(3);
        expect(cornerTakenBy(corners, 4, -1)).toBe(4);
    });

    it('takes corners a few pixels apart as one, and leaves ones further apart alone', () => {
        // 905 Hz stands a quarter of a pixel below 900 Hz; 1200 Hz stands twelve pixels below.
        const corners = [200, 900, 905, 1200];

        expect(cornerTakenBy(corners, 2, -1)).toBe(1);
        expect(cornerTakenBy(corners, 1, 1)).toBe(2);
        expect(cornerTakenBy(corners, 3, -1)).toBe(3);
    });

    it('changes the value on every step, even where a step is under one hertz', () => {
        expect(stepFrequency(30, 1, 96)).toBe(31);
        expect(stepFrequency(30, -1, 96)).toBe(29);
        expect(stepFrequency(20, -1, 12)).toBe(20);
    });
});

/** Corners that stand on or next to one another, where their labels would collide. */
const CLOSE_CORNERS = [
    [20, 20, 20, 20, 20],
    [20_000, 20_000, 20_000, 20_000, 20_000],
    [200, 201, 202, 19_000, 20_000],
];

describe('frequencyLabelRows', () => {
    it.each(CLOSE_CORNERS.map((corners) => ({ corners })))(
        'keeps labels for $corners at least 13px apart and inside the box',
        ({ corners }) => {
            const rows = frequencyLabelRows(corners);
            const gaps = rows.slice(1).map((row, index) => row - (rows[index] ?? 0));

            expect(Math.min(...gaps)).toBeGreaterThanOrEqual(13);
            expect(Math.min(...rows)).toBeGreaterThanOrEqual(55);
            expect(Math.max(...rows)).toBeLessThanOrEqual(328);
        }
    );
});
