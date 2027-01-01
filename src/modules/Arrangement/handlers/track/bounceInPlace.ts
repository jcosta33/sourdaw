import { createHandler } from '#/utils/createHandler';
import { type HandlerCommitValidation } from '#/utils/handlerContract';

import { bounceInPlace } from '../../useCases/freezeBounce/bounceInPlace';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

export const handleBounceInPlace = createHandler<'bounceInPlace'>({
    execute: async (action, context) => {
        let fileUndoEntry: (() => void) | undefined;
        let commitValidation: HandlerCommitValidation | undefined;
        const options: Parameters<typeof bounceInPlace>[1] = {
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
        const didWrite = await bounceInPlace(action.payload.trackId, options);
        if (!didWrite || !fileUndoEntry) {
            // No bounce happened, or the caller owns the undo unit — nothing to pair.
            return toHandlerExecutionResult(didWrite);
        }
        const file = fileUndoEntry;
        // The callback entry is the only undo mechanism for this command
        // (`undoable: false` keeps `executeAppAction` out of history), and the
        // write it covers merely pends in the dispatching transaction while
        // `execute` runs. Filing from the deferred hooks keeps the pair
        // together in every outcome: a commit-time abort rolls the write back
        // and the hooks never run, so no phantom entry survives; an ambiguous
        // commit left the write durable, so its entry is filed there too.
        return {
            status: 'written',
            commitValidation,
            afterCommit: file,
            afterAmbiguousCommit: file,
        };
    },
    describe: () => ({ label: 'Bounce in place' }),
    previewExecution: 'unsupported-external',
    requiresAbortCompensation: false,
    historyNavigationWait: 'none',
    undoable: false,
});
