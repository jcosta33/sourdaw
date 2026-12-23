import { createHandler } from '#/utils/createHandler';

import { markerStore } from '../../stores/markerStore';
import { scratchPadStore } from '../../stores/scratchPadStore';
import { clearScratchPad } from '../../useCases/scratchPad/scratchPadCrud/clearScratchPad';

import { matchesExpectedScratchPadSections } from './createScratchPadSectionEdit';

export const handleClearScratchPad = createHandler<'clearScratchPad'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload?.expectedSections !== undefined,
    validate: (action) => matchesExpectedScratchPadSections(action.payload?.expectedSections),
    execute: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload?.expectedSections)) {
            return { status: 'conflict' };
        }
        clearScratchPad();
        return undefined;
    },
    describe: () => {
        // Capture the live pad here, before `execute()` wipes it — the post-state this
        // command produces is always the empty pad, so it does not need capturing.
        const capturedSections = structuredClone(scratchPadStore.value?.sections ?? []);
        // This command never touches markers, so both marker snapshots are the same live
        // capture. The restore then neither guards nor writes markers: it checks marker ids
        // and writes markers only when the expected and replacement snapshots differ, so an
        // unrelated marker edit is never discarded.
        const capturedMarkerSections = structuredClone(markerStore.value?.sections ?? []);
        return {
            label: 'Clear Scratch Pad',
            inverseAction: {
                type: 'restoreScratchPadState',
                payload: {
                    expectedSections: [],
                    replacementSections: capturedSections,
                    expectedMarkerSections: capturedMarkerSections,
                    replacementMarkerSections: capturedMarkerSections,
                },
            },
            redoAction: {
                type: 'restoreScratchPadState',
                payload: {
                    expectedSections: capturedSections,
                    replacementSections: [],
                    expectedMarkerSections: capturedMarkerSections,
                    replacementMarkerSections: capturedMarkerSections,
                },
            },
        };
    },
    isNoop: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload?.expectedSections)) {
            return false;
        }
        return (scratchPadStore.value?.sections.length ?? 0) === 0;
    },
    undoable: true,
});
