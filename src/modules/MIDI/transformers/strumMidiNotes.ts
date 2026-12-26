/** Onsets closer than a sixty-fourth note belong to one chord, so a loosely played chord strums as one. */
const CHORD_ONSET_GAP_BEATS = 1 / 16;

type StrumNote = { readonly startBeat: number; readonly pitch: number };

type StrumMidiNotesInput = {
    readonly notes: readonly StrumNote[];
    readonly direction: 'up' | 'down';
    readonly amount: number;
    /** Where each note stops sounding, aligned with `notes` and in their coordinates. */
    readonly soundingEndBeats: readonly number[];
};

type ChordNote = StrumNote & { readonly index: number; readonly endBeat: number };

function groupChords(notes: readonly StrumNote[], soundingEndBeats: readonly number[]): ChordNote[][] {
    const byStart = notes
        .map(({ startBeat, pitch }, index) => ({
            startBeat,
            pitch,
            index,
            endBeat: soundingEndBeats[index] ?? Infinity,
        }))
        .toSorted((first, second) => first.startBeat - second.startBeat);
    const chords: ChordNote[][] = [];
    let previousStartBeat = -Infinity;
    for (const note of byStart) {
        const chord = chords.at(-1);
        if (chord && note.startBeat - previousStartBeat < CHORD_ONSET_GAP_BEATS) {
            chord.push(note);
        } else {
            chords.push([note]);
        }
        previousStartBeat = note.startBeat;
    }
    return chords;
}

/** The chord's step, shrunk so that no note is delayed to or past its own end. */
function chordStep(chord: readonly ChordNote[], amount: number): number {
    const limits = chord.flatMap((note, position) =>
        position > 0 ? [(note.endBeat - note.startBeat) / (position + 1)] : []
    );
    return Math.min(amount, ...limits);
}

/** The delay in beats for each note, aligned with `notes` so that repeated ids cannot collide. */
export function strumMidiNotes({ notes, direction, amount, soundingEndBeats }: StrumMidiNotesInput): number[] {
    const delays = notes.map(() => 0);
    for (const chord of groupChords(notes, soundingEndBeats)) {
        const ordered = chord.toSorted((first, second) =>
            direction === 'up' ? first.pitch - second.pitch : second.pitch - first.pitch
        );
        const step = chordStep(ordered, amount);
        for (const [position, note] of ordered.entries()) {
            delays[note.index] = position * step;
        }
    }
    return delays;
}
