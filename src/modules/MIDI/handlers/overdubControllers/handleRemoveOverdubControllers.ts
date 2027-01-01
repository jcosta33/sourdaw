import { createHandler } from '#/utils/createHandler';

import { isOverdubControllerIdsPayload } from '../../transformers/isOverdubControllerIdsPayload';
import { removeRecordedMidiControllers } from '../../useCases/recordedControllerTake/removeRecordedMidiControllers';

import { findLockedOrFrozenOverdubClipConflict } from './findOverdubControllerConflict';

/**
 * Inverse of `appendOverdubControllers`: take the rows the pass added out by id.
 * A row already gone, or an edit a peer made to another row, is not this
 * handler's concern, so Undo never rewrites the clip's list around them.
 */
export const handleRemoveOverdubControllers = createHandler<'removeOverdubControllers'>({
    validate: (action) => isOverdubControllerIdsPayload(action.payload),
    validateSessionActionArguments: (payload) => isOverdubControllerIdsPayload(payload),
    execute: (action) => {
        const protectionConflict = findLockedOrFrozenOverdubClipConflict(
            action.payload.clips.map((clip) => clip.clipId)
        );
        if (protectionConflict !== null) {
            return { status: 'conflict', reason: protectionConflict };
        }
        return {
            status: removeRecordedMidiControllers(action.payload.clips) ? 'written' : 'no-write',
        };
    },
    describe: () => ({ label: 'Remove overdub controllers' }),
    undoable: false,
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    canReportConflict: true,
});
