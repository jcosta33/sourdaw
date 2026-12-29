import { createHandler } from '#/utils/createHandler';

import { setSectionColor } from '../../useCases/marker/sectionOperations/setSectionColor';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isSetSectionColorSessionEntry } from './markerForwardSessionEntryValidators';

export const handleSetSectionColor = createHandler<'setSectionColor'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedColor !== undefined,
    validate: (action, context) => {
        const currentColor = getPlannedMarkerState(context)?.sections.find(
            (section) => section.id === action.payload.sectionId
        )?.color;
        return action.payload.expectedColor === undefined || currentColor === action.payload.expectedColor;
    },
    execute: (action) => {
        if (action.payload.expectedColor !== undefined) {
            const live = getPlannedMarkerState()?.sections.find((section) => section.id === action.payload.sectionId);
            if (!live || live.color !== action.payload.expectedColor) {
                return { status: 'conflict' };
            }
        }
        setSectionColor(action.payload.sectionId, action.payload.color);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const prev = getPlannedMarkerState(context)?.sections.find((state) => state.id === action.payload.sectionId);
        if (!prev) {
            return { label: 'Set section color', inverseAction: null };
        }
        return {
            label: `Set section "${prev.name}" (${prev.id}) color to ${action.payload.color}`,
            inverseAction: {
                type: 'setSectionColor',
                payload: { sectionId: prev.id, color: prev.color, expectedColor: action.payload.color },
            },
            redoAction: {
                type: 'setSectionColor',
                payload: { sectionId: prev.id, color: action.payload.color, expectedColor: prev.color },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isSetSectionColorSessionEntry,
});
