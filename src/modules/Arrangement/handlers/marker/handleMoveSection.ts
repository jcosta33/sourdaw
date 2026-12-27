import { createHandler } from '#/utils/createHandler';

import { clampSectionStartBeat } from '../../models/MarkerSectionBeats';
import { moveSection } from '../../useCases/marker/sectionOperations/moveSection';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isMoveSectionSessionEntry } from './isMarkerSectionSessionEntry';

export const handleMoveSection = createHandler<'moveSection'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedStartBeat !== undefined,
    validate: (action, context) =>
        action.payload.expectedStartBeat === undefined ||
        getPlannedMarkerState(context)?.sections.find((section) => section.id === action.payload.sectionId)
            ?.startBeat === action.payload.expectedStartBeat,
    execute: (action) => {
        if (action.payload.expectedStartBeat !== undefined) {
            const live = getPlannedMarkerState()?.sections.find((section) => section.id === action.payload.sectionId);
            if (!live || live.startBeat !== action.payload.expectedStartBeat) {
                return { status: 'conflict' };
            }
        }
        moveSection(action.payload.sectionId, action.payload.startBeat);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const prev = getPlannedMarkerState(context)?.sections.find((state) => state.id === action.payload.sectionId);
        if (!prev) {
            return { label: 'Move section', inverseAction: null };
        }
        const writtenStartBeat = clampSectionStartBeat(action.payload.startBeat);
        const restoredStartBeat = clampSectionStartBeat(prev.startBeat);
        return {
            // `moveSection` keeps the duration and only guards `startBeat`, so a
            // collaborator's length change is preserved on move undo.
            label: `Move section "${prev.name}" (${prev.id}) from beat ${String(prev.startBeat)} to beat ${String(action.payload.startBeat)}`,
            inverseAction: {
                type: 'moveSection',
                payload: { sectionId: prev.id, startBeat: restoredStartBeat, expectedStartBeat: writtenStartBeat },
            },
            redoAction: {
                type: 'moveSection',
                payload: { sectionId: prev.id, startBeat: writtenStartBeat, expectedStartBeat: restoredStartBeat },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isMoveSectionSessionEntry,
});
