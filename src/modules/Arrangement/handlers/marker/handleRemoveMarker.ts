import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { readListRestoreSlot } from '../../models/ListRestoreSlot';
import { removeMarker } from '../../useCases/marker/markerOperations/removeMarker';
import { toHandlerExecutionResult } from '../toHandlerExecutionResult';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isRemoveMarkerSessionEntry } from './markerForwardSessionEntryValidators';

function matchesRemoveMarkerGuard(
    action: Extract<AppAction, { type: 'removeMarker' }>,
    context?: HandlerValidationContext
): boolean {
    const { expectedBeat, expectedName, expectedColor } = action.payload;
    if (expectedBeat === undefined && expectedName === undefined && expectedColor === undefined) {
        return true;
    }
    const live = getPlannedMarkerState(context)?.markers.find((marker) => marker.id === action.payload.markerId);
    if (!live) {
        return false;
    }
    if (expectedBeat !== undefined && live.beat !== expectedBeat) {
        return false;
    }
    if (expectedName !== undefined && live.name !== expectedName) {
        return false;
    }
    if (expectedColor !== undefined && live.color !== expectedColor) {
        return false;
    }
    return true;
}

export const handleRemoveMarker = createHandler<'removeMarker'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedBeat !== undefined &&
        action.payload.expectedName !== undefined &&
        action.payload.expectedColor !== undefined,
    validate: (action, context) => matchesRemoveMarkerGuard(action, context),
    execute: (action) => {
        if (!matchesRemoveMarkerGuard(action)) {
            return { status: 'conflict' };
        }
        return toHandlerExecutionResult(removeMarker(action.payload.markerId));
    },
    describe: (action, context) => {
        const markers = getPlannedMarkerState(context)?.markers ?? [];
        const index = markers.findIndex((message) => message.id === action.payload.markerId);
        const prev = markers[index];
        if (!prev) {
            return { label: 'Remove marker', inverseAction: null };
        }
        return {
            label: `Remove marker "${prev.name}" at beat ${String(prev.beat)} (${prev.id})`,
            // Undo restores the exact marker — same id, beat, name, color, and place between its neighbours.
            inverseAction: {
                type: 'addMarker',
                payload: {
                    beat: prev.beat,
                    name: prev.name,
                    markerId: prev.id,
                    color: prev.color,
                    ...readListRestoreSlot(markers, index),
                    expectedAbsent: true,
                },
            },
            redoAction: {
                type: 'removeMarker',
                payload: {
                    markerId: prev.id,
                    expectedBeat: prev.beat,
                    expectedName: prev.name,
                    expectedColor: prev.color,
                },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isRemoveMarkerSessionEntry,
});
