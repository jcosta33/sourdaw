export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export type NoteName = (typeof NOTE_NAMES)[number];

export const FLAT_NOTE_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

export type FlatNoteName = (typeof FLAT_NOTE_NAMES)[number];

export type SpelledNoteName = NoteName | FlatNoteName;

export function getNoteNames(useFlats = false): readonly SpelledNoteName[] {
    return useFlats ? FLAT_NOTE_NAMES : NOTE_NAMES;
}

/**
 * Pitch name with octave for a MIDI note, using the convention that middle C (60) is C4.
 * Returns null for anything that is not an integer in 0..127.
 */
export function formatMidiNoteName(midiNote: number): string | null {
    if (!Number.isInteger(midiNote) || midiNote < 0 || midiNote > 127) {
        return null;
    }
    const octave = Math.floor(midiNote / 12) - 1;
    return `${NOTE_NAMES[midiNote % 12]}${octave}`;
}
