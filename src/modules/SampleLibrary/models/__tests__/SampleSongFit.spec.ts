import { describe, expect, it } from 'vitest';

import { type KeyParts, makeMusicalKey, type MusicalKey, toBpm } from '../LibraryTypes';
import { fitsSong, readSampleSongFit, readSongKey } from '../SampleSongFit';

const C_MAJOR: KeyParts = { pitchClass: 0, mode: 'major' };
const A_MINOR: KeyParts = { pitchClass: 9, mode: 'minor' };
const G_SHARP_MAJOR: KeyParts = { pitchClass: 8, mode: 'major' };

function keyFits(sampleKey: MusicalKey | undefined, songKey: KeyParts | undefined): boolean {
    return readSampleSongFit({ analysis: { key: sampleKey }, songTempo: 120, songKey }).keyFits;
}

describe('readSongKey', () => {
    it('reads the project root and mode for a major or minor scale', () => {
        expect(readSongKey({ keyRoot: 0, scaleName: 'major' })).toEqual(C_MAJOR);
        expect(readSongKey({ keyRoot: 9, scaleName: 'minor' })).toEqual(A_MINOR);
    });

    it('has no song key for a chromatic or other scale', () => {
        expect(readSongKey({ keyRoot: 9, scaleName: 'chromatic' })).toBeUndefined();
        expect(readSongKey({ keyRoot: 9, scaleName: 'dorian' })).toBeUndefined();
    });

    it('has no song key for a root outside the twelve pitch classes', () => {
        expect(readSongKey({ keyRoot: 12, scaleName: 'major' })).toBeUndefined();
        expect(readSongKey({ keyRoot: -1, scaleName: 'minor' })).toBeUndefined();
        expect(readSongKey({ keyRoot: 1.5, scaleName: 'minor' })).toBeUndefined();
    });
});

describe('readSampleSongFit — key', () => {
    it('fits the song key itself', () => {
        expect(keyFits(makeMusicalKey('G#', 'major'), G_SHARP_MAJOR)).toBe(true);
        expect(keyFits(makeMusicalKey('A', 'minor'), A_MINOR)).toBe(true);
    });

    it('fits the relative minor of a major song and the relative major of a minor song', () => {
        expect(keyFits(makeMusicalKey('A', 'minor'), C_MAJOR)).toBe(true);
        expect(keyFits(makeMusicalKey('C', 'major'), A_MINOR)).toBe(true);
        expect(keyFits(makeMusicalKey('F', 'minor'), G_SHARP_MAJOR)).toBe(true);
    });

    it('does not fit the parallel key or an unrelated one', () => {
        expect(keyFits(makeMusicalKey('C', 'major'), { pitchClass: 0, mode: 'minor' })).toBe(false);
        expect(keyFits(makeMusicalKey('D', 'major'), C_MAJOR)).toBe(false);
    });

    it('does not fit when either side has no key', () => {
        expect(keyFits(undefined, C_MAJOR)).toBe(false);
        expect(keyFits(makeMusicalKey('A', 'minor'), undefined)).toBe(false);
    });
});

describe('readSampleSongFit — tempo', () => {
    it('fits the tempo when the rounded BPMs are equal', () => {
        const fit = readSampleSongFit({ analysis: { bpm: toBpm(131.6) }, songTempo: 132, songKey: undefined });
        expect(fit.tempoFits).toBe(true);
    });

    it('does not fit the tempo when the rounded BPMs differ or the sample has none', () => {
        const slower = readSampleSongFit({ analysis: { bpm: toBpm(130.4) }, songTempo: 132, songKey: undefined });
        const unknown = readSampleSongFit({ analysis: undefined, songTempo: 132, songKey: undefined });
        expect(slower.tempoFits).toBe(false);
        expect(unknown.tempoFits).toBe(false);
    });
});

describe('fitsSong', () => {
    it('is true only when the tempo and the key both fit', () => {
        expect(fitsSong({ tempoFits: true, keyFits: true })).toBe(true);
        expect(fitsSong({ tempoFits: false, keyFits: true })).toBe(false);
        expect(fitsSong({ tempoFits: true, keyFits: false })).toBe(false);
    });
});
