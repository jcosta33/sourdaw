import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type AddPayload = Extract<AppAction, { type: 'addCvOutput' }>['payload'];
type RemovePayload = Extract<AppAction, { type: 'removeCvOutput' }>['payload'];
type ExpectedOutput = NonNullable<RemovePayload['expectedOutput']>;

function matchesCvRedo(forward: AddPayload, inverse: RemovePayload, redo: AddPayload): boolean {
    return (
        redo.outputId === inverse.outputId &&
        redo.name === forward.name &&
        redo.channel === forward.channel &&
        redo.type === forward.type &&
        redo.expectedChannelFree === true
    );
}

function matchesCvExpectedOutput(forward: AddPayload, expectedOutput: ExpectedOutput): boolean {
    return (
        expectedOutput.name === forward.name &&
        expectedOutput.outputChannel === forward.channel &&
        expectedOutput.type === forward.type
    );
}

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
    const expectedOutput = inverseAction.payload.expectedOutput;
    if (!expectedOutput || inverseAction.payload.outputId.length === 0) {
        return false;
    }
    return (
        matchesCvRedo(action.payload, inverseAction.payload, redoAction.payload) &&
        matchesCvExpectedOutput(action.payload, expectedOutput)
    );
}
