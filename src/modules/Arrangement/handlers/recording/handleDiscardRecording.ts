import { createHandler } from '#/utils/createHandler';

import { captureRetiredTakeLanes } from '../../useCases/comping/captureRetiredTakeLanes';
import { discardRecording } from '../../useCases/recording/discardRecording';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { recordingDiscardOwnerMatches } from './recordingReplayOwnership';

/**
 * Inverse of `commitRecording`: retire the recorded clip and the takes that name
 * it through the ordinary clip-removal use case, so a lane this recording opened
 * whole is retired with its last take while a lane that predates the recording
 * keeps every take that does not name the clip. `discardRecording` is the same
 * retirement a failed commit runs, so the two can never disagree.
 */
export const handleDiscardRecording = createHandler<'discardRecording'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        typeof action.payload.clipId === 'string' && action.payload.clipId.length > 0,
    validate: recordingDiscardOwnerMatches,
    execute: (action, context) => {
        if (!recordingDiscardOwnerMatches(action, context)) {
            return { status: 'conflict' };
        }
        // The paired redo reads this capture. Refresh it from the live lane
        // before the removal so a take or comp edit that landed after the
        // commit is restored too; an inverse without it (a legacy entry) is
        // upgraded here so its paired redo can read the fresh capture.
        const captured = structuredClone([...captureRetiredTakeLanes([action.payload.clipId])]);
        if (action.payload.retiredTakeLanes) {
            action.payload.retiredTakeLanes.splice(0, action.payload.retiredTakeLanes.length, ...captured);
        } else {
            action.payload.retiredTakeLanes = captured;
        }
        return toHandlerExecutionResult(discardRecording(action.payload.clipId));
    },
    describe: () => ({ label: 'Discard recording' }),
    undoable: false,
});
