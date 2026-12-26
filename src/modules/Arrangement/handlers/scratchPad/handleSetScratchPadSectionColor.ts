import { createHandler } from '#/utils/createHandler';

import { projectScratchPadSectionColor } from '../../useCases/scratchPad/scratchPadCrud/projectScratchPadSectionColor';
import { setScratchPadSectionColor } from '../../useCases/scratchPad/scratchPadCrud/setScratchPadSectionColor';

import {
    describeScratchPadSectionEdit,
    isScratchPadEditNoop,
    matchesExpectedScratchPadSections,
} from './createScratchPadSectionEdit';

export const handleSetScratchPadSectionColor = createHandler<'setScratchPadSectionColor'>({
    batchExecution: 'singleton',
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedSections !== undefined,
    validate: (action) => matchesExpectedScratchPadSections(action.payload.expectedSections),
    execute: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return { status: 'conflict' };
        }
        setScratchPadSectionColor(action.payload.sectionId, action.payload.color);
        return undefined;
    },
    describe: (action) =>
        describeScratchPadSectionEdit('Set Scratch Pad Section Color', (sections) =>
            projectScratchPadSectionColor(sections, action.payload.sectionId, action.payload.color)
        ),
    isNoop: (action) => {
        if (!matchesExpectedScratchPadSections(action.payload.expectedSections)) {
            return false;
        }
        return isScratchPadEditNoop((sections) =>
            projectScratchPadSectionColor(sections, action.payload.sectionId, action.payload.color)
        );
    },
    undoable: true,
});
