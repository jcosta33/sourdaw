import { createHandler } from '#/utils/createHandler';

import { resolveNextLoopRegion } from '../../useCases/transportControls/resolveNextLoopRegion';
import { toggleLoop } from '../../useCases/transportControls/toggleLoop';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isToggleLoopSessionEntry } from './isLoopRegionSessionEntry';
import { readPlannedTimeSignatureChanges } from './plannedTimeSignatureChanges';
import { projectLoopStateThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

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

export const handleToggleLoop = createHandler<'toggleLoop'>({
    execute: () => ({ status: toggleLoop() ? 'written' : 'no-write' }),
    describe: (_action, context) => {
        const live = getTransportState();
        if (!live) {
            return { label: 'Toggle loop', inverseAction: null };
        }
        const beforeState = projectLoopStateThroughPriorBatchActions(live, context);
        const after = resolveNextLoopRegion(beforeState, readPlannedTimeSignatureChanges(context));
        if (!after) {
            return { label: 'Toggle loop', inverseAction: null };
        }

        const before = {
            loopStart: beforeState.loopStart,
            loopEnd: beforeState.loopEnd,
            isLooping: beforeState.isLooping,
        };
        return {
            label: 'Toggle loop',
            inverseAction: restoreLoopRegionAction(after, before),
            redoAction: restoreLoopRegionAction(before, after),
        };
    },
    undoable: true,
    validateSessionEntry: isToggleLoopSessionEntry,
});
