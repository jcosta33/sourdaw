import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { renameTrack } from '../../useCases/renameTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { captureTrackNameGuard } from './guardTrackName';
import { createGuardedTrackPropertySessionEntryValidator } from './isGuardedTrackPropertySessionEntry';

type RenameAction = Extract<AppAction, { type: 'renameTrack' }>;
const admissions = new WeakMap<RenameAction, NonNullable<ReturnType<typeof captureTrackNameGuard>>>();

function admit(action: RenameAction): boolean {
    admissions.delete(action);
    const guard = captureTrackNameGuard(action.payload.trackId);
    if (!guard) {
        return false;
    }
    admissions.set(action, guard);
    return true;
}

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
        admissions.delete(action);
        const currentName = getPlannedTrackState(context, action.payload.trackId)?.name;
        if (action.payload.expectedName === undefined) {
            return true;
        }
        if (currentName !== action.payload.expectedName) {
            return false;
        }
        return context.executionMode === 'isolated-preview' || admit(action);
    },
    validateSessionEntry: isRenameTrackSessionEntry,
    execute: (action, context) => {
        const preview = context?.executionMode === 'isolated-preview';
        let guard = preview || !context || context.actions.length === 1 ? undefined : admissions.get(action);
        admissions.delete(action);
        if (action.payload.expectedName !== undefined && !preview && !guard) {
            if (context && context.actions.length > 1) {
                return { status: 'conflict' };
            }
            guard = captureTrackNameGuard(action.payload.trackId) ?? undefined;
            if (!guard) {
                return { status: 'conflict' };
            }
        }
        const currentName = getTrackStoreState()?.tracks.find((track) => track.id === action.payload.trackId)?.name;
        if (action.payload.expectedName !== undefined && currentName !== action.payload.expectedName) {
            return { status: 'conflict' };
        }
        renameTrack(action.payload.trackId, action.payload.name);
        return { status: 'written', commitValidation: guard };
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
        const previousName = alpha.payload.expectedName ?? prev?.name;
        return {
            label: `Rename track to "${alpha.payload.name}"`,
            inverseAction:
                previousName !== undefined
                    ? {
                          type: 'renameTrack',
                          payload: {
                              trackId: alpha.payload.trackId,
                              name: previousName,
                              expectedName: alpha.payload.name,
                          },
                      }
                    : null,
            redoAction:
                previousName !== undefined
                    ? {
                          type: 'renameTrack',
                          payload: {
                              trackId: alpha.payload.trackId,
                              name: alpha.payload.name,
                              expectedName: previousName,
                          },
                      }
                    : undefined,
        };
    },
    requiresAbortCompensation: false,
    undoable: true,
});
