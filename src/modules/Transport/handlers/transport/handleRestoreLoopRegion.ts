import { createHandler } from '#/utils/createHandler';

import { restoreLoopRegion } from '../../useCases/transportControls/restoreLoopRegion';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isRestoreLoopRegionPayload, isValidLoopRegion } from './isLoopRegionSessionEntry';
import { projectLoopStateThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

export const handleRestoreLoopRegion = createHandler<'restoreLoopRegion'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => {
        const { expected, replacement } = action.payload;
        if (!isValidLoopRegion(expected) || !isValidLoopRegion(replacement)) {
            return false;
        }
        const live = getTransportState();
        if (!live) {
            return false;
        }
        const projected = projectLoopStateThroughPriorBatchActions(live, context);
        return (
            projected.loopStart === expected.loopStart &&
            projected.loopEnd === expected.loopEnd &&
            projected.isLooping === expected.isLooping
        );
    },
    execute: (action) => restoreLoopRegion(action.payload),
    describe: () => ({ label: 'Restore loop region' }),
    undoable: false,
    validateSessionActionArguments: isRestoreLoopRegionPayload,
});
