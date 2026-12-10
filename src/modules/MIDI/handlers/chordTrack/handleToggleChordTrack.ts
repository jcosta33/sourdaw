import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { chordTrackStore } from '../../stores/chordTrackStore';
import { projectChordTrackThroughActions } from '../../useCases/chordTrack/projectChordTrackState';
import { toggleChordTrack } from '../../useCases/chordTrack/toggleChordTrack';

import {
    describeChordTrackMutation,
    isChordTrackSessionEntry,
    findChordTrackRefusal,
} from './handleRestoreChordTrackState';

type ToggleAction = { payload?: { enabled?: boolean } };

/**
 * A saved toggle that states no wanted value flips the track the batch's earlier actions leave. Pinning the
 * result into the action gives execution, the recorded entry and the saved session one explicit shape.
 */
function pinWantedState(action: ToggleAction, context?: HandlerValidationContext): boolean {
    const wanted = action.payload?.enabled;
    if (wanted !== undefined) {
        return wanted;
    }
    const live = chordTrackStore.value;
    const before =
        live && context ? projectChordTrackThroughActions(live, context.actions.slice(0, context.actionIndex)) : live;
    const pinned = !(before?.enabled ?? false);
    action.payload = { ...action.payload, enabled: pinned };
    return pinned;
}

export const handleToggleChordTrack = createHandler<'toggleChordTrack'>({
    execute: (action) => {
        toggleChordTrack(pinWantedState(action));
    },
    describe: (action, context) => {
        const label = pinWantedState(action, context) ? 'Enable chord track' : 'Disable chord track';
        return describeChordTrackMutation(action, label, context);
    },
    validate: (action, context) => findChordTrackRefusal(action, context) === null,
    validationRefusalReason: findChordTrackRefusal,
    isNoop: (action) => {
        const state = chordTrackStore.value;
        if (!state) {
            return true;
        }
        const wanted = action.payload?.enabled;
        return wanted !== undefined && wanted === state.enabled;
    },
    validateSessionEntry: isChordTrackSessionEntry,
    undoable: true,
});
