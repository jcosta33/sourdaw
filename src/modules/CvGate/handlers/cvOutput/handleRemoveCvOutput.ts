import { createHandler } from '#/utils/createHandler';

import { cvGateStore, type CvOutputChannel } from '../../stores/cvGate';
import { removeCvOutput } from '../../useCases/cvOutputOperations/removeCvOutput';

type ExpectedCvOutput = {
    name: string;
    outputChannel: number;
    type: string;
    minVoltage: number;
    maxVoltage: number;
    value: number;
    active: boolean;
};

function matchesExpectedOutput(existing: CvOutputChannel, expected: ExpectedCvOutput): boolean {
    return (
        Object.is(existing.name, expected.name) &&
        Object.is(existing.outputChannel, expected.outputChannel) &&
        Object.is(existing.type, expected.type) &&
        Object.is(existing.minVoltage, expected.minVoltage) &&
        Object.is(existing.maxVoltage, expected.maxVoltage) &&
        Object.is(existing.value, expected.value) &&
        Object.is(existing.active, expected.active)
    );
}

// Undo-machinery inverse of `addCvOutput` (#4615) — no UI dispatcher dispatches
// it fresh, so like the dedicated discard handlers it is not itself undoable.
export const handleRemoveCvOutput = createHandler<'removeCvOutput'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedOutput !== undefined,
    execute: (action) => {
        const state = cvGateStore.value;
        if (!state) {
            return { status: 'conflict' };
        }
        const existing = state.outputs.find((output) => output.id === action.payload.outputId);
        if (!existing) {
            return { status: 'conflict' };
        }
        if (
            action.payload.expectedOutput !== undefined &&
            !matchesExpectedOutput(existing, action.payload.expectedOutput)
        ) {
            return { status: 'conflict' };
        }
        removeCvOutput(action.payload.outputId);
        return { status: 'written' };
    },
    describe: () => ({ label: 'Remove CV/Gate Output' }),
    undoable: false,
});
