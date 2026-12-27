import { createHandler } from '#/utils/createHandler';

import { setLoopRegion } from '../../useCases/transportControls/setLoopRegion';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isSetLoopRegionSessionEntry, normalizeLoopRegionBounds } from './isLoopRegionSessionEntry';

function restoreLoopRegionAction(
    expected: { loopStart: number; loopEnd: number; isLooping: boolean },
    replacement: {
        loopStart: number;
        loopEnd: number;
        isLooping: boolean;
    }
) {
    return { type: 'restoreLoopRegion' as const, payload: { expected, replacement } };
}

export const handleSetLoopRegion = createHandler<'setLoopRegion'>({
    execute: (action) => ({
        status: setLoopRegion(action.payload.startBeat, action.payload.endBeat, false) ? 'written' : 'no-write',
    }),
    isNoop: (action) => {
        const state = getTransportState();
        const { loopStart, loopEnd } = normalizeLoopRegionBounds(action.payload.startBeat, action.payload.endBeat);
        return state?.loopStart === loopStart && state.loopEnd === loopEnd && (!state.isLooping || loopEnd > loopStart);
    },
    describe: (action) => {
        const previous = getTransportState();
        const { loopStart, loopEnd } = normalizeLoopRegionBounds(action.payload.startBeat, action.payload.endBeat);
        const label = `Set loop region from beat ${loopStart} to ${loopEnd}`;

        if (!previous) {
            return { label, inverseAction: null, redoAction: action };
        }

        const before = {
            loopStart: previous.loopStart,
            loopEnd: previous.loopEnd,
            isLooping: previous.isLooping,
        };
        const after = { loopStart, loopEnd, isLooping: previous.isLooping && loopEnd > loopStart };

        return {
            label,
            inverseAction: restoreLoopRegionAction(after, before),
            redoAction: restoreLoopRegionAction(before, after),
        };
    },
    undoable: true,
    validateSessionEntry: isSetLoopRegionSessionEntry,
});
