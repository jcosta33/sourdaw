import { createHandler } from '#/utils/createHandler';
import { isRecord } from '#/utils/structuralEquality';

import { modulationStore } from '../../stores/modulationStore';
import { removeModulator } from '../../useCases/modulation/removeModulator';

import { isRemoveModulatorSessionEntry } from './isModulationSessionEntries';
import {
    cloneModulatorData,
    cloneModulatorSnapshot,
    modulatorsMatch,
    projectModulatorState,
} from './modulationConflictGuards';

export const handleRemoveModulator = createHandler<'removeModulator'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => isRecord(action.payload.expectedModulator),
    validate: (action, context) => {
        if (action.payload.expectedModulator === undefined) {
            return true;
        }
        const projected = projectModulatorState(action.payload.modulatorId, context);
        return projected !== undefined && modulatorsMatch(projected, action.payload.expectedModulator);
    },
    isNoop: (action) => {
        const modulator = modulationStore.value?.modulators.find(
            (candidate) => candidate.id === action.payload.modulatorId
        );
        if (
            action.payload.expectedModulator !== undefined &&
            (!modulator || !modulatorsMatch(modulator, action.payload.expectedModulator))
        ) {
            return false;
        }
        return !modulator;
    },
    execute: (action) => {
        const modulator = modulationStore.value?.modulators.find(
            (candidate) => candidate.id === action.payload.modulatorId
        );
        if (
            action.payload.expectedModulator !== undefined &&
            (!modulator || !modulatorsMatch(modulator, action.payload.expectedModulator))
        ) {
            return { status: 'conflict' };
        }
        if (!modulator) {
            return { status: 'no-write' };
        }
        removeModulator(action.payload.modulatorId);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const prev = projectModulatorState(action.payload.modulatorId, context);
        if (!prev) {
            return { label: 'Remove modulator' };
        }
        return {
            label: `Remove ${prev.kind} modulator "${prev.name}" (${prev.id})`,
            // Undo restores the exact modulator — same id, name, track scope,
            // kind config, mappings, and enabled flag.
            inverseAction: {
                type: 'addModulator',
                payload: {
                    modulator: cloneModulatorData(prev),
                    modulatorId: prev.id,
                },
            },
            redoAction: {
                type: 'removeModulator',
                payload: {
                    modulatorId: prev.id,
                    expectedModulator: cloneModulatorSnapshot(prev.id, prev),
                },
            },
        };
    },
    validateSessionEntry: isRemoveModulatorSessionEntry,
    undoable: true,
});
