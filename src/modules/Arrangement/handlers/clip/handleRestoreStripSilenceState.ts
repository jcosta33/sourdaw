import { createHandler } from '#/utils/createHandler';

import { restoreStripSilenceState } from '../../useCases/restoreStripSilenceState';
import { stripSilenceStateRestorable } from '../../useCases/stripSilenceStateRestorable';

import { isClipReplacementRestorePayload } from './validateClipReplacementSessionEntries';

export const handleRestoreStripSilenceState = createHandler<'restoreStripSilenceState'>({
    canReportConflict: true,
    canReapplyAfterDivergence: () => true,
    validate: (action) => stripSilenceStateRestorable(action.payload),
    validateSessionActionArguments: isClipReplacementRestorePayload,
    execute: (action) => {
        return restoreStripSilenceState(action.payload) ? { status: 'written' } : { status: 'conflict' };
    },
    describe: () => ({ label: 'Restore strip silence state', inverseAction: null }),
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: false,
});
