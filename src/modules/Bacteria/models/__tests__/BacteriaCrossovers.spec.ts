import { describe, expect, it } from 'vitest';

import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';

import {
    CROSSOVER_FREQ_KEYS,
    moveCrossover,
    readPlayedCrossovers,
    replayCrossovers,
    writeCrossover,
} from '../BacteriaCrossovers';

/** The engine's push rule, transcribed apart from the one under test. */
function playOnEngine(saved: Record<string, number>, start: number[] = [200, 800, 2500, 6000, 12000]): number[] {
    const corners = [...start];
    for (const [paramId, value] of orderDeviceParametersForReplay('bacteria', saved)) {
        const index = CROSSOVER_FREQ_KEYS.findIndex((key) => key === paramId);
        if (index < 0) {
            continue;
        }
        corners[index] = Math.min(20_000, Math.max(20, value));
        for (let lower = index - 1; lower >= 0; lower--) {
            corners[lower] = Math.min(corners[lower]!, corners[lower + 1]!);
        }
        for (let higher = index + 1; higher < corners.length; higher++) {
            corners[higher] = Math.max(corners[higher]!, corners[higher - 1]!);
        }
    }
    return corners;
}

describe('readPlayedCrossovers', () => {
    it.each<{ name: string; saved: Record<string, number>; played: number[] }>([
        {
            name: 'two on-screen corners saved out of order',
            saved: { bandCount: 3, crossoverFreq1: 5000, crossoverFreq2: 800 },
            played: [800, 800, 5000, 6000, 12000],
        },
        {
            name: 'a corner beyond the band count saved below the one on screen',
            saved: { bandCount: 2, crossoverFreq1: 3000, crossoverFreq2: 800 },
            played: [3000, 3000, 3000, 6000, 12000],
        },
        {
            name: 'all five saved in reverse',
            saved: {
                bandCount: 6,
                crossoverFreq1: 12000,
                crossoverFreq2: 6000,
                crossoverFreq3: 2500,
                crossoverFreq4: 800,
                crossoverFreq5: 200,
            },
            played: [200, 200, 200, 200, 200],
        },
        {
            name: 'only some corners saved',
            saved: { bandCount: 4, crossoverFreq3: 100 },
            played: [100, 100, 100, 6000, 12000],
        },
    ])('reads all five as the engine plays $name', ({ saved, played }) => {
        expect(playOnEngine(saved)).toEqual(played);
        expect(readPlayedCrossovers(saved)).toEqual(played);
    });
});

/** A write of some corners only, as a preset load or an undo makes one: what it left saved and what it replaced. */
describe('replayCrossovers', () => {
    it('sends a corner the write left alone that now plays something other than it saves', () => {
        const before = { crossoverFreq1: 200, crossoverFreq2: 800 };
        const saved = { crossoverFreq1: 200, crossoverFreq2: 100 };

        const sent = replayCrossovers(saved, { crossoverFreq2: 800 });

        expect(sent).toEqual({ crossoverFreq1: 100, crossoverFreq2: 100 });
        expect(playOnEngine(sent, readPlayedCrossovers(before))).toEqual(readPlayedCrossovers(saved));
    });

    it('sends a corner the write left alone that played something other than it saved until now', () => {
        const before = { crossoverFreq1: 200, crossoverFreq2: 100 };
        const saved = { crossoverFreq1: 200, crossoverFreq2: 800 };

        const sent = replayCrossovers(saved, { crossoverFreq2: 100 });

        expect(sent).toEqual({ crossoverFreq1: 200, crossoverFreq2: 800 });
        expect(playOnEngine(sent, readPlayedCrossovers(before))).toEqual(readPlayedCrossovers(saved));
    });

    it('sends nothing for a write that touches no corner', () => {
        expect(replayCrossovers({ crossoverFreq1: 5000, crossoverFreq2: 800 }, { bandCount: 2 })).toEqual({});
    });
});

describe('moveCrossover', () => {
    const corners = [200, 800, 2500, 6000, 12000];

    it('stops at the neighbours on screen', () => {
        expect(moveCrossover(corners, 3, 0, 5000)).toEqual([800, 800, 2500, 6000, 12000]);
        expect(moveCrossover(corners, 3, 1, 50)).toEqual([200, 200, 2500, 6000, 12000]);
    });

    it('stops the outermost corners on screen at the ends of hearing', () => {
        expect(moveCrossover(corners, 3, 0, 1)).toEqual([20, 800, 2500, 6000, 12000]);
        expect(moveCrossover(corners, 3, 1, 30_000)).toEqual([200, 20_000, 20_000, 20_000, 20_000]);
    });

    it('carries the corners beyond the band count along', () => {
        expect(moveCrossover(corners, 2, 0, 3000)).toEqual([3000, 3000, 3000, 6000, 12000]);
    });

    it('leaves corners in an order the engine accepts in any sequence of writes', () => {
        const target = moveCrossover(corners, 2, 0, 7000);
        const reversed = [4, 3, 2, 1, 0].reduce(
            (played, index) => writeCrossover(played, index, target[index]!),
            corners
        );

        expect(reversed).toEqual(target);
    });
});
