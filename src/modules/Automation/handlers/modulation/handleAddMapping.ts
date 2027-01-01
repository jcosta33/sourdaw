import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { addMapping } from '../../useCases/modulation/addMapping';
import { type MappingTarget } from '../../useCases/modulation/removeMapping';

import { describeMappingTarget } from './describeMappingTarget';
import { isAddMappingSessionEntry } from './isModulationSessionEntries';
import { cloneMappingSnapshot, projectModulatorState, sameMappingTarget } from './modulationConflictGuards';

function getMappingTarget(modulatorId: string, target: MappingTarget, context?: HandlerValidationContext) {
    const modulator = projectModulatorState(modulatorId, context);
    const existingMapping = modulator?.mappings.find((mapping) => sameMappingTarget(mapping, target));
    return { modulator, existingMapping, isNoop: !modulator || existingMapping !== undefined };
}

export const handleAddMapping = createHandler<'addMapping'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedAbsent === true,
    validate: (action, context) => {
        if (action.payload.expectedAbsent !== true) {
            return true;
        }
        const { modulator, existingMapping } = getMappingTarget(
            action.payload.modulatorId,
            action.payload.mapping,
            context
        );
        return modulator !== undefined && existingMapping === undefined;
    },
    isNoop: ({ payload }) => {
        const { modulator, existingMapping, isNoop } = getMappingTarget(payload.modulatorId, payload.mapping);
        if (payload.expectedAbsent === true && (!modulator || existingMapping !== undefined)) {
            return false;
        }
        return isNoop;
    },
    execute: (action) => {
        const { modulator, existingMapping } = getMappingTarget(action.payload.modulatorId, action.payload.mapping);
        if (action.payload.expectedAbsent === true && (!modulator || existingMapping !== undefined)) {
            return { status: 'conflict' };
        }
        if (!modulator || existingMapping !== undefined) {
            return { status: 'no-write' };
        }
        addMapping(action.payload.modulatorId, action.payload.mapping);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const { modulator, isNoop } = getMappingTarget(action.payload.modulatorId, action.payload.mapping, context);
        const sourceName = modulator ? modulator.name.trim() || modulator.id : '';
        const label = modulator
            ? `Map ${sourceName} to ${describeMappingTarget(action.payload.mapping, context)}`
            : 'Add modulation mapping';
        if (isNoop) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: {
                type: 'removeMapping',
                payload: {
                    modulatorId: action.payload.modulatorId,
                    target: {
                        targetTrackId: action.payload.mapping.targetTrackId,
                        targetDeviceId: action.payload.mapping.targetDeviceId,
                        targetParamId: action.payload.mapping.targetParamId,
                    },
                    expectedMapping: cloneMappingSnapshot(action.payload.mapping),
                },
            },
            redoAction: {
                type: 'addMapping',
                payload: {
                    modulatorId: action.payload.modulatorId,
                    mapping: cloneMappingSnapshot(action.payload.mapping),
                    expectedAbsent: true,
                },
            },
        };
    },
    validateSessionEntry: isAddMappingSessionEntry,
    undoable: true,
});
