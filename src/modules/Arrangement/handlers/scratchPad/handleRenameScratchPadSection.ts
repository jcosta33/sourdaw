import { createHandler } from '#/utils/createHandler';

import { projectScratchPadSectionRename } from '../../useCases/scratchPad/scratchPadCrud/projectScratchPadSectionRename';
import { renameScratchPadSection } from '../../useCases/scratchPad/scratchPadCrud/renameScratchPadSection';

import {
    describeScratchPadSectionEdit,
    isScratchPadEditNoop,
    matchesExpectedScratchPadSections,
} from './createScratchPadSectionEdit';

export const handleRenameScratchPadSection = createHandler<'renameScratchPadSection'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedSections !== undefined,
    validate: (action) => matchesExpectedScratchPadSections(action.payload.expectedSections),
    execute: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return { status: 'conflict' };
        }
        renameScratchPadSection(action.payload.sectionId, action.payload.name);
        return undefined;
    },
    describe: (action) =>
        describeScratchPadSectionEdit('Rename Scratch Pad Section', (sections) =>
            projectScratchPadSectionRename(sections, action.payload.sectionId, action.payload.name)
        ),
    isNoop: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return false;
        }
        return isScratchPadEditNoop((sections) =>
            projectScratchPadSectionRename(sections, action.payload.sectionId, action.payload.name)
        );
    },
    undoable: true,
});
