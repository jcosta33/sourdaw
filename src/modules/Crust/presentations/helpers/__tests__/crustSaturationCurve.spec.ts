import { describe, expect, it } from 'vitest';

import { type CrustSaturationSettings, crustSaturationOutput, isCrustSaturationActing } from '../crustSaturationCurve';

/** Full mix and no drive, so the output is the type's curve alone. */
const WET: CrustSaturationSettings = { satEnabled: true, satAlgorithm: 'soft', satDrive: 0, satMix: 100 };

/** The drive that doubles the level. */
const DOUBLE_DB = 20 * Math.log10(2);

const output = (settings: Partial<CrustSaturationSettings>, input: number): number =>
    crustSaturationOutput({ ...WET, ...settings }, input);

describe('Crust saturation at a steady level', () => {
    it.each([
        ['off', { satEnabled: false }],
        ['mixed out', { satMix: 0 }],
    ] as const)('leaves the level unchanged while the stage is %s, whatever its drive', (_state, settings) => {
        expect(isCrustSaturationActing({ ...WET, ...settings })).toBe(false);
        expect(output({ ...settings, satDrive: 18, satAlgorithm: 'fold' }, 0.7)).toBe(0.7);
    });

    it('acts once the stage is on and any of it is mixed in', () => {
        expect(isCrustSaturationActing({ ...WET, satMix: 1 })).toBe(true);
    });

    it('soft clips with the hyperbolic tangent', () => {
        expect(output({ satAlgorithm: 'soft' }, 0.5)).toBeCloseTo(Math.tanh(0.5), 12);
        expect(output({ satAlgorithm: 'soft' }, -0.5)).toBeCloseTo(-Math.tanh(0.5), 12);
    });

    it('hard clips linearly, then round a parabolic corner, then flat', () => {
        // Below two thirds of full scale the level passes; at full scale the corner gives 11/12.
        expect(output({ satAlgorithm: 'hard' }, 0.5)).toBeCloseTo(0.5, 12);
        expect(output({ satAlgorithm: 'hard' }, 1)).toBeCloseTo(11 / 12, 12);
        expect(output({ satAlgorithm: 'hard' }, -1)).toBeCloseTo(-11 / 12, 12);
        expect(output({ satAlgorithm: 'hard', satDrive: DOUBLE_DB }, 1)).toBeCloseTo(1, 12);
    });

    it('compresses tape towards full scale', () => {
        expect(output({ satAlgorithm: 'tape' }, 1)).toBeCloseTo(0.5, 12);
        expect(output({ satAlgorithm: 'tape' }, -0.25)).toBeCloseTo(-0.2, 12);
    });

    it('saturates the upper half of tube sooner than the lower', () => {
        expect(output({ satAlgorithm: 'tube' }, 0.5)).toBeCloseTo(Math.tanh(0.675) / 1.1, 12);
        expect(output({ satAlgorithm: 'tube' }, -0.5)).toBeCloseTo(Math.tanh(-0.375) / 1.1, 12);
    });

    it('folds a level past full scale back down', () => {
        expect(output({ satAlgorithm: 'fold' }, 0.5)).toBeCloseTo(0.5, 12);
        expect(output({ satAlgorithm: 'fold', satDrive: DOUBLE_DB }, 0.75)).toBeCloseTo(0.5, 12);
        expect(output({ satAlgorithm: 'fold', satDrive: DOUBLE_DB }, -0.75)).toBeCloseTo(-0.5, 12);
        expect(output({ satAlgorithm: 'fold', satDrive: DOUBLE_DB }, 1)).toBeCloseTo(0, 12);
    });

    it('raises the level into the curve by the drive in decibels', () => {
        expect(output({ satDrive: 12 }, 0.25)).toBeCloseTo(Math.tanh(0.25 * 10 ** (12 / 20)), 12);
    });

    it('holds a stored drive inside the range the engine runs', () => {
        expect(output({ satDrive: 40 }, 0.1)).toBe(output({ satDrive: 24 }, 0.1));
        expect(output({ satDrive: -6 }, 0.1)).toBe(output({ satDrive: 0 }, 0.1));
    });

    it('blends the curve against the dry level by the mix', () => {
        expect(output({ satAlgorithm: 'tape', satMix: 30 }, 1)).toBeCloseTo(1 + (0.5 - 1) * 0.3, 12);
    });

    it.each(['soft', 'hard', 'tape', 'tube', 'fold'] as const)(
        'stays finite and inside full scale for %s across the drawn input',
        (satAlgorithm) => {
            for (let step = -58; step <= 58; step += 1) {
                const level = output({ satAlgorithm, satDrive: 18 }, step / 58);

                expect(Number.isFinite(level)).toBe(true);
                expect(Math.abs(level)).toBeLessThanOrEqual(1);
            }
        }
    );
});
