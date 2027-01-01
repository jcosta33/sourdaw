import { reportUndoRedoFailure } from './reportUndoRedoFailure';
import { undo, type UndoOptions } from './undo';

export async function executeUserUndo(options?: UndoOptions): Promise<void> {
    try {
        await undo(options);
    } catch (error) {
        reportUndoRedoFailure('undo', error);
    }
}
