import { describe, expect, it } from 'vitest';

import { describeSampleFit, describeSyncResult, formatPlayTime, formatSampleLength } from '../SamplePlayerText';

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

    it('shows a length in tenths under ten seconds and in whole seconds from there', () => {
        expect(formatSampleLength(0.4)).toBe('0:00.4');
        expect(formatSampleLength(9.94)).toBe('0:09.9');
        expect(formatSampleLength(9.96)).toBe('0:10');
        expect(formatSampleLength(59.6)).toBe('1:00');
        expect(formatSampleLength(125)).toBe('2:05');
    });
});
