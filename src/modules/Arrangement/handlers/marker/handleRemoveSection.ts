import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { readListRestoreSlot } from '../../models/ListRestoreSlot';
import { removeSection } from '../../useCases/marker/sectionOperations/removeSection';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isRemoveSectionSessionEntry } from './markerForwardSessionEntryValidators';

function matchesOptionalField<TValue>(expected: TValue | undefined, live: TValue): boolean {
    return expected === undefined || expected === live;
}

function matchesRemoveSectionGuard(
    action: Extract<AppAction, { type: 'removeSection' }>,
    context?: HandlerValidationContext
): boolean {
    const { expectedStartBeat, expectedEndBeat, expectedName, expectedColor } = action.payload;
    const hasGuard =
        expectedStartBeat !== undefined ||
        expectedEndBeat !== undefined ||
        expectedName !== undefined ||
        expectedColor !== undefined;
    if (!hasGuard) {
        return true;
    }
    const live = getPlannedMarkerState(context)?.sections.find((section) => section.id === action.payload.sectionId);
    if (!live) {
        return false;
    }
    return (
        matchesOptionalField(expectedStartBeat, live.startBeat) &&
        matchesOptionalField(expectedEndBeat, live.endBeat) &&
        matchesOptionalField(expectedName, live.name) &&
        matchesOptionalField(expectedColor, live.color)
    );
}

export const handleRemoveSection = createHandler<'removeSection'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedStartBeat !== undefined &&
        action.payload.expectedEndBeat !== undefined &&
        action.payload.expectedName !== undefined &&
        action.payload.expectedColor !== undefined,
    validate: (action, context) => matchesRemoveSectionGuard(action, context),
    execute: (action) => {
        if (!matchesRemoveSectionGuard(action)) {
            return { status: 'conflict' };
        }
        const changed = removeSection(action.payload.sectionId);
        if (!changed) {
            return { status: 'no-write' };
        }
        return undefined;
    },
    describe: (action, context) => {
        const sections = getPlannedMarkerState(context)?.sections ?? [];
        const index = sections.findIndex((state) => state.id === action.payload.sectionId);
        const prev = sections[index];
        if (!prev) {
            return { label: 'Remove section', inverseAction: null };
        }
        return {
            label: `Remove section "${prev.name}" from beat ${String(prev.startBeat)} to beat ${String(prev.endBeat)} (${prev.id})`,
            // Undo restores the exact section — same id, range, name, color, and place between its neighbours.
            inverseAction: {
                type: 'addSection',
                payload: {
                    startBeat: prev.startBeat,
                    endBeat: prev.endBeat,
                    name: prev.name,
                    sectionId: prev.id,
                    color: prev.color,
                    ...readListRestoreSlot(sections, index),
                    expectedAbsent: true,
                },
            },
            redoAction: {
                type: 'removeSection',
                payload: {
                    sectionId: prev.id,
                    expectedStartBeat: prev.startBeat,
                    expectedEndBeat: prev.endBeat,
                    expectedName: prev.name,
                    expectedColor: prev.color,
                },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isRemoveSectionSessionEntry,
});
