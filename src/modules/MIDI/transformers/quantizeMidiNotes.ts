import { quantizeBeatToGrid } from '#/utils/Music/quantizeBeatToGrid';

import { type MidiNote } from '../models/MidiNote';

type QuantizeMidiNotesInput = {
    notes: readonly MidiNote[];
    gridSize: number;
    strength?: number;
    swing?: number;
    noteIds?: readonly string[];
    gridOriginBeat?: number;
};

export function quantizeMidiNotes({
    notes,
    gridSize,
    strength = 1,
    swing = 0,
    noteIds,
    gridOriginBeat = 0,
}: QuantizeMidiNotesInput): MidiNote[] {
    const targetIds = noteIds && noteIds.length > 0 ? new Set(noteIds) : null;
    const origin = Number.isFinite(gridOriginBeat) ? gridOriginBeat : 0;
    return notes.map((note) => {
        if (targetIds && !targetIds.has(note.id)) {
            return note;
        }
        const quantizedSongBeat = quantizeBeatToGrid({
            beat: note.startBeat + origin,
            gridSize,
            strength,
            swing,
        });
        const startBeat = quantizedSongBeat - origin;

        return { ...note, startBeat };
    });
}
