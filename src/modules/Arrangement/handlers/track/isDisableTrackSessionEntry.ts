import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { findDisableTrackRefusal } from './disableTrackRefusal';
import { readPlannedDisplayTrack } from './readPlannedDisplayTrack';

/**
 * A saved disable or enable is replayable only when its undo restores what the action found, from
 * the state the action left, and its redo is that restore reversed, all on the one track. A restore
 * naming another track or other states is no inverse of this action, so a replay would write state
 * the action never produced.
 */
export function isDisableTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'disableTrack') {
        return false;
    }
    const { trackId, disabled } = action.payload;
    const track = readPlannedDisplayTrack(trackId);
    // A missing track can produce a no-inverse description outside a batch. When it exists, the saved
    // forward must satisfy the same refusal law as a live dispatch.
    if (track !== null && findDisableTrackRefusal(action, track) !== null) {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'restoreTrackDisabled' || redoAction?.type !== 'restoreTrackDisabled') {
        return false;
    }
    return (
        inverseAction.payload.trackId === trackId &&
        redoAction.payload.trackId === trackId &&
        inverseAction.payload.expected === disabled &&
        redoAction.payload.replacement === disabled &&
        redoAction.payload.expected === inverseAction.payload.replacement
    );
}
