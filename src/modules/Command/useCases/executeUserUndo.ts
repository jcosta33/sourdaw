import { AppActionCommittedError } from '../errors/AppActionExecutionError';

import { reportUndoRedoFailure } from './reportUndoRedoFailure';
import { undo, type UndoOptions } from './undo';

function wrapUndoOptions(options?: UndoOptions): UndoOptions | undefined {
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
                throw new AppActionCommittedError('undo', error);
            }
        },
    };
}

export async function executeUserUndo(options?: UndoOptions): Promise<void> {
    try {
        await undo(wrapUndoOptions(options));
    } catch (error) {
        reportUndoRedoFailure('undo', error);
    }
}
