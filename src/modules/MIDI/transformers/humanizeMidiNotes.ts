import { clampVelocity } from '#/utils/midiData';
import { createSeededRandom } from '#/utils/SeededRandom/SeededRandom';

import { type MidiNote } from '../models/MidiNote';

/** Applies seeded timing and either legacy velocity jitter or a selected phrase contour. */
export function humanizeMidiNotes(
    notes: readonly MidiNote[],
    timingAmount: number,
    velocityAmount: number,
    seed: number,
    options: { noteIds?: readonly string[]; clampStart?: boolean } = {}
): MidiNote[] {
    const rng = createSeededRandom(seed);
    if (options.noteIds !== undefined) {
        const ids = new Set(options.noteIds);
        const selected = notes.filter((note) => ids.has(note.id));
        if (selected.length === 0) {
            return [...notes];
        }
        let minPitch = selected[0]!.pitch;
        let maxPitch = minPitch;
        let minStart = selected[0]!.startBeat;
        let maxStart = minStart;
        for (const note of selected) {
            minPitch = Math.min(minPitch, note.pitch);
            maxPitch = Math.max(maxPitch, note.pitch);
            minStart = Math.min(minStart, note.startBeat);
            maxStart = Math.max(maxStart, note.startBeat);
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
                contour = Math.cos(((note.startBeat - minStart) / startRange) * Math.PI) * 0.5;
            }
            return {
                ...note,
                startBeat: options.clampStart === false ? startBeat : Math.max(Math.min(0, note.startBeat), startBeat),
                velocity: clampVelocity(note.velocity + Math.round(contour * velocityAmount * 12)),
            };
        });
    }
    return notes.map((note) => {
        const startBeat = note.startBeat + (rng() - 0.5) * timingAmount * 0.25;
        return {
            ...note,
            startBeat: options.clampStart === false ? startBeat : Math.max(0, startBeat),
            velocity: clampVelocity(note.velocity + Math.round((rng() - 0.5) * velocityAmount * 10)),
        };
    });
}
