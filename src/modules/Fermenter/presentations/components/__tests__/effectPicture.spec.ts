import { describe, expect, it } from 'vitest';

import { type FermenterEffectValues } from '../../../models/FermenterEffectChain';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { effectPicture, type PicturedEffect } from '../effectPicture';

const shapes = (effect: PicturedEffect, overrides: Partial<FermenterEffectValues>) =>
    effectPicture(effect, { ...DEFAULT_PATCH, ...overrides }).shapes;

describe('the effect pictures', () => {
    it.each(['voice', 'distortion', 'compressor'] as const)(
        'draws the untouched signal for %s while the engine skips it',
        (effect) => {
            const { lines, reference } = shapes(effect, { distDrive: 8, compRatio: 20 });

            for (const point of lines[0]!.points) {
                const [from, to] = reference!;
                const onReference = from!.y + ((point.x - from!.x) / (to!.x - from!.x)) * (to!.y - from!.y);
                expect(point.y).toBeCloseTo(onReference, 10);
            }
        }
    );

    it('marks the compressor’s threshold with its makeup on top, at a hard corner', () => {
        const { dot, lines } = shapes('compressor', { compThreshold: -20, compRatio: 4, compMix: 1 });

        // -20 dB in comes out at -12.5 dB.
        expect(dot!.x).toBeCloseTo(40 / 60, 10);
        expect(dot!.y).toBeCloseTo(47.5 / 60, 10);
        expect(lines[0]!.points).toContainEqual(dot);
    });

    it('shows only the dry pulse, at full height, while the delay is off', () => {
        expect(shapes('delay', {}).pulses).toEqual([{ x: 0, y: 1 }]);
    });

    it('stands each delay repeat one time further on, lower by the feedback', () => {
        const { pulses } = shapes('delay', { delayTime: 500, delayFeedback: 0.5, delayMix: 0.4 });

        expect(pulses.map((pulse) => pulse.x)).toEqual([0, 0.25, 0.5, 0.75, 1]);
        expect(pulses.map((pulse) => pulse.y)).toEqual([0.6, 0.4, 0.2, 0.1, 0.05]);
    });
});
