import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

import { removeMapping, type MappingTarget } from '../../useCases/modulation/removeMapping';

import { describeMappingTarget } from './describeMappingTarget';
import { isRemoveMappingSessionEntry } from './isModulationSessionEntries';
import {
    cloneMappingSnapshot,
    cloneMappingTarget,
    mappingsMatch,
    projectModulatorState,
    sameMappingTarget,
} from './modulationConflictGuards';

function findMapping(modulatorId: string, target: MappingTarget, context?: HandlerValidationContext) {
    const modulator = projectModulatorState(modulatorId, context);
    const existingMapping = modulator?.mappings.find((mapping) => sameMappingTarget(mapping, target));
    return { modulator, existingMapping };
}

export const handleRemoveMapping = createHandler<'removeMapping'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => isRecord(action.payload.expectedMapping),
    validate: (action, context) => {
        if (action.payload.expectedMapping === undefined) {
            return true;
        }
        const { modulator, existingMapping } = findMapping(action.payload.modulatorId, action.payload.target, context);
        return (
            modulator !== undefined &&
            existingMapping !== undefined &&
            mappingsMatch(existingMapping, action.payload.expectedMapping)
        );
    },
    isNoop: (action) => {
        const { modulator, existingMapping } = findMapping(action.payload.modulatorId, action.payload.target);
        if (
            action.payload.expectedMapping !== undefined &&
            (!modulator || !existingMapping || !mappingsMatch(existingMapping, action.payload.expectedMapping))
        ) {
            return false;
        }
        return !modulator || !existingMapping;
    },
    execute: (action) => {
        const { modulator, existingMapping } = findMapping(action.payload.modulatorId, action.payload.target);
        if (
            action.payload.expectedMapping !== undefined &&
            (!modulator || !existingMapping || !mappingsMatch(existingMapping, action.payload.expectedMapping))
        ) {
            return { status: 'conflict' };
        }
        if (!modulator || !existingMapping) {
            return { status: 'no-write' };
        }
        removeMapping(action.payload.modulatorId, action.payload.target);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const { modulator, existingMapping: prev } = findMapping(
            action.payload.modulatorId,
            action.payload.target,
            context
        );
        if (!prev) {
            return { label: 'Remove modulation mapping' };
        }
        const sourceName = modulator?.name.trim() || action.payload.modulatorId;
        return {
            label: `Remove ${sourceName} mapping to ${describeMappingTarget(prev, context)}`,
            // Undo restores the exact mapping, including its tuned amount.
            inverseAction: {
                type: 'addMapping',
                payload: {
                    modulatorId: action.payload.modulatorId,
                    mapping: cloneMappingSnapshot(prev),
                    expectedAbsent: true,
                },
            },
            redoAction: {
                type: 'removeMapping',
                payload: {
                    modulatorId: action.payload.modulatorId,
                    target: cloneMappingTarget(action.payload.target),
                    expectedMapping: cloneMappingSnapshot(prev),
                },
            },
        };
    },
    validateSessionEntry: isRemoveMappingSessionEntry,
    undoable: true,
});
