import { createHandler } from '#/utils/createHandler';

import { computeResizedSectionSpan } from '../../models/MarkerSectionBeats';
import { resizeSection } from '../../useCases/marker/sectionOperations/resizeSection';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isResizeSectionSessionEntry } from './isMarkerSectionSessionEntry';

export const handleResizeSection = createHandler<'resizeSection'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedStartBeat !== undefined && action.payload.expectedEndBeat !== undefined,
    validate: (action, context) => {
        const live = getPlannedMarkerState(context)?.sections.find(
            (section) => section.id === action.payload.sectionId
        );
        if (!live) {
            return false;
        }
        if (action.payload.expectedStartBeat !== undefined && live.startBeat !== action.payload.expectedStartBeat) {
            return false;
        }
        if (action.payload.expectedEndBeat !== undefined && live.endBeat !== action.payload.expectedEndBeat) {
            return false;
        }
        return true;
    },
    execute: (action) => {
        if (action.payload.expectedStartBeat !== undefined || action.payload.expectedEndBeat !== undefined) {
            const live = getPlannedMarkerState()?.sections.find((section) => section.id === action.payload.sectionId);
            if (!live) {
                return { status: 'conflict' };
            }
            if (action.payload.expectedStartBeat !== undefined && live.startBeat !== action.payload.expectedStartBeat) {
                return { status: 'conflict' };
            }
            if (action.payload.expectedEndBeat !== undefined && live.endBeat !== action.payload.expectedEndBeat) {
                return { status: 'conflict' };
            }
        }
        resizeSection(action.payload.sectionId, action.payload.startBeat, action.payload.endBeat);
        return undefined;
    },
    describe: (action, context) => {
        const sections = getPlannedMarkerState(context)?.sections ?? [];
        const index = sections.findIndex((state) => state.id === action.payload.sectionId);
        const prev = sections[index];
        if (!prev) {
            return { label: 'Resize section', inverseAction: null };
        }
        const written = computeResizedSectionSpan(
            action.payload.startBeat,
            action.payload.endBeat,
            prev.endBeat - prev.startBeat
        );
        return {
            label: `Resize section "${prev.name}" (${prev.id}) from beats ${String(prev.startBeat)}–${String(prev.endBeat)} to beats ${String(action.payload.startBeat)}–${String(action.payload.endBeat)}`,
            inverseAction: {
                type: 'restoreSectionBeats',
                payload: {
                    sections: [
                        {
                            sectionId: prev.id,
                            startBeat: prev.startBeat,
                            endBeat: prev.endBeat,
                            index,
                            expectedStartBeat: written.startBeat,
                            expectedEndBeat: written.endBeat,
                        },
                    ],
                },
            },
            redoAction: {
                type: 'restoreSectionBeats',
                payload: {
                    sections: [
                        {
                            sectionId: prev.id,
                            startBeat: written.startBeat,
                            endBeat: written.endBeat,
                            index,
                            expectedStartBeat: prev.startBeat,
                            expectedEndBeat: prev.endBeat,
                        },
                    ],
                },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isResizeSectionSessionEntry,
});
