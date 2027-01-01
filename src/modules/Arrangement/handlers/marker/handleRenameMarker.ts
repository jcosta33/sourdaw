import { createHandler } from '#/utils/createHandler';

import { renameMarker } from '../../useCases/marker/markerOperations/renameMarker';

import { getPlannedMarkerState } from './getPlannedMarkerState';
import { isRenameMarkerSessionEntry } from './markerForwardSessionEntryValidators';

export const handleRenameMarker = createHandler<'renameMarker'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedName !== undefined,
    validate: (action, context) => {
        const currentName = getPlannedMarkerState(context)?.markers.find(
            (marker) => marker.id === action.payload.markerId
        )?.name;
        return action.payload.expectedName === undefined || currentName === action.payload.expectedName;
    },
    execute: (action) => {
        if (action.payload.expectedName !== undefined) {
            const live = getPlannedMarkerState()?.markers.find((marker) => marker.id === action.payload.markerId);
            if (!live || live.name !== action.payload.expectedName) {
                return { status: 'conflict' };
            }
        }
        renameMarker(action.payload.markerId, action.payload.name);
        return { status: 'written' };
    },
    describe: (action, context) => {
        const prev = getPlannedMarkerState(context)?.markers.find((message) => message.id === action.payload.markerId);
        if (!prev) {
            return { label: 'Rename marker', inverseAction: null };
        }
        return {
            label: `Rename marker "${prev.name}" at beat ${String(prev.beat)} (${prev.id}) to "${action.payload.name}"`,
            inverseAction: {
                type: 'renameMarker',
                payload: { markerId: prev.id, name: prev.name, expectedName: action.payload.name },
            },
            redoAction: {
                type: 'renameMarker',
                payload: { markerId: prev.id, name: action.payload.name, expectedName: prev.name },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isRenameMarkerSessionEntry,
});
