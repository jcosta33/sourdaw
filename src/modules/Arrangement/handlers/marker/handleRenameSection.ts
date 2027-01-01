import { createHandler } from '#/utils/createHandler';

import { renameSection } from '../../useCases/marker/sectionOperations/renameSection';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isRenameSectionSessionEntry } from './markerForwardSessionEntryValidators';

export const handleRenameSection = createHandler<'renameSection'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedName !== undefined,
    validate: (action, context) => {
        const currentName = getPlannedMarkerState(context)?.sections.find(
            (section) => section.id === action.payload.sectionId
        )?.name;
        return action.payload.expectedName === undefined || currentName === action.payload.expectedName;
    },
    execute: (action) => {
        if (action.payload.expectedName !== undefined) {
            const live = getPlannedMarkerState()?.sections.find((section) => section.id === action.payload.sectionId);
            if (!live || live.name !== action.payload.expectedName) {
                return { status: 'conflict' };
            }
        }
        const changed = renameSection(action.payload.sectionId, action.payload.name);
        if (!changed) {
            return { status: 'no-write' };
        }
        return undefined;
    },
    describe: (action, context) => {
        const prev = getPlannedMarkerState(context)?.sections.find((state) => state.id === action.payload.sectionId);
        if (!prev) {
            return { label: `Rename section to "${action.payload.name}"`, inverseAction: null };
        }
        return {
            label: `Rename section "${prev.name}" to "${action.payload.name}" from beat ${String(prev.startBeat)} to beat ${String(prev.endBeat)} (${prev.id})`,
            inverseAction: {
                type: 'renameSection',
                payload: { sectionId: prev.id, name: prev.name, expectedName: action.payload.name },
            },
            redoAction: {
                type: 'renameSection',
                payload: { sectionId: prev.id, name: action.payload.name, expectedName: prev.name },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isRenameSectionSessionEntry,
});
