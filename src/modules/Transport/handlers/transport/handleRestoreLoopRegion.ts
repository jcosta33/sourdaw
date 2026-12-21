import { createHandler } from '#/utils/createHandler';

import { restoreLoopRegion } from '../../useCases/transportControls/restoreLoopRegion';

import { isRestoreLoopRegionPayload } from './isLoopRegionSessionEntry';

export const handleRestoreLoopRegion = createHandler<'restoreLoopRegion'>({
    execute: (action) => restoreLoopRegion(action.payload),
    describe: () => ({ label: 'Restore loop region' }),
    canReportConflict: true,
    undoable: false,
    validateSessionActionArguments: isRestoreLoopRegionPayload,
});
