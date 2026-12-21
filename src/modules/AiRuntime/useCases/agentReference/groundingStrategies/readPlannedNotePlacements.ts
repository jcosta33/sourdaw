import { type ProjectContext } from '../../../models/ProjectContext';
import { type ToolCallResult } from '../../../models/ToolCallResult';

/** One note a planned call places: its pitch class and the beats a request may state for its start. */
export type NotePlacement = { pitchClass: number; startBeats: readonly number[] };

const PITCH_CLASS_COUNT = 12;

/** A note's start is relative to its clip, so a request may state it as written or counted from the song start. */
function readPlacement(note: unknown, clipStartBeat: number | undefined): NotePlacement | null {
    if (typeof note !== 'object' || note === null || !('pitch' in note) || !('startBeat' in note)) {
        return null;
    }
    const { pitch, startBeat } = note;
    if (typeof pitch !== 'number' || !Number.isInteger(pitch) || typeof startBeat !== 'number') {
        return null;
    }
    const startBeats = clipStartBeat === undefined ? [startBeat] : [startBeat, clipStartBeat + startBeat];
    return { pitchClass: ((pitch % PITCH_CLASS_COUNT) + PITCH_CLASS_COUNT) % PITCH_CLASS_COUNT, startBeats };
}

/** The notes `addNotes` adds and the notes an `editMidiNotes` insert adds; every other call adds none. */
function readCallNotes(call: Pick<ToolCallResult, 'name' | 'arguments'>): unknown[] {
    if (call.name === 'addNotes') {
        const { notes } = call.arguments;
        return Array.isArray(notes) ? notes : [];
    }
    if (call.name !== 'editMidiNotes') {
        return [];
    }
    const { operations } = call.arguments;
    if (!Array.isArray(operations)) {
        return [];
    }
    return operations.flatMap(readInsertedNotes);
}

function readInsertedNotes(operation: unknown): unknown[] {
    if (typeof operation !== 'object' || operation === null || !('type' in operation) || !('note' in operation)) {
        return [];
    }
    return operation.type === 'insert' ? [operation.note] : [];
}

/** Every note the planned calls place, one entry per note, in plan order. */
export function readPlannedNotePlacements(
    calls: readonly Pick<ToolCallResult, 'name' | 'arguments'>[],
    context: ProjectContext
): NotePlacement[] {
    const clips = context.tracks.flatMap((track) => track.clips);
    return calls.flatMap((call) => {
        const clipStartBeat = clips.find((clip) => clip.id === call.arguments.clipId)?.startBeat;
        return readCallNotes(call)
            .map((note) => readPlacement(note, clipStartBeat))
            .filter((placement): placement is NotePlacement => placement !== null);
    });
}
