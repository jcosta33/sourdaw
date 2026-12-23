import { createHandler } from '#/utils/createHandler';

import { projectScratchPadSectionRemoval } from '../../useCases/scratchPad/scratchPadCrud/projectScratchPadSectionRemoval';
import { removeScratchPadSection } from '../../useCases/scratchPad/scratchPadCrud/removeScratchPadSection';

import {
    describeScratchPadSectionEdit,
    isScratchPadEditNoop,
    matchesExpectedScratchPadSections,
} from './createScratchPadSectionEdit';

export const handleRemoveScratchPadSection = createHandler<'removeScratchPadSection'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedSections !== undefined,
    validate: (action) => matchesExpectedScratchPadSections(action.payload.expectedSections),
    execute: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return { status: 'conflict' };
        }
        removeScratchPadSection(action.payload.sectionId);
        return undefined;
    },
    describe: (action) =>
        describeScratchPadSectionEdit('Remove Scratch Pad Section', (sections) =>
            projectScratchPadSectionRemoval(sections, action.payload.sectionId)
        ),
    isNoop: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return false;
        }
        return isScratchPadEditNoop((sections) => projectScratchPadSectionRemoval(sections, action.payload.sectionId));
    },
    undoable: true,
});
