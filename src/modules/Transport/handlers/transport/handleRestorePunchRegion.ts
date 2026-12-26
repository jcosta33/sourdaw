import { createHandler } from '#/utils/createHandler';

import { restorePunchRegion } from '../../useCases/transportControls/restorePunchRegion';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isRestorePunchRegionPayload, isValidPunchRegion } from './isPunchRegionSessionEntry';
import { projectPunchRegionThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

export const handleRestorePunchRegion = createHandler<'restorePunchRegion'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action, context) => {
        const { expected, replacement } = action.payload;
        if (!isValidPunchRegion(expected) || !isValidPunchRegion(replacement)) {
            return false;
        }
        const live = getTransportState();
        if (!live) {
            return false;
        }
        const projected = projectPunchRegionThroughPriorBatchActions(
            { punchInBeat: live.punchInBeat, punchOutBeat: live.punchOutBeat },
            context
        );
        const matchesReplacement =
            projected.punchInBeat === replacement.punchInBeat && projected.punchOutBeat === replacement.punchOutBeat;
        const matchesExpected =
            projected.punchInBeat === expected.punchInBeat && projected.punchOutBeat === expected.punchOutBeat;
        return matchesReplacement || matchesExpected;
    },
    execute: (action) => restorePunchRegion(action.payload),
    describe: () => ({ label: 'Restore punch region' }),
    validateSessionActionArguments: isRestorePunchRegionPayload,
    undoable: false,
});
