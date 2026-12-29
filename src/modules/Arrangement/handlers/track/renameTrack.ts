import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { renameTrack } from '../../useCases/renameTrack';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { captureTrackNameGuard } from './guardTrackName';
import { createGuardedTrackPropertySessionEntryValidator } from './isGuardedTrackPropertySessionEntry';

type RenameAction = Extract<AppAction, { type: 'renameTrack' }>;
type TrackNameGuard = NonNullable<ReturnType<typeof captureTrackNameGuard>>;
const admissions = new WeakMap<RenameAction, TrackNameGuard>();

function admit(action: RenameAction): boolean {
    admissions.delete(action);
    const guard = captureTrackNameGuard(action.payload.trackId);
    if (!guard) {
        return false;
    }
    admissions.set(action, guard);
    return true;
}

function isPreviewContext(context: HandlerValidationContext | undefined): boolean {
    return context?.executionMode === 'isolated-preview';
}

function readAdmittedGuard(
    action: RenameAction,
    context: HandlerValidationContext | undefined,
    preview: boolean
): TrackNameGuard | undefined {
    if (preview || !context || context.actions.length === 1) {
        return undefined;
    }
    return admissions.get(action);
}

function readCurrentTrackName(trackId: string): string | undefined {
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId)?.name;
}

function expectedNameMatches(action: RenameAction, currentName: string | undefined): boolean {
    return action.payload.expectedName === undefined || currentName === action.payload.expectedName;
}

function needsPublishGuard(action: RenameAction, preview: boolean, guard: TrackNameGuard | undefined): boolean {
    return action.payload.expectedName !== undefined && !preview && !guard;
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
        const preview = isPreviewContext(context);
        let guard = readAdmittedGuard(action, context, preview);
        admissions.delete(action);
        const currentName = readCurrentTrackName(action.payload.trackId);
        if (!expectedNameMatches(action, currentName)) {
            return { status: 'conflict' };
        }
        if (needsPublishGuard(action, preview, guard)) {
            guard = captureTrackNameGuard(action.payload.trackId) ?? undefined;
            if (!guard) {
                return { status: 'conflict' };
            }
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
    previewExecution: 'isolated-project',
    requiresAbortCompensation: false,
    undoable: true,
});
