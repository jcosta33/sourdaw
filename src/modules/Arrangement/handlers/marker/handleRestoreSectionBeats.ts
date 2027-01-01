import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { restoreSectionBeats } from '../../useCases/marker/sectionOperations/restoreSectionBeats';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isRestoreSectionBeatsSessionEntry, isRestoreSectionBeatsSessionPayload } from './isMarkerSectionSessionEntry';

function satisfiesGuard(
    action: Extract<AppAction, { type: 'restoreSectionBeats' }>,
    context?: HandlerValidationContext
): boolean {
    const sections = getPlannedMarkerState(context)?.sections ?? [];
    for (const entry of action.payload.sections) {
        if (entry.expectedStartBeat === undefined && entry.expectedEndBeat === undefined) {
            continue;
        }
        const live = sections.find((section) => section.id === entry.sectionId);
        if (!live) {
            return false;
        }
        if (entry.expectedStartBeat !== undefined && live.startBeat !== entry.expectedStartBeat) {
            return false;
        }
        if (entry.expectedEndBeat !== undefined && live.endBeat !== entry.expectedEndBeat) {
            return false;
        }
    }
    return true;
}

/**
 * Guarded inverse of `reorderSection` and `resizeSection`, never invoked directly.
 * Undoable because reverting from Action History runs it as a new edit, which
 * Undo must be able to take back. Undo and Redo replays record nothing.
 */
export const handleRestoreSectionBeats = createHandler<'restoreSectionBeats'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.sections.length > 0 &&
        action.payload.sections.every(
            (section) => section.expectedStartBeat !== undefined && section.expectedEndBeat !== undefined
        ),
    validate: (action, context) => satisfiesGuard(action, context),
    execute: (action) => {
        if (!satisfiesGuard(action)) {
            return { status: 'conflict' };
        }
        restoreSectionBeats(action.payload.sections);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const liveSections = getPlannedMarkerState(context)?.sections ?? [];
        const inverseSections = action.payload.sections.flatMap((entry) => {
            const index = liveSections.findIndex((section) => section.id === entry.sectionId);
            const live = liveSections[index];
            if (!live) {
                return [];
            }
            return [
                {
                    sectionId: entry.sectionId,
                    startBeat: live.startBeat,
                    endBeat: live.endBeat,
                    index,
                    expectedStartBeat: entry.startBeat,
                    expectedEndBeat: entry.endBeat,
                },
            ];
        });
        const redoSections = action.payload.sections.flatMap((entry) => {
            const live = liveSections.find((section) => section.id === entry.sectionId);
            if (!live) {
                return [];
            }
            return [
                {
                    sectionId: entry.sectionId,
                    startBeat: entry.startBeat,
                    endBeat: entry.endBeat,
                    index: entry.index,
                    expectedStartBeat: live.startBeat,
                    expectedEndBeat: live.endBeat,
                },
            ];
        });
        if (inverseSections.length === 0) {
            return { label: 'Restore section beats', inverseAction: null };
        }
        const inverseAction = { type: 'restoreSectionBeats' as const, payload: { sections: inverseSections } };
        if (redoSections.length === 0) {
            return { label: 'Restore section beats', inverseAction };
        }
        return {
            label: 'Restore section beats',
            inverseAction,
            redoAction: { type: 'restoreSectionBeats', payload: { sections: redoSections } },
        };
    },
    undoable: true,
    validateSessionActionArguments: isRestoreSectionBeatsSessionPayload,
    validateSessionEntry: isRestoreSectionBeatsSessionEntry,
});
