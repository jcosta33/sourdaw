import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { cvGateStore, VOLTAGE_RANGES, type CvOutputChannel } from '../../stores/cvGate';
import { addCvOutput } from '../../useCases/cvOutputOperations/addCvOutput';

import { isAddCvOutputSessionEntry } from './isAddCvOutputSessionEntry';

type AddCvOutputAction = Extract<AppAction, { type: 'addCvOutput' }>;
type RemoveCvOutputAction = Extract<AppAction, { type: 'removeCvOutput' }>;

/**
 * #4615 — `executeAppAction` calls `describe()` BEFORE `execute()` to capture
 * the undo entry, and `addCvOutput` is not a stochastic operation, so both calls
 * receive the same action object. The inverse and redo payloads are minted up
 * front in a per-action WeakMap and filled in place by the write — so Undo
 * checks the exact output fields and Redo reuses the exact output id.
 */
type AddCvOutputUndoState = {
    inverse: RemoveCvOutputAction['payload'];
    redo: AddCvOutputAction['payload'];
};

const addCvOutputUndoStates = new WeakMap<AddCvOutputAction, AddCvOutputUndoState>();

function ensureAddCvOutputUndoState(action: AddCvOutputAction): AddCvOutputUndoState {
    const existing = addCvOutputUndoStates.get(action);
    if (existing) {
        return existing;
    }
    const redo: AddCvOutputAction['payload'] = {
        name: action.payload.name,
        channel: action.payload.channel,
        type: action.payload.type,
        expectedChannelFree: true,
    };
    if (action.payload.outputId !== undefined) {
        redo.outputId = action.payload.outputId;
    }
    const state: AddCvOutputUndoState = {
        inverse: { outputId: '' },
        redo,
    };
    addCvOutputUndoStates.set(action, state);
    return state;
}

function invokeAddCvOutput(action: AddCvOutputAction): void {
    const { name, channel, type, outputId } = action.payload;
    if (outputId !== undefined) {
        addCvOutput(name, channel, type as CvOutputChannel['type'], outputId);
        return;
    }
    addCvOutput(name, channel, type as CvOutputChannel['type']);
}

function findAddedOutput(action: AddCvOutputAction): CvOutputChannel | undefined {
    const outputs = cvGateStore.value?.outputs ?? [];
    const { outputId, channel } = action.payload;
    if (outputId !== undefined) {
        return outputs.find((output) => output.id === outputId);
    }
    return outputs.find((output) => output.outputChannel === channel);
}

function recordAddedOutputUndoState(action: AddCvOutputAction, addedOutput: CvOutputChannel): void {
    const undoState = ensureAddCvOutputUndoState(action);
    undoState.inverse.outputId = addedOutput.id;
    undoState.inverse.expectedOutput = {
        name: addedOutput.name,
        outputChannel: addedOutput.outputChannel,
        type: addedOutput.type,
        minVoltage: addedOutput.minVoltage,
        maxVoltage: addedOutput.maxVoltage,
        value: addedOutput.value,
        active: addedOutput.active,
    };
    undoState.redo.outputId = addedOutput.id;
}

export const handleAddCvOutput = createHandler<'addCvOutput'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedChannelFree === true &&
        Number.isFinite(action.payload.channel) &&
        Object.hasOwn(VOLTAGE_RANGES, action.payload.type) &&
        (action.payload.outputId === undefined || action.payload.outputId.length > 0),
    execute: (action) => {
        const storeState = cvGateStore.value;
        const existingOutputs = storeState?.outputs ?? [];
        // Captured before the write: an output already occupying this channel or id is
        // what makes the use case refuse the add, so without this guard the post-write
        // lookup would mistake that unrelated output for the new one.
        const preWriteChannelOccupied = existingOutputs.some(
            (output) => output.outputChannel === action.payload.channel
        );
        const preWriteIdOccupied =
            action.payload.outputId !== undefined &&
            existingOutputs.some((output) => output.id === action.payload.outputId);
        const occupied = preWriteChannelOccupied || preWriteIdOccupied;
        if (action.payload.expectedChannelFree === true && (!storeState || occupied)) {
            return { status: 'conflict' };
        }
        invokeAddCvOutput(action);
        const addedOutput = findAddedOutput(action);
        if (occupied || !addedOutput) {
            return { status: 'no-write' };
        }
        recordAddedOutputUndoState(action, addedOutput);
        return { status: 'written' };
    },
    describe: (action) => {
        const state = ensureAddCvOutputUndoState(action);
        return {
            label: 'Add CV/Gate Output',
            inverseAction: { type: 'removeCvOutput', payload: state.inverse },
            redoAction: { type: 'addCvOutput', payload: state.redo },
        };
    },
    validateSessionEntry: isAddCvOutputSessionEntry,
    undoable: true,
});
