import { createHandler } from '#/utils/createHandler';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { type ListRestoreSlot, isValidListRestoreSlot } from '../../models/ListRestoreSlot';
import { addSection } from '../../useCases/marker/sectionOperations/addSection';
import { getMarkerState } from '../../useCases/timelineQueries';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isAddSectionSessionEntry } from './markerForwardSessionEntryValidators';

type AddSectionAction = {
    payload: {
        startBeat: number;
        endBeat: number;
        name: string;
        sectionId?: string;
        color?: string;
        expectedAbsent?: true;
    } & ListRestoreSlot;
};

// Mirror of handleDuplicateClip's ensureTargetClipId: the inverse needs the
// new section's id before execute runs, so describe mints it onto the payload
// and execute reuses it (describe always runs before execute).
function ensureSectionId(action: AddSectionAction): string {
    if (action.payload.sectionId) {
        return action.payload.sectionId;
    }
    const sectionId = `section-${crypto.randomUUID().slice(0, 8)}`;
    action.payload.sectionId = sectionId;
    return sectionId;
}

const MALFORMED_SLOT_REASON = 'Section slot must be a non-negative integer index with string neighbour ids.';

export const handleAddSection = createHandler<'addSection'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedAbsent === true &&
        typeof action.payload.sectionId === 'string' &&
        action.payload.sectionId.length > 0 &&
        isValidListRestoreSlot(action.payload),
    // Singleton keeps addSection out of multi-action batches, as it was before it gained a validator.
    batchExecution: 'singleton',
    // executeAppAction (undo/redo replay included) never calls validate, so execute enforces the same rule.
    validate: (action, context) => {
        if (!isValidListRestoreSlot(action.payload)) {
            return false;
        }
        if (action.payload.expectedAbsent === true) {
            if (typeof action.payload.sectionId !== 'string' || action.payload.sectionId.length === 0) {
                return false;
            }
            return (
                getPlannedMarkerState(context)?.sections.some((section) => section.id === action.payload.sectionId) !==
                true
            );
        }
        return true;
    },
    execute: (action) => {
        if (!isValidListRestoreSlot(action.payload)) {
            return { status: 'conflict', reason: MALFORMED_SLOT_REASON };
        }
        if (action.payload.expectedAbsent === true) {
            if (typeof action.payload.sectionId !== 'string' || action.payload.sectionId.length === 0) {
                return { status: 'conflict' };
            }
            if (getMarkerState()?.sections.some((section) => section.id === action.payload.sectionId) === true) {
                return { status: 'conflict' };
            }
        }
        const changed = addSection(
            action.payload.startBeat,
            action.payload.endBeat,
            action.payload.name,
            ensureSectionId(action),
            action.payload.color,
            {
                index: action.payload.index,
                beforeId: action.payload.beforeId,
                afterId: action.payload.afterId,
            }
        );
        if (!changed) {
            return { status: 'no-write' };
        }
        return undefined;
    },
    describe: (action) => {
        if (
            action.payload.expectedAbsent === true &&
            (typeof action.payload.sectionId !== 'string' || action.payload.sectionId.length === 0)
        ) {
            return {
                label: `Add section "${action.payload.name}" from beat ${String(action.payload.startBeat)} to beat ${String(action.payload.endBeat)}`,
                inverseAction: null,
            };
        }
        const sectionId = ensureSectionId(action);
        const color = action.payload.color ?? SECTION_COLORS[0];
        return {
            label: `Add section "${action.payload.name}" from beat ${String(action.payload.startBeat)} to beat ${String(action.payload.endBeat)}`,
            inverseAction: {
                type: 'removeSection',
                payload: {
                    sectionId,
                    expectedStartBeat: action.payload.startBeat,
                    expectedEndBeat: action.payload.endBeat,
                    expectedName: action.payload.name,
                    expectedColor: color,
                },
            },
            redoAction: {
                type: 'addSection',
                payload: { ...action.payload, sectionId, color, expectedAbsent: true },
            },
        };
    },
    isNoop: (action) => {
        if (action.payload.expectedAbsent === true) {
            return false;
        }
        const sectionId = action.payload.sectionId;
        return (
            sectionId !== undefined && (getMarkerState()?.sections.some((section) => section.id === sectionId) ?? false)
        );
    },
    undoable: true,
    validateSessionEntry: isAddSectionSessionEntry,
});
