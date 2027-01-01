import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { reorderTrack } from '../../useCases/toggleTrackState/reorderTrack';

import { createGuardedTrackPropertySessionEntryValidator } from './isGuardedTrackPropertySessionEntry';

type ReorderTrackAction = Extract<AppAction, { type: 'reorderTrack' }>;

function resolveReorderPosition(action: ReorderTrackAction): { currentIndex: number; targetIndex: number } | null {
    const tracks = getTrackStoreState()?.tracks;
    if (!tracks) {
        return null;
    }
    const currentIndex = tracks.findIndex((track) => track.id === action.payload.trackId);
    const targetIndex = action.payload.newIndex;
    const expectedIndex = action.payload.expectedIndex;
    if (
        currentIndex < 0 ||
        !Number.isInteger(targetIndex) ||
        targetIndex < 0 ||
        targetIndex >= tracks.length ||
        (expectedIndex !== undefined && currentIndex !== expectedIndex)
    ) {
        return null;
    }
    return { currentIndex, targetIndex };
}

const isReorderTrackSessionEntry = createGuardedTrackPropertySessionEntryValidator({
    readPayload: (action) => (action?.type === 'reorderTrack' ? action.payload : null),
    readValue: (payload) => payload.newIndex,
    readExpected: (payload) => payload.expectedIndex,
    forbidForwardGuard: false,
});

export const handleReorderTrack = createHandler<'reorderTrack'>({
    canReportConflict: true,
    batchExecution: 'singleton',
    canReapplyAfterDivergence: (action) => action.payload.expectedIndex !== undefined,
    validate: (action) => resolveReorderPosition(action) !== null,
    validateSessionEntry: isReorderTrackSessionEntry,
    execute: (action) => {
        if (resolveReorderPosition(action) === null) {
            return { status: 'conflict' };
        }
        reorderTrack(action.payload.trackId, action.payload.newIndex);
        return { status: 'written' };
    },
    describe: (alpha) => {
        // Capture the pre-move index and reject stale provider indices instead of
        // letting the owner clamp them to a different position.
        const position = resolveReorderPosition(alpha);
        if (!position) {
            return { label: 'Reorder track', inverseAction: null };
        }
        return {
            label: 'Reorder track',
            inverseAction: {
                type: 'reorderTrack',
                payload: {
                    trackId: alpha.payload.trackId,
                    newIndex: position.currentIndex,
                    expectedIndex: position.targetIndex,
                },
            },
            redoAction: {
                type: 'reorderTrack',
                payload: {
                    trackId: alpha.payload.trackId,
                    newIndex: position.targetIndex,
                    expectedIndex: position.currentIndex,
                },
            },
        };
    },
    isNoop: (action) => {
        const tracks = getTrackStoreState()?.tracks;
        if (!tracks) {
            return true;
        }
        const currentIndex = tracks.findIndex((track) => track.id === action.payload.trackId);
        if (currentIndex < 0) {
            return false;
        }
        if (action.payload.expectedIndex !== undefined && currentIndex !== action.payload.expectedIndex) {
            return false;
        }
        const targetIndex = action.payload.newIndex;
        if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= tracks.length) {
            return false;
        }
        return currentIndex === targetIndex;
    },
    undoable: true,
});
