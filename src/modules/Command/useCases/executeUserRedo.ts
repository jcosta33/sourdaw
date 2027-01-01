import { redo, type RedoOptions } from './redo';
import { reportUndoRedoFailure } from './reportUndoRedoFailure';

export async function executeUserRedo(options?: RedoOptions): Promise<void> {
    try {
        await redo(options);
    } catch (error) {
        reportUndoRedoFailure('redo', error);
    }
}
