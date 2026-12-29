import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { hideTrack } from '../../useCases/toggleTrackState/hideTrack';

import { createGuardedTrackPropertySessionEntryValidator } from './isGuardedTrackPropertySessionEntry';
import { describeMissingTrack, readPlannedDisplayTrack } from './readPlannedDisplayTrack';

type HideTrackAction = Extract<AppAction, { type: 'hideTrack' }>;

/**
 * The master has no arrangement row and never hides. A VCA has no row either, and the hidden-track
 * count only counts rows, so a new VCA hide would strand its strip out of the mixer.
 */
function refusesHiddenStart(track: { kind: string }): boolean {
    return track.kind === 'master' || track.kind === 'vca';
}

function findRefusal(action: HideTrackAction, context: HandlerValidationContext): string | null {
    const { trackId, hidden, expectedHidden } = action.payload;
    const track = readPlannedDisplayTrack(trackId, context);
    if (track === null) {
        return describeMissingTrack(trackId);
    }
    // Only a history replay is exempt: an undo puts back state a saved project held,
    // so a master or VCA saved hidden can still be shown, and that show can be undone and redone.
    if (refusesHiddenStart(track) && hidden && context.replaysRecordedHistory !== true) {
        return track.kind === 'master' ? 'The master track cannot be hidden' : 'A VCA cannot be hidden';
    }
    return expectedHidden === undefined || track.hidden === expectedHidden
        ? null
        : `Track "${trackId}" was shown or hidden after the edit this restores`;
}

function readLiveHidden(trackId: string): boolean | undefined {
    return getTrackStoreState()?.tracks.find((track) => track.id === trackId)?.hidden;
}

const isHideTrackSessionEntry = createGuardedTrackPropertySessionEntryValidator({
    readPayload: (action) => (action?.type === 'hideTrack' ? action.payload : null),
    readValue: (payload) => payload.hidden,
    readExpected: (payload) => payload.expectedHidden,
    forbidForwardGuard: true,
    isForwardAllowed: (payload) => {
        const track = readPlannedDisplayTrack(payload.trackId);
        return !(track !== null && refusesHiddenStart(track) && payload.hidden);
    },
});

export const handleHideTrack = createHandler<'hideTrack'>({
    // Conflicts when `expectedHidden` no longer matches the live track. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    // Only a restore guarded by the state it expects can be replayed after divergence.
    canReapplyAfterDivergence: (action) => action.payload.expectedHidden !== undefined,
    validate: (action, context) => findRefusal(action, context) === null,
    validationRefusalReason: findRefusal,
    validateSessionEntry: isHideTrackSessionEntry,
    isNoop: (action) => {
        const hidden = readLiveHidden(action.payload.trackId);
        return hidden === action.payload.hidden && (action.payload.expectedHidden ?? hidden) === hidden;
    },
    execute: (action) => {
        const { trackId, hidden, expectedHidden } = action.payload;
        if (expectedHidden !== undefined && readLiveHidden(trackId) !== expectedHidden) {
            return { status: 'conflict' };
        }
        hideTrack(trackId, hidden);
        return { status: 'written' };
    },
    describe: (alpha, context) => {
        // Re-hiding an already-hidden track is a forward no-op, so the inverse restores the
        // state this action finds, as earlier actions of its batch leave it, instead of
        // negating the payload. Both legs name the state they expect, so a later edit conflicts.
        const { trackId, hidden } = alpha.payload;
        const prev = readPlannedDisplayTrack(trackId, context);
        // A batch describes every action before executing any, so an unguarded action on a missing track is
        // refused here with its reason. Guarded replay actions (expectedHidden !== undefined) return a null
        // inverse so grouped replay batches (requireCompensation: false) reach validate and report a clean conflict when the track was removed.
        if (!prev && context && alpha.payload.expectedHidden === undefined) {
            throw new Error(describeMissingTrack(trackId));
        }
        const label = hidden ? 'Hide track' : 'Show track';
        if (!prev) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: {
                type: 'hideTrack',
                payload: { trackId: prev.id, hidden: prev.hidden, expectedHidden: hidden },
            },
            redoAction: { type: 'hideTrack', payload: { trackId: prev.id, hidden, expectedHidden: prev.hidden } },
        };
    },
    undoable: true,
});
