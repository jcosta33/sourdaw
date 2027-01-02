import { describe, expect, it } from 'vitest';

import { readSampleSearchPeaks } from '../readSampleSearchPeaks';

describe('search sample peaks', () => {
    it('uses the stable imported row identity for the auditioned outline', () => {
        const sample = { id: 'imported:123', name: 'Kick', category: 'Imported', duration: '0:01' };
        const item = {
            kind: 'user-sample' as const,
            id: 'user-sample:imported:123',
            sample,
            label: 'Kick',
            durationText: '0:01',
            favorite: false,
        };
        expect(
            readSampleSearchPeaks({
                item,
                auditioned: { id: sample.id, durationSec: 1, peaks: [0.2, 0.8] },
                peaksByBufferId: {},
            })
        ).toEqual([0.2, 0.8]);
        expect(
            readSampleSearchPeaks({
                item,
                auditioned: { id: 'other', durationSec: 1, peaks: [0.5] },
                peaksByBufferId: {},
            })
        ).toBeUndefined();
    });

    it('keeps the cached-buffer identity for older user samples', () => {
        const sample = { id: 'user-old', name: 'Old', category: 'Imported', duration: '0:01', audioBufferId: 'pcm' };
        const item = {
            kind: 'user-sample' as const,
            id: 'user-sample:user-old',
            sample,
            label: 'Old',
            durationText: '0:01',
            favorite: false,
        };
        expect(readSampleSearchPeaks({ item, auditioned: null, peaksByBufferId: { pcm: [0.4] } })).toEqual([0.4]);
    });
});
