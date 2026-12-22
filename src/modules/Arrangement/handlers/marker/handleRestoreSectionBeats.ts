import { createHandler } from '#/utils/createHandler';

import { restoreSectionBeats } from '../../useCases/marker/sectionOperations/restoreSectionBeats';
import { getMarkerState } from '../../useCases/timelineQueries';

/**
 * Guarded inverse of `reorderSection` and `resizeSection`, never invoked directly.
 * Undoable because reverting from Action History runs it as a new edit, which
 * Undo must be able to take back. Undo and Redo replays record nothing.
 */
export const handleRestoreSectionBeats = createHandler<'restoreSectionBeats'>({
    execute: (action) => {
        restoreSectionBeats(action.payload.sections);
        return { status: 'written' };
    },
    describe: (action) => {
        const liveSections = getMarkerState()?.sections ?? [];
        const sections = action.payload.sections.flatMap(({ sectionId }) => {
            const index = liveSections.findIndex((section) => section.id === sectionId);
            const live = liveSections[index];
            if (!live) {
                return [];
            }
            return [{ sectionId, startBeat: live.startBeat, endBeat: live.endBeat, index }];
        });
        return {
            label: 'Restore section beats',
            inverseAction: sections.length > 0 ? { type: 'restoreSectionBeats', payload: { sections } } : null,
        };
    },
    undoable: true,
});
