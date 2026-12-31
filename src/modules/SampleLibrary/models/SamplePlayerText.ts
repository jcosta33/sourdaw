/** The words and figures the sample player writes about a sample and the song. */
import { type KeyRelation } from './SampleSongFit';

const SEMITONES_PER_OCTAVE = 12;
const TENTHS_PER_MINUTE = 600;
const TENTHS_SHOWN_BELOW = 100;

const KEY_WORDS: Record<KeyRelation, { key: string; keyRest: string }> = {
    same: { key: 'Same key', keyRest: ' as the song' },
    relative: { key: 'Relative key', keyRest: '' },
};

export type SampleFitText = {
    /** How the keys meet; undefined when they do not. */
    key: string | undefined;
    /** The words that finish `key` where there is room for them. */
    keyRest: string | undefined;
    /** How the sample's tempo stands against the song's; undefined when the sample's is unknown. */
    tempo: string | undefined;
};

function describeTempo(sourceBpm: number, songTempo: number): string {
    const difference = Math.round(sourceBpm) - Math.round(songTempo);
    if (difference === 0) {
        return 'Same tempo';
    }
    if (difference > 0) {
        return `${difference} BPM faster`;
    }
    const shortfall = -difference;
    return `${shortfall} BPM slower`;
}

export function describeSampleFit({
    sourceBpm,
    songTempo,
    keyRelation,
}: {
    sourceBpm: number | undefined;
    songTempo: number;
    keyRelation: KeyRelation | undefined;
}): SampleFitText {
    let words: (typeof KEY_WORDS)[KeyRelation] | undefined;
    if (keyRelation !== undefined) {
        words = KEY_WORDS[keyRelation];
    }
    let tempo: string | undefined;
    if (sourceBpm !== undefined) {
        tempo = describeTempo(sourceBpm, songTempo);
    }
    return { key: words?.key, keyRest: words?.keyRest, tempo };
}

function formatSongTempo(songTempo: number): string {
    if (Number.isInteger(songTempo)) {
        return String(songTempo);
    }
    return songTempo.toFixed(1);
}

function formatShift(semitones: number): string {
    if (semitones === 0) {
        return '0.0';
    }
    const figure = semitones.toFixed(1);
    if (semitones > 0) {
        return `+${figure}`;
    }
    return figure;
}

/** What Sync does to a sample: the tempo it plays at and how far that moves its pitch. */
export function describeSyncResult(sourceBpm: number, songTempo: number): string {
    const semitones = Math.round(SEMITONES_PER_OCTAVE * Math.log2(songTempo / sourceBpm) * 10) / 10;
    return `${formatSongTempo(songTempo)} BPM, ${formatShift(semitones)} semitones`;
}

/** Minutes, seconds and tenths, as `0:03.1`. */
export function formatPlayTime(seconds: number): string {
    // Rounded before it is split, so 59.96 reads 1:00.0 and never 0:60.0.
    const tenths = Math.round(seconds * 10);
    const minutes = Math.floor(tenths / TENTHS_PER_MINUTE);
    const rest = (tenths - minutes * TENTHS_PER_MINUTE) / 10;
    return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`;
}

/** A sample's length in a list: tenths under ten seconds, where they tell short sounds apart, else `0:12`. */
export function formatSampleLength(seconds: number): string {
    if (Math.round(seconds * 10) < TENTHS_SHOWN_BELOW) {
        return formatPlayTime(seconds);
    }
    const whole = Math.round(seconds);
    const minutes = Math.floor(whole / 60);
    const rest = whole - minutes * 60;
    return `${minutes}:${String(rest).padStart(2, '0')}`;
}
