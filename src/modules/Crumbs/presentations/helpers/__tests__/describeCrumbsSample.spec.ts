import { describe, expect, it } from 'vitest';

import { describeCrumbsSample } from '../describeCrumbsSample';

import type { SampleCategory, SampleMeta } from '../../../models/CrumbsTypes';

function sample(overrides: Partial<SampleMeta>): SampleMeta {
    return {
        sampleId: 1,
        sampleRate: 44100,
        channels: 1,
        frameCount: 92610,
        durationSecs: 2.1,
        detectedRoot: 61,
        detectedBpm: 90,
        category: 'loop',
        filePath: '/loops/a.wav',
        fileName: 'a.wav',
        ...overrides,
    };
}

describe('describeCrumbsSample', () => {
    it('prints each fact of a sample with its unit', () => {
        expect(describeCrumbsSample(sample({}))).toEqual([
            { term: 'Length', value: '2.10 s' },
            { term: 'Rate', value: '44.1 kHz' },
            { term: 'Root', value: 'C#4' },
            { term: 'Tempo', value: '90.0 BPM' },
            { term: 'Type', value: 'Loop' },
        ]);
    });

    it.each<{ category: SampleCategory; word: string }>([
        { category: 'percussive', word: 'Percussive' },
        { category: 'tonal', word: 'Tonal' },
        { category: 'unknown', word: '—' },
    ])('names the $category type as $word', ({ category, word }) => {
        expect(describeCrumbsSample(sample({ category }))).toContainEqual({ term: 'Type', value: word });
    });
});
