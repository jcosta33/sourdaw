import { releaseActiveNoteVoice, type ActiveNoteReleaseInput } from './releaseActiveNoteVoice';
import { activeNotes } from './state';

/**
 * Release the sounding voices of notes originating on one source track, while
 * keeping their held entries for recording and the key-up that follows. Used
 * when a routed source is muted, disabled or rerouted: its own strip no longer
 * silences the destination instrument its notes reached.
 */
export function releaseActiveNotesForSourceTrack(sourceTrackId: string, input: ActiveNoteReleaseInput): void {
    for (const noteData of activeNotes.values()) {
        if (noteData.trackId === sourceTrackId) {
            releaseActiveNoteVoice(noteData, input, 'source-voice');
        }
    }
}
