import { createHandler } from '#/utils/createHandler';

import { projectScratchPadSectionReorder } from '../../useCases/scratchPad/scratchPadCrud/projectScratchPadSectionReorder';
import { reorderScratchPadSection } from '../../useCases/scratchPad/scratchPadCrud/reorderScratchPadSection';

import {
    describeScratchPadSectionEdit,
    isScratchPadEditNoop,
    matchesExpectedScratchPadSections,
} from './createScratchPadSectionEdit';

export const handleReorderScratchPadSection = createHandler<'reorderScratchPadSection'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedSections !== undefined,
    validate: (action) => matchesExpectedScratchPadSections(action.payload.expectedSections),
    execute: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return { status: 'conflict' };
        }
        reorderScratchPadSection(action.payload.sectionId, action.payload.direction);
        return undefined;
    },
    describe: (action) =>
        describeScratchPadSectionEdit('Reorder Scratch Pad Section', (sections) =>
            projectScratchPadSectionReorder(sections, action.payload.sectionId, action.payload.direction)
        ),
    isNoop: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return false;
        }
        return isScratchPadEditNoop((sections) =>
            projectScratchPadSectionReorder(sections, action.payload.sectionId, action.payload.direction)
        );
    },
    undoable: true,
});
