import { AppActionCommittedError } from '../errors/AppActionExecutionError';

import { redo, type RedoOptions } from './redo';
import { reportUndoRedoFailure } from './reportUndoRedoFailure';

function wrapRedoOptions(options?: RedoOptions): RedoOptions | undefined {
    const onCommitted = options?.onCommitted;
    if (!onCommitted) {
        return options;
    }
    return {
        ...options,
        onCommitted: () => {
            try {
                onCommitted();
            } catch (error) {
                throw new AppActionCommittedError('redo', error);
            }
        },
    };
}

export async function executeUserRedo(options?: RedoOptions): Promise<void> {
    try {
        await redo(wrapRedoOptions(options));
    } catch (error) {
        reportUndoRedoFailure('redo', error);
    }
}
