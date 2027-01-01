import { countCodePoints } from '#/utils/countCodePoints';
import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { MAX_TRACK_NOTES_LENGTH } from '#/utils/trackNotesLimits';

type NotesPayload = { trackId: string; notes: string; expectedNotes?: string };

function readNotesPayload(action: HandlerSessionActionEntry['action'] | undefined): NotesPayload | null {
    return action?.type === 'setTrackNotes' ? action.payload : null;
}

function areLegsGuardedReversals(forward: NotesPayload, inverse: NotesPayload, redo: NotesPayload): boolean {
    if (inverse.expectedNotes === undefined || redo.expectedNotes === undefined) {
        return false;
    }
    return (
        inverse.trackId === forward.trackId &&
        redo.trackId === forward.trackId &&
        inverse.expectedNotes === forward.notes &&
        redo.notes === forward.notes &&
        redo.expectedNotes === inverse.notes
    );
}

/**
 * A saved notes edit is replayable only when its undo restores the notes the edit found, guarded by
 * the notes the edit left, and its redo is that restore reversed, all on the one track. An unguarded
 * leg would overwrite a newer edit on replay, a leg naming another track would write notes the action
 * never touched, and notes beyond the limit are no notes the project can hold. The forward is never
 * a guarded restore and its notes are bounded without exception.
 */
export function isSetTrackNotesSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const forward = readNotesPayload(entry.action);
    // A forward is the action a user or agent dispatched, never a restore: it is bounded and unguarded.
    // Only the inverse of an edit restores whatever the track held, however long.
    if (
        forward === null ||
        forward.expectedNotes !== undefined ||
        countCodePoints(forward.notes) > MAX_TRACK_NOTES_LENGTH
    ) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const inverse = readNotesPayload(entry.inverseAction);
    const redo = readNotesPayload(entry.redoAction);
    if (inverse === null || redo === null) {
        return false;
    }
    return areLegsGuardedReversals(forward, inverse, redo);
}
