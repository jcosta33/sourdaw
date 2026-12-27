import { createHandler } from '#/utils/createHandler';

import { clampMarkerBeat } from '../../models/MarkerSectionBeats';
import { moveMarker } from '../../useCases/marker/markerOperations/moveMarker';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isMoveMarkerSessionEntry } from './isMarkerSectionSessionEntry';

export const handleMoveMarker = createHandler<'moveMarker'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedBeat !== undefined,
    validate: (action, context) =>
        action.payload.expectedBeat === undefined ||
        getPlannedMarkerState(context)?.markers.find((marker) => marker.id === action.payload.markerId)?.beat ===
            action.payload.expectedBeat,
    execute: (action) => {
        if (action.payload.expectedBeat !== undefined) {
            const live = getPlannedMarkerState()?.markers.find((marker) => marker.id === action.payload.markerId);
            if (!live || live.beat !== action.payload.expectedBeat) {
                return { status: 'conflict' };
            }
        }
        moveMarker(action.payload.markerId, action.payload.beat);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const prev = getPlannedMarkerState(context)?.markers.find((message) => message.id === action.payload.markerId);
        if (!prev) {
            return { label: 'Move marker', inverseAction: null };
        }
        const writtenBeat = clampMarkerBeat(action.payload.beat);
        const restoredBeat = clampMarkerBeat(prev.beat);
        return {
            label: `Move marker "${prev.name}" (${prev.id}) from beat ${String(prev.beat)} to beat ${String(action.payload.beat)}`,
            inverseAction: {
                type: 'moveMarker',
                payload: { markerId: prev.id, beat: restoredBeat, expectedBeat: writtenBeat },
            },
            redoAction: {
                type: 'moveMarker',
                payload: { markerId: prev.id, beat: writtenBeat, expectedBeat: restoredBeat },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isMoveMarkerSessionEntry,
});
