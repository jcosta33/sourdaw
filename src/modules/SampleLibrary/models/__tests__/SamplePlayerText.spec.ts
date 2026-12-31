import { describe, expect, it } from 'vitest';

import { describeSampleFit, describeSyncResult, formatPlayTime } from '../SamplePlayerText';

describe('SamplePlayerText', () => {
    it('says how far the sample tempo stands from the song tempo', () => {
        const tempoAt = (sourceBpm: number | undefined) =>
            describeSampleFit({ sourceBpm, songTempo: 136, keyRelation: undefined }).tempo;

        expect(tempoAt(132)).toBe('4 BPM slower');
        expect(tempoAt(140)).toBe('4 BPM faster');
        expect(tempoAt(136.2)).toBe('Same tempo');
        expect(tempoAt(undefined)).toBeUndefined();
    });

    it('signs the pitch shift Sync applies', () => {
        expect(describeSyncResult(132, 136)).toBe('136 BPM, +0.5 semitones');
        expect(describeSyncResult(140, 136)).toBe('136 BPM, -0.5 semitones');
        expect(describeSyncResult(136, 136)).toBe('136 BPM, 0.0 semitones');
    });

    it('carries a rounded-up second into the minutes', () => {
        expect(formatPlayTime(3.14)).toBe('0:03.1');
        expect(formatPlayTime(59.96)).toBe('1:00.0');
    });
});
