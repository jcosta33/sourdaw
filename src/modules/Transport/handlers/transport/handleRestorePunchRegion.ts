import { createHandler } from '#/utils/createHandler';

import { restorePunchRegion } from '../../useCases/transportControls/restorePunchRegion';

import { isRestorePunchRegionPayload } from './isPunchRegionSessionEntry';

export const handleRestorePunchRegion = createHandler<'restorePunchRegion'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    execute: (action) => restorePunchRegion(action.payload),
    describe: () => ({ label: 'Restore punch region' }),
    validateSessionActionArguments: isRestorePunchRegionPayload,
    undoable: false,
});
