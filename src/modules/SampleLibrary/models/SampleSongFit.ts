/**
 * How a sample's tempo and key compare with the song. Only a major or minor song has a key, and a
 * sample with no readable tempo or key fits neither: nothing is guessed.
 */
import { type KeyParts, readKeyParts, type SampleAnalysis } from './LibraryTypes';

export type SampleSongFit = {
    /** Equal BPM once both are rounded to whole beats per minute. */
    tempoFits: boolean;
    /** The song's key, or its relative major or minor. */
    keyFits: boolean;
};

/** Compares one sample's analysis with the song's current tempo and key. */
export type SongFitReader = (analysis: SampleAnalysis | undefined) => SampleSongFit;

const SEMITONES_PER_OCTAVE = 12;
const RELATIVE_MINOR_OFFSET = 9;
const RELATIVE_MAJOR_OFFSET = 3;

/** The song's key from the project's scale and root; undefined for any other scale or root. */
export function readSongKey({ keyRoot, scaleName }: { keyRoot: number; scaleName: string }): KeyParts | undefined {
    if (scaleName !== 'major' && scaleName !== 'minor') {
        return undefined;
    }
    if (!Number.isInteger(keyRoot) || keyRoot < 0 || keyRoot >= SEMITONES_PER_OCTAVE) {
        return undefined;
    }
    return { pitchClass: keyRoot, mode: scaleName };
}

function relativeKeyOf(key: KeyParts): KeyParts {
    if (key.mode === 'major') {
        return { pitchClass: (key.pitchClass + RELATIVE_MINOR_OFFSET) % SEMITONES_PER_OCTAVE, mode: 'minor' };
    }
    return { pitchClass: (key.pitchClass + RELATIVE_MAJOR_OFFSET) % SEMITONES_PER_OCTAVE, mode: 'major' };
}

function isSameKey(a: KeyParts, b: KeyParts): boolean {
    return a.pitchClass === b.pitchClass && a.mode === b.mode;
}

function fitsSongKey(sampleKeyName: string | undefined, songKey: KeyParts | undefined): boolean {
    const sampleKey = sampleKeyName === undefined ? undefined : readKeyParts(sampleKeyName);
    if (sampleKey === undefined || songKey === undefined) {
        return false;
    }
    return isSameKey(sampleKey, songKey) || isSameKey(sampleKey, relativeKeyOf(songKey));
}

export function readSampleSongFit({
    analysis,
    songTempo,
    songKey,
}: {
    analysis: SampleAnalysis | undefined;
    songTempo: number;
    songKey: KeyParts | undefined;
}): SampleSongFit {
    const sampleBpm = analysis?.bpm;
    return {
        tempoFits: sampleBpm !== undefined && Math.round(sampleBpm) === Math.round(songTempo),
        keyFits: fitsSongKey(analysis?.key, songKey),
    };
}

/** Both the tempo and the key fit the song. */
export function fitsSong(fit: SampleSongFit): boolean {
    return fit.tempoFits && fit.keyFits;
}
