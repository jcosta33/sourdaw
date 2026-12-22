import { createHandler } from '#/utils/createHandler';

import { computeResizedSectionSpan } from '../../models/MarkerSectionBeats';
import { resizeSection } from '../../useCases/marker/sectionOperations/resizeSection';

import { getPlannedMarkerState } from './getPlannedMarkerState';

export const handleResizeSection = createHandler<'resizeSection'>({
    validate: (action, context) =>
        getPlannedMarkerState(context)?.sections.some((section) => section.id === action.payload.sectionId) ?? false,
    execute: (action) => {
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
        const written = computeResizedSectionSpan(action.payload.startBeat, action.payload.endBeat);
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
});
