import { createHandler } from '#/utils/createHandler';
import { type HandlerCommitValidation } from '#/utils/handlerContract';

import { bounceToNewTrack } from '../../useCases/freezeBounce/bounceToNewTrack';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

export const handleBounceToNewTrack = createHandler<'bounceToNewTrack'>({
    execute: async (action, context) => {
        let fileUndoEntry: (() => void) | undefined;
        let commitValidation: HandlerCommitValidation | undefined;
        const options: Parameters<typeof bounceToNewTrack>[1] = {
            signal: context?.signal,
            deferUndoEntry: (file) => {
                fileUndoEntry = file;
            },
            onCommitValidation: (validation) => {
                commitValidation = validation;
            },
        };
        if (context !== undefined && (context.actionIndex > 0 || context.actions.length > 1)) {
            options.withinOpenTransaction = true;
        }
        const didWrite = await bounceToNewTrack(action.payload.trackId, options);
        if (!didWrite || !fileUndoEntry) {
            return toHandlerExecutionResult(didWrite);
        }
        const file = fileUndoEntry;
        // Same pairing contract as `handleBounceInPlace`: the callback entry
        // files only once the dispatching transaction made the write durable,
        // so an aborted bounce leaves history clean instead of a step whose
        // redo resurrects the new track outside any transaction.
        return {
            status: 'written',
            commitValidation,
            afterCommit: file,
            afterAmbiguousCommit: file,
        };
    },
    describe: () => ({ label: 'Bounce to new track' }),
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    historyNavigationWait: 'none',
    undoable: false,
});
