import { createHandler } from '#/utils/createHandler';

import { computeReorderedSectionPair } from '../../models/MarkerSectionBeats';
import { reorderSection } from '../../useCases/marker/sectionOperations/reorderSection';

import { getPlannedMarkerState } from './getPlannedMarkerState';

export const handleReorderSection = createHandler<'reorderSection'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedNeighborId !== undefined,
    validate: (action, context) => {
        const sections = getPlannedMarkerState(context)?.sections ?? [];
        const index = sections.findIndex((section) => section.id === action.payload.sectionId);
        const targetIndex = action.payload.direction === 'left' ? index - 1 : index + 1;
        if (index < 0 || targetIndex < 0 || targetIndex >= sections.length) {
            return false;
        }
        if (action.payload.expectedNeighborId !== undefined) {
            return sections[targetIndex]?.id === action.payload.expectedNeighborId;
        }
        return true;
    },
    execute: (action) => {
        if (action.payload.expectedNeighborId !== undefined) {
            const sections = getPlannedMarkerState()?.sections ?? [];
            const index = sections.findIndex((section) => section.id === action.payload.sectionId);
            const targetIndex = action.payload.direction === 'left' ? index - 1 : index + 1;
            const current = index >= 0 ? sections[index] : undefined;
            const neighbor = targetIndex >= 0 && targetIndex < sections.length ? sections[targetIndex] : undefined;
            if (!current || !neighbor || neighbor.id !== action.payload.expectedNeighborId) {
                return { status: 'conflict' };
            }
        }
        reorderSection(action.payload.sectionId, action.payload.direction);
        return undefined;
    },
    describe: (action, context) => {
        const sections = getPlannedMarkerState(context)?.sections ?? [];
        const index = sections.findIndex((state) => state.id === action.payload.sectionId);
        const targetIndex = action.payload.direction === 'left' ? index - 1 : index + 1;
        const current = sections[index];
        const neighbor = sections[targetIndex];
        if (!current || !neighbor) {
            return { label: 'Reorder section', inverseAction: null };
        }
        const reordered = computeReorderedSectionPair(current, neighbor, action.payload.direction);
        // The reorder rewrites the beats of BOTH swapped sections, swaps their
        // list positions, and packs any gap between them away, so the exact
        // inverse snapshots both sections' full pre-reorder spans and slots —
        // contiguous or not. The opposite-direction reorder would lose the gap.
        return {
            label: `Move section "${current.name}" (${current.id}) ${action.payload.direction}`,
            inverseAction: {
                type: 'restoreSectionBeats',
                payload: {
                    sections: [
                        {
                            sectionId: current.id,
                            startBeat: current.startBeat,
                            endBeat: current.endBeat,
                            index,
                            expectedStartBeat: reordered.current.startBeat,
                            expectedEndBeat: reordered.current.endBeat,
                        },
                        {
                            sectionId: neighbor.id,
                            startBeat: neighbor.startBeat,
                            endBeat: neighbor.endBeat,
                            index: targetIndex,
                            expectedStartBeat: reordered.neighbor.startBeat,
                            expectedEndBeat: reordered.neighbor.endBeat,
                        },
                    ],
                },
            },
            redoAction: {
                type: 'restoreSectionBeats',
                payload: {
                    sections: [
                        {
                            sectionId: current.id,
                            startBeat: reordered.current.startBeat,
                            endBeat: reordered.current.endBeat,
                            index: targetIndex,
                            expectedStartBeat: current.startBeat,
                            expectedEndBeat: current.endBeat,
                        },
                        {
                            sectionId: neighbor.id,
                            startBeat: reordered.neighbor.startBeat,
                            endBeat: reordered.neighbor.endBeat,
                            index,
                            expectedStartBeat: neighbor.startBeat,
                            expectedEndBeat: neighbor.endBeat,
                        },
                    ],
                },
            },
        };
    },
    undoable: true,
});
