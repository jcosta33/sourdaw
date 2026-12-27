import { type AppAction } from '#/utils/handlerContract';

import { type MidiNotesSnapshot } from '../../events/midiAppActions';
import { type MidiNote } from '../../models/MidiNote';
import { midiNotesEqual } from '../../transformers/midiNotesEqual';

function cloneSnapshotNotes(notes: MidiNotesSnapshot): MidiNote[] {
    return structuredClone(notes as readonly MidiNote[]).slice();
}

export function projectArpeggiateNotes(
    action: Extract<AppAction, { type: 'arpeggiate' }>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    const {
        clipId,
        addedNotes,
        clipName,
        expectedClipLocked,
        expectedNotes,
        expectedTrackFrozen,
        expectedTrackId,
        trackName,
    } = action.payload;
    if (
        addedNotes === undefined ||
        clipName === undefined ||
        expectedClipLocked === undefined ||
        expectedNotes === undefined ||
        expectedTrackFrozen === undefined ||
        expectedTrackId === undefined ||
        trackName === undefined
    ) {
        return;
    }
    const notes = notesByClipId[clipId];
    if (!notes) {
        return;
    }
    const clonedExpected = cloneSnapshotNotes(expectedNotes);
    if (!midiNotesEqual(notes, clonedExpected)) {
        return;
    }
    notesByClipId[clipId] = [...clonedExpected, ...cloneSnapshotNotes(addedNotes)];
}
