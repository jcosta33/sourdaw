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

    it.each([
        [
            'a band of the band-energy metric',
            { ...pull('warm', 'tight'), band: 'presence' },
            "warm raises and tight lowers the vocal's presence band",
        ],
        [
            'a metric with no band',
            { ...pull('bright', 'dark'), metric: 'spectralCentroid', band: null },
            "bright raises and dark lowers the vocal's spectral centroid",
        ],
        [
            'a band-energy metric stated with no band',
            { ...pull('warm', 'tight'), band: null },
            "warm raises and tight lowers the vocal's frequency-band energy",
        ],
        [
            'a banded metric that is not band energy',
            { ...pull('bright', 'dark'), metric: 'spectralCentroid', band: 'mid' },
            "bright raises and dark lowers the vocal's spectral centroid (mid)",
        ],
    ] satisfies readonly (readonly [string, OpposingVibeQuality, string])[])(
        'states %s as the measure it pulls',
        (_label, quality, expected) => {
            expect(describeOpposingVibeQuality(quality)).toBe(expected);
        }
    );

    it('reads a pull from the expected deltas of batches, across batches of one role', () => {
        const batch = (
            descriptor: string,
            direction: 'increase' | 'decrease',
            band = 'bass',
            metric = 'frequencyBandEnergy',
            targetId = 'v',
            role: 'vocal' | 'drums' = 'vocal'
        ) => ({
            objective: { descriptors: [descriptor], role },
            targets: [
                {
                    targetId,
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
        expect(
            readOpposingVibeQualities([
                batch('warm', 'increase', 'bass', 'frequencyBandEnergy', 'v1'),
                batch('tight', 'decrease', 'bass', 'frequencyBandEnergy', 'v2'),
            ])
        ).toEqual([]);
        expect(
            readOpposingVibeQualities([
                batch('warm', 'increase', 'bass', 'frequencyBandEnergy', 'v1'),
                batch('dark', 'increase', 'bass', 'frequencyBandEnergy', 'v2'),
                batch('tight', 'decrease', 'bass', 'frequencyBandEnergy', 'v2'),
            ])
        ).toEqual([pull('dark', 'tight')]);
        expect(
            readOpposingVibeQualities([
                batch('warm', 'increase', 'bass', 'frequencyBandEnergy', 'v1'),
                batch('tight', 'decrease', 'bass', 'frequencyBandEnergy', 'v1'),
                batch('warm', 'increase', 'bass', 'frequencyBandEnergy', 'v2'),
                batch('tight', 'decrease', 'bass', 'frequencyBandEnergy', 'v2'),
            ])
        ).toEqual([pull('warm', 'tight')]);
        expect(
            readOpposingVibeQualities([
                batch('warm', 'increase', 'bass', 'frequencyBandEnergy', 'v', 'vocal'),
                batch('tight', 'decrease', 'bass', 'frequencyBandEnergy', 'v', 'drums'),
            ])
        ).toEqual([]);
    });
});
