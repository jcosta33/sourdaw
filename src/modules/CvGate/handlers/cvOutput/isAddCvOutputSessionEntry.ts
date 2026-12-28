import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

/**
 * A persisted add is replayable only when its undo removes the exact written output under the
 * snapshot the write recorded, and its redo re-adds that same output id on the forward's
 * name, channel and type with the free-channel guard. Before a write lands, `inverse` holds
 * `outputId: ''` without `expectedOutput`; those entries never reach undo history and are refused.
 */
export function isAddCvOutputSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (
        action.type !== 'addCvOutput' ||
        inverseAction?.type !== 'removeCvOutput' ||
        redoAction?.type !== 'addCvOutput'
    ) {
        return false;
    }
    const forward = action.payload;
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    const expectedOutput = inverse.expectedOutput;
    if (!expectedOutput || inverse.outputId.length === 0) {
        return false;
    }
    return (
        redo.outputId === inverse.outputId &&
        redo.name === forward.name &&
        redo.channel === forward.channel &&
        redo.type === forward.type &&
        redo.expectedChannelFree === true &&
        expectedOutput.name === forward.name &&
        expectedOutput.outputChannel === forward.channel &&
        expectedOutput.type === forward.type
    );
}
