import { createHandler } from '#/utils/createHandler';

import { restoreTimeSignatureChanges } from '../../useCases/timeSignatureChanges/restoreTimeSignatureChanges';

import { isRestoreTimeSignatureChangesPayload } from './isTimeSignatureChangeSessionEntry';

/**
 * Guarded inverse and redo of `addTimeSignatureChange` and `removeTimeSignatureChange`. It writes the
 * replacement list only while the live list is exactly the expected one and reports a conflict
 * otherwise, so an atomic batch may compensate with it and a replay may reapply it after divergence.
 * Only the undo engine dispatches it, so it is not itself undoable.
 */
export const handleRestoreTimeSignatureChanges = createHandler<'restoreTimeSignatureChanges'>({
    canReapplyAfterDivergence: () => true,
    canReportConflict: true,
    validate: () => true,
    validateSessionActionArguments: isRestoreTimeSignatureChangesPayload,
    execute: (action) => ({
        status: restoreTimeSignatureChanges(action.payload.expected, action.payload.replacement),
    }),
    describe: () => ({ label: 'Restore time signature changes', inverseAction: null }),
    undoable: false,
});
