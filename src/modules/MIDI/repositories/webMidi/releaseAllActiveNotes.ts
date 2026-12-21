import { pendingYeastRelease } from './pendingYeastRelease';
import { releaseActiveNoteVoice, type ActiveNoteReleaseInput } from './releaseActiveNoteVoice';
import { activeNotes, channelToNote } from './state';

type ReleaseAllActiveNotesInput = ActiveNoteReleaseInput;

/**
 * Release every note the live Web MIDI map is still holding, then empty the map
 * (audit MD-6).
 *
 * This is the one place live-note release is written. The reset, teardown and
 * user-panic paths all call it rather than each keeping its own list of which
 * device kinds to release — two of those lists had already drifted, releasing
 * Toaster pads and raw oscillators but silently leaking every Fermenter, Grand
 * Boule and Levain voice, which then had no owner at all because the map was
 * cleared underneath them. A native-carried voice gets the same treatment: the
 * body sounding it lives outside this process, and clearing the map with no
 * release leaves it stuck on with no gesture left to stop it.
 */
export function releaseAllActiveNotes(input: ReleaseAllActiveNotesInput): void {
    pendingYeastRelease.releaseAllPending();
    for (const noteData of activeNotes.values()) {
        releaseActiveNoteVoice(noteData, input);
    }
    activeNotes.clear();
    channelToNote.clear();
}
