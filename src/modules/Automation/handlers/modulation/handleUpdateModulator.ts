import { createHandler } from '#/utils/createHandler';
import { isRecord } from '#/utils/structuralEquality';

import { modulationStore } from '../../stores/modulationStore';
import { type ModulatorPatch, updateModulator } from '../../useCases/modulation/updateModulator';

import { isUpdateModulatorSessionEntry } from './isModulationSessionEntries';
import {
    modulatorMatchesExpectedPatch,
    patchAlreadyMatchesModulator,
    projectModulatorState,
} from './modulationConflictGuards';

export const handleUpdateModulator = createHandler<'updateModulator'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => isRecord(action.payload.expectedPatch),
    // `updateModulator` throws on an empty trackId rather than writing one; the
    // batch validator refuses before any effect instead.
    validate: (action, context) => {
        if (action.payload.patch.trackId === '') {
            return false;
        }
        if (action.payload.expectedPatch === undefined) {
            return true;
        }
        const projected = projectModulatorState(action.payload.modulatorId, context);
        return projected !== undefined && modulatorMatchesExpectedPatch(projected, action.payload.expectedPatch);
    },
    isNoop: (action) => {
        if (action.payload.patch.trackId === '') {
            return false;
        }
        const current = modulationStore.value?.modulators.find(
            (modulator) => modulator.id === action.payload.modulatorId
        );
        if (
            action.payload.expectedPatch !== undefined &&
            (!current || !modulatorMatchesExpectedPatch(current, action.payload.expectedPatch))
        ) {
            return false;
        }
        return !current || patchAlreadyMatchesModulator(current, action.payload.patch);
    },
    execute: (action) => {
        if (action.payload.patch.trackId === '') {
            return { status: 'conflict', reason: 'Modulator trackId must not be empty.' };
        }
        const current = modulationStore.value?.modulators.find(
            (modulator) => modulator.id === action.payload.modulatorId
        );
        if (
            action.payload.expectedPatch !== undefined &&
            (!current || !modulatorMatchesExpectedPatch(current, action.payload.expectedPatch))
        ) {
            return { status: 'conflict' };
        }
        if (!current) {
            return { status: 'no-write' };
        }
        updateModulator(action.payload.modulatorId, action.payload.patch);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const prev = projectModulatorState(action.payload.modulatorId, context);
        if (!prev) {
            return { label: 'Update modulator' };
        }
        // The inverse patches back only the keys the forward patch touched, so
        // it restores exactly the prior values without overwriting anything
        // else a concurrent edit may have changed.
        const inversePatch: ModulatorPatch = {};
        const appliedPatch: ModulatorPatch = {};
        if (action.payload.patch.name !== undefined) {
            inversePatch.name = prev.name;
            appliedPatch.name = action.payload.patch.name;
        }
        if (action.payload.patch.enabled !== undefined) {
            inversePatch.enabled = prev.enabled;
            appliedPatch.enabled = action.payload.patch.enabled;
        }
        if (action.payload.patch.trackId !== undefined) {
            inversePatch.trackId = prev.trackId;
            appliedPatch.trackId = action.payload.patch.trackId;
        }
        return {
            label: `Update modulator "${prev.name}" (${prev.id})`,
            inverseAction: {
                type: 'updateModulator',
                payload: { modulatorId: prev.id, patch: inversePatch, expectedPatch: appliedPatch },
            },
            redoAction: {
                type: 'updateModulator',
                payload: { modulatorId: prev.id, patch: appliedPatch, expectedPatch: inversePatch },
            },
        };
    },
    validateSessionEntry: isUpdateModulatorSessionEntry,
    undoable: true,
});
