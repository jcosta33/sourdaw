import { createHandler } from '#/utils/createHandler';

import { MARKER_COLOR_PRESETS } from '../../models/ColorPalette';
import { type ListRestoreSlot, isValidListRestoreSlot } from '../../models/ListRestoreSlot';
import { addMarker } from '../../useCases/marker/markerOperations/addMarker';
import { getMarkerState } from '../../useCases/timelineQueries';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isAddMarkerSessionEntry } from './markerForwardSessionEntryValidators';

type AddMarkerAction = {
    payload: { beat: number; name: string; markerId?: string; color?: string; expectedAbsent?: true } & ListRestoreSlot;
};

// Mirror of handleDuplicateClip's ensureTargetClipId: the inverse needs the
// new marker's id before execute runs, so describe mints it onto the payload
// and execute reuses it (describe always runs before execute).
function ensureMarkerId(action: AddMarkerAction): string {
    if (action.payload.markerId) {
        return action.payload.markerId;
    }
    const markerId = `marker-${crypto.randomUUID().slice(0, 8)}`;
    action.payload.markerId = markerId;
    return markerId;
}

const MALFORMED_SLOT_REASON = 'Marker slot must be a non-negative integer index with string neighbour ids.';

export const handleAddMarker = createHandler<'addMarker'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedAbsent === true &&
        typeof action.payload.markerId === 'string' &&
        action.payload.markerId.length > 0 &&
        isValidListRestoreSlot(action.payload),
    // Singleton keeps addMarker out of multi-action batches, as it was before it gained a validator.
    batchExecution: 'singleton',
    validate: (action, context) => {
        if (!isValidListRestoreSlot(action.payload)) {
            return false;
        }
        if (action.payload.expectedAbsent === true) {
            if (typeof action.payload.markerId !== 'string' || action.payload.markerId.length === 0) {
                return false;
            }
            return (
                getPlannedMarkerState(context)?.markers.some((marker) => marker.id === action.payload.markerId) !== true
            );
        }
        return true;
    },
    execute: (action) => {
        // executeAppAction (undo/redo replay included) never calls validate, so execute enforces the same rule.
        if (!isValidListRestoreSlot(action.payload)) {
            return { status: 'conflict', reason: MALFORMED_SLOT_REASON };
        }
        if (action.payload.expectedAbsent === true) {
            if (typeof action.payload.markerId !== 'string' || action.payload.markerId.length === 0) {
                return { status: 'conflict' };
            }
            if (getMarkerState()?.markers.some((marker) => marker.id === action.payload.markerId) === true) {
                return { status: 'conflict' };
            }
        }
        return toHandlerExecutionResult(
            addMarker(action.payload.beat, action.payload.name, ensureMarkerId(action), action.payload.color, {
                index: action.payload.index,
                beforeId: action.payload.beforeId,
                afterId: action.payload.afterId,
            })
        );
    },
    describe: (action) => {
        if (
            action.payload.expectedAbsent === true &&
            (typeof action.payload.markerId !== 'string' || action.payload.markerId.length === 0)
        ) {
            return { label: `Add marker "${action.payload.name}"`, inverseAction: null };
        }
        const markerId = ensureMarkerId(action);
        const color = action.payload.color ?? MARKER_COLOR_PRESETS[0];
        return {
            label: `Add marker "${action.payload.name}"`,
            inverseAction: {
                type: 'removeMarker',
                payload: {
                    markerId,
                    expectedBeat: action.payload.beat,
                    expectedName: action.payload.name,
                    expectedColor: color,
                },
            },
            redoAction: {
                type: 'addMarker',
                payload: { ...action.payload, markerId, color, expectedAbsent: true },
            },
        };
    },
    isNoop: (action) => {
        if (action.payload.expectedAbsent === true) {
            return false;
        }
        return (
            action.payload.markerId !== undefined &&
            getMarkerState()?.markers.some((marker) => marker.id === action.payload.markerId) === true
        );
    },
    undoable: true,
    validateSessionEntry: isAddMarkerSessionEntry,
});
