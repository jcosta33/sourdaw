import { projectShortMidiOverlapRemoval } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';

import { formatContextTrackName } from './formatContextTrackName';

function round(value: number): number {
    return Math.round(value * 1_000_000) / 1_000_000;
}

/** The overlap removal in words, or `null` when the notes project no shortening. */
export function describeShortOverlapRemoval(
    action: Extract<AppAction, { type: 'removeShortMidiOverlaps' }>,
    context: ProjectContext
): string | null {
    const projected = projectShortMidiOverlapRemoval({
        notes: action.payload.expectedNotes,
        tempo: action.payload.expectedTempo,
        maximumOverlapMs: action.payload.maximumOverlapMs,
    });
    if (!projected) {
        return null;
    }
    const trackName = formatContextTrackName(action.payload.expectedTrackId, context) ?? action.payload.trackName;
    const notesById = new Map(action.payload.expectedNotes.map((note) => [note.id, note]));
    const noteChanges = projected.shortenedNotes
        .map((note) => {
            const sourceNote = notesById.get(note.noteId);
            const noteRef = sourceNote
                ? `note (pitch ${String(sourceNote.pitch)} at beat ${String(sourceNote.startBeat)})`
                : 'note';
            return `${noteRef} duration ${String(round(note.previousDuration))} → ${String(round(note.nextDuration))} beats (remove ${String(round(note.overlapMs))} ms overlap)`;
        })
        .join('; ');
    return `Track "${trackName}", clip "${action.payload.clipName}": shorten ${String(projected.shortenedNotes.length)} same-pitch/channel overlap${projected.shortenedNotes.length === 1 ? '' : 's'} strictly below ${String(action.payload.maximumOverlapMs)} ms; ${noteChanges}; preserve note starts, pitches, velocities, channels, expression, articulations, and overlaps at or above ${String(action.payload.maximumOverlapMs)} ms`;
}
