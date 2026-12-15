import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { valuesEqual } from '#/utils/structuralEquality';

import { UNFROZEN_SNAPSHOT } from '../../useCases/freezeBounce/freezeStateSnapshot';

/**
 * A saved unfreeze is replayable only when its undo puts back the freeze state the action found, from
 * the unfrozen state it left, and its redo is that restore reversed, all on the one track. A restore
 * naming another track or other states is no inverse of this action, so a replay would write a take
 * the action never removed.
 */
export function isUnfreezeTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'unfreezeTrack') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'restoreFreezeState' || redoAction?.type !== 'restoreFreezeState') {
        return false;
    }
    const { trackId } = action.payload;
    return (
        inverseAction.payload.trackId === trackId &&
        redoAction.payload.trackId === trackId &&
        valuesEqual(inverseAction.payload.expected, UNFROZEN_SNAPSHOT) &&
        valuesEqual(redoAction.payload.replacement, UNFROZEN_SNAPSHOT) &&
        valuesEqual(redoAction.payload.expected, inverseAction.payload.replacement)
    );
}
