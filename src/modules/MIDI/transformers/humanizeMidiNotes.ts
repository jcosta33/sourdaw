import { clampVelocity } from '#/utils/midiData';
import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

import { type MidiNote } from '../models/MidiNote';

/** Applies seeded timing and either legacy velocity jitter or a selected phrase contour. */
export function humanizeMidiNotes({
    notes,
    timingAmount,
    velocityAmount,
    seed,
    noteIds,
    clampStart,
    contourOnsets,
}: {
    notes: readonly MidiNote[];
    timingAmount: number;
    velocityAmount: number;
    seed: number;
    noteIds?: readonly string[];
    clampStart?: boolean;
    contourOnsets?: ReadonlyMap<MidiNote, number>;
}): MidiNote[] {
    const rng = createSeededRandom(seed);
    if (noteIds !== undefined) {
        const ids = new Set(noteIds);
        const selected = notes.filter((note) => ids.has(note.id));
        const first = selected[0];
        if (!first) {
            return [...notes];
        }
        let minPitch = first.pitch;
        let maxPitch = minPitch;
        let minStart = contourOnsets?.get(first) ?? first.startBeat;
        let maxStart = minStart;
        for (const note of selected) {
            minPitch = Math.min(minPitch, note.pitch);
            maxPitch = Math.max(maxPitch, note.pitch);
            const onset = contourOnsets?.get(note) ?? note.startBeat;
            minStart = Math.min(minStart, onset);
            maxStart = Math.max(maxStart, onset);
        }
        const pitchRange = maxPitch - minPitch;
        const startRange = maxStart - minStart;
        return notes.map((note) => {
            if (!ids.has(note.id)) {
                return note;
            }
            const startBeat = note.startBeat + (rng() - 0.5) * timingAmount * 0.25;
            let contour = 0;
            if (pitchRange > 0) {
                contour = ((note.pitch - minPitch) / pitchRange) * 2 - 1;
            } else if (startRange > 0) {
                const onset = contourOnsets?.get(note) ?? note.startBeat;
                contour = Math.cos(((onset - minStart) / startRange) * Math.PI) * 0.5;
            }
            return {
                ...note,
                startBeat: clampStart === false ? startBeat : Math.max(Math.min(0, note.startBeat), startBeat),
                velocity: clampVelocity(note.velocity + Math.round(contour * velocityAmount * 12)),
            };
        });
    }
    return notes.map((note) => {
        const startBeat = note.startBeat + (rng() - 0.5) * timingAmount * 0.25;
        return {
            ...note,
            startBeat: clampStart === false ? startBeat : Math.max(0, startBeat),
            velocity: clampVelocity(note.velocity + Math.round((rng() - 0.5) * velocityAmount * 10)),
        };
    });
}
