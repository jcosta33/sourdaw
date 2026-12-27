import { createHandler } from '#/utils/createHandler';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { renameTrack } from '../../useCases/renameTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { createGuardedTrackPropertySessionEntryValidator } from './isGuardedTrackPropertySessionEntry';

const isRenameTrackSessionEntry = createGuardedTrackPropertySessionEntryValidator({
    readPayload: (action) => (action?.type === 'renameTrack' ? action.payload : null),
    readValue: (payload) => payload.name,
    readExpected: (payload) => payload.expectedName,
    forbidForwardGuard: false,
});

export const handleRenameTrack = createHandler<'renameTrack'>({
    // Conflicts when `expectedName` no longer matches the live track. Proven by
    // the `canReportConflict` registry honesty spec; undo step-over (#2881)
    // relies on it.
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.expectedName !== undefined,
    validate: (action, context) => {
        const currentName = getPlannedTrackState(context, action.payload.trackId)?.name;
        return action.payload.expectedName === undefined || currentName === action.payload.expectedName;
    },
    validateSessionEntry: isRenameTrackSessionEntry,
    execute: (action) => {
        const currentName = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.name;
        if (action.payload.expectedName !== undefined && currentName !== action.payload.expectedName) {
            return { status: 'conflict' };
        }
        renameTrack(action.payload.trackId, action.payload.name);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const currentName = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.name;
        return (
            (action.payload.expectedName === undefined || currentName === action.payload.expectedName) &&
            currentName === action.payload.name
        );
    },
    describe: (alpha) => {
        const prev = getTrackStoreState()?.tracks.find((time) => time.id === alpha.payload.trackId);
        return {
            label: `Rename track to "${alpha.payload.name}"`,
            inverseAction: prev
                ? {
                      type: 'renameTrack',
                      payload: { trackId: prev.id, name: prev.name, expectedName: alpha.payload.name },
                  }
                : null,
            redoAction: prev
                ? {
                      type: 'renameTrack',
                      payload: { trackId: prev.id, name: alpha.payload.name, expectedName: prev.name },
                  }
                : undefined,
        };
    },
    undoable: true,
});
