import { describe, expect, it } from 'vitest';

import { describeOpposingVibeQuality } from '../vibeRun/describeOpposingVibeQuality';
import { partitionOpposingVibeQualities } from '../vibeRun/partitionOpposingVibeQualities';
import { readOpposingVibeQualities, type OpposingVibeQuality } from '../vibeRun/readOpposingVibeQualities';

function pull(raises: string, lowers: string): OpposingVibeQuality {
    return { raises, lowers, role: 'vocal', metric: 'frequencyBandEnergy', band: 'bass' };
}

describe('partitioning opposing characters into readings', () => {
    it.each([
        ['one opposing pair', ['warm', 'tight'], [pull('warm', 'tight')], [['warm'], ['tight']]],
        [
            'a character that opposes none standing in every reading',
            ['warm', 'vintage', 'tight'],
            [pull('warm', 'tight')],
            [
                ['warm', 'vintage'],
                ['vintage', 'tight'],
            ],
        ],
        [
            'a chain that two readings keep apart',
            ['warm', 'tight', 'bright'],
            [pull('warm', 'tight'), pull('warm', 'bright')],
            [['warm'], ['tight', 'bright']],
        ],
        [
            'a triangle that needs three readings',
            ['a', 'b', 'c'],
            [pull('a', 'b'), pull('b', 'c'), pull('c', 'a')],
            [['a'], ['b'], ['c']],
        ],
        ['no opposition', ['warm', 'tight'], [], null],
        [
            'four characters that all oppose, beyond three readings',
            ['a', 'b', 'c', 'd'],
            [pull('a', 'b'), pull('a', 'c'), pull('a', 'd'), pull('b', 'c'), pull('b', 'd'), pull('c', 'd')],
            null,
        ],
    ] satisfies readonly (readonly [string, string[], OpposingVibeQuality[], string[][] | null])[])(
        'splits %s',
        (_label, descriptors, opposing, expected) => {
            expect(partitionOpposingVibeQualities(descriptors, opposing)).toEqual(expected);
        }
    );
});

describe('stating an opposing pull', () => {
    it('names the character raising it, the one lowering it, the role and the band', () => {
        expect(describeOpposingVibeQuality(pull('warm', 'tight'))).toBe(
            "warm raises and tight lowers the vocal's bass band"
        );
    });

    it('reads a pull from the expected deltas of batches, across batches of one role', () => {
        const batch = (
            descriptor: string,
            direction: 'increase' | 'decrease',
            band = 'bass',
            metric = 'frequencyBandEnergy'
        ) => ({
            objective: { descriptors: [descriptor], role: 'vocal' as const },
            targets: [
                {
                    targetId: 'v',
                    recipeIds: [`vocal-${descriptor}`],
                    expectedDeltas: [{ descriptor, metric, band, direction }],
                    commandCount: 1,
                },
            ],
        });
        expect(readOpposingVibeQualities([batch('warm', 'increase'), batch('tight', 'decrease')])).toEqual([
            pull('warm', 'tight'),
        ]);
        expect(readOpposingVibeQualities([batch('warm', 'increase'), batch('dark', 'increase')])).toEqual([]);
        expect(
            readOpposingVibeQualities([batch('warm', 'increase', 'bass'), batch('tight', 'decrease', 'high')])
        ).toEqual([]);
        expect(
            readOpposingVibeQualities([
                batch('warm', 'increase', 'bass', 'frequencyBandEnergy'),
                batch('tight', 'decrease', 'bass', 'spectralCentroid'),
            ])
        ).toEqual([]);
        expect(readOpposingVibeQualities([batch('warm', 'increase'), batch('warm', 'decrease')])).toEqual([]);
    });
});
