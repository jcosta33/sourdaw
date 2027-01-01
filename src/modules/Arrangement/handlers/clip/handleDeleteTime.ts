import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type TimeOperationRestorePlanSnapshot } from '../../events/arrangementClipAppActions';
import { executeSelectedTimeRangeDeletion } from '../../useCases/clipEditing/executeSelectedTimeRangeDeletion';
import { selectedTimeRangeDeletionInput } from '../../useCases/clipEditing/selectedTimeRangeDeletionInput';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { deleteTime } from '../../useCases/timeOperations/deleteTime';
import { reverseRestorePlan } from '../../useCases/timeOperations/reverseRestorePlan';

import { findBeatRangeRefusal } from './findTimeOperationRefusal';
import { isMaterializedTimeOperationPayload, materializeTimeOperationReplayPlan } from './timeOperationReplayPlan';
import { isDeleteTimeSessionEntry } from './validateClipEditSessionEntries';
import { findWriteProtectionRefusal, type WriteTargets } from './writeProtection';

type RestoreTimeOperationStateAction = {
    type: 'restoreTimeOperationState';
    payload: { plan: TimeOperationRestorePlanSnapshot };
};

type PendingDeleteTimeDescription = {
    label: string;
    inverseAction: RestoreTimeOperationStateAction | null;
    redoAction: RestoreTimeOperationStateAction | undefined;
};

// Placeholder for the window between `describe()` and `execute()`: the real plan only
// exists once the operation has actually applied, and nothing reads this value before then.
const PLACEHOLDER_PLAN: TimeOperationRestorePlanSnapshot = { version: undefined };

// Keyed by action so concurrent deletes cannot cross. `execute()` mutates the very object
// `describe()` already returned to the caller, which is how `executeAppAction` — reading
// that object only after execution completes — ends up with the real plan.
const pendingDescriptions = new WeakMap<object, PendingDeleteTimeDescription>();

/**
 * `reverseRestorePlan` stays `unknown` by design: the codec that owns the plan's concrete
 * shape is private to Arrangement's time-operation internals. This checks only the minimal
 * structural fact the neutral command contract requires before trusting the value as the
 * plan `restoreTimeOperationState` carries.
 */
function toRestorePlanSnapshot(plan: unknown): TimeOperationRestorePlanSnapshot {
    if (typeof plan !== 'object' || plan === null || !('version' in plan)) {
        throw new TypeError('Global time operation produced an invalid restore plan');
    }
    // The `'version' in plan` guard above narrows to exactly the snapshot shape, so no
    // assertion is needed here: the contract is proven, not asserted.
    return plan;
}

type DeleteTimeAction = Extract<AppAction, { type: 'deleteTime' }>;

function findSelectedTrackIdsRefusal(trackIds: unknown): string | null {
    if (trackIds === undefined) {
        return null;
    }
    if (!Array.isArray(trackIds)) {
        return 'Selected track ids must be an array';
    }
    const seen = new Set<string>();
    for (const trackId of trackIds) {
        if (!selectedTimeRangeDeletionInput.isTrimmedTrackId(trackId)) {
            return 'Selected track ids must be non-empty trimmed strings';
        }
        if (seen.has(trackId)) {
            return `Duplicate track id in selected time range deletion: ${trackId}`;
        }
        seen.add(trackId);
    }
    return null;
}

function declareWriteTargets(action: DeleteTimeAction): WriteTargets {
    const { startBeat, endBeat, trackIds } = action.payload;
    if (trackIds === undefined) {
        return { movesClipsEndingAfterBeat: startBeat };
    }
    if (!Array.isArray(trackIds)) {
        return {};
    }
    // Admission judges every declared target. Filtering malformed ids here would
    // hide a frozen track or locked clip behind an id the use case rejects.
    const selectedTrackIds = new Set(trackIds);
    const tracks = getTrackStoreState()?.tracks ?? [];
    const overlappingClipIds = tracks
        .filter((track) => selectedTrackIds.has(track.id))
        .flatMap((track) =>
            track.clips.filter((clip) => clip.startBeat < endBeat && clip.endBeat > startBeat).map((clip) => clip.id)
        );
    return { trackIds, clipIds: overlappingClipIds };
}

function findSelectedReplayPlanRefusal(action: DeleteTimeAction): string | null {
    if (action.payload.trackIds !== undefined && action.payload.replayPlan !== undefined) {
        return 'Selected-track Delete Time cannot carry a global replay plan';
    }
    return null;
}

function findRefusal(action: DeleteTimeAction): string | null {
    const { startBeat, endBeat, trackIds } = action.payload;
    return (
        findBeatRangeRefusal(startBeat, endBeat) ??
        findSelectedTrackIdsRefusal(trackIds) ??
        findSelectedReplayPlanRefusal(action) ??
        findWriteProtectionRefusal(declareWriteTargets(action))
    );
}

function admitDeleteTimeForwardDispatch(action: DeleteTimeAction): string | null {
    return findSelectedReplayPlanRefusal(action) ?? findWriteProtectionRefusal(declareWriteTargets(action));
}

function materializeDeleteTimeCommandArguments(action: DeleteTimeAction): void {
    if (action.payload.trackIds !== undefined) {
        return;
    }
    materializeTimeOperationReplayPlan(action);
}

export const handleDeleteTime = createHandler<'deleteTime'>({
    // Each run captures its restore plan from the state it actually moved, so it cannot share a batch.
    batchExecution: 'singleton',
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    validateSessionEntry: isDeleteTimeSessionEntry,
    admitForwardDispatch: admitDeleteTimeForwardDispatch,
    // A range the operation rejects, or an empty selected-track list, writes nothing, so it returns silently before protection is judged.
    isNoop: (action) =>
        findBeatRangeRefusal(action.payload.startBeat, action.payload.endBeat) !== null ||
        (Array.isArray(action.payload.trackIds) && action.payload.trackIds.length === 0),
    materializeCommandArgumentsAt: 'admission',
    materializeCommandArguments: materializeDeleteTimeCommandArguments,
    // Selected-track deletes are not serialized command envelopes today: their
    // selected-range identities are not pinned for deterministic replay, so do
    // not claim a global replay plan here.
    validateMaterializedCommandArguments: (payload) => isMaterializedTimeOperationPayload('deleteTime', payload),
    execute: (action) => {
        const { startBeat, endBeat, trackIds, replayPlan } = action.payload;
        let result: ReturnType<typeof deleteTime> | ReturnType<typeof executeSelectedTimeRangeDeletion>;
        if (trackIds !== undefined) {
            result = executeSelectedTimeRangeDeletion({ startBeat, endBeat, trackIds });
        } else if (replayPlan === undefined) {
            result = deleteTime(startBeat, endBeat);
        } else {
            result = deleteTime(startBeat, endBeat, replayPlan);
        }
        const pending = pendingDescriptions.get(action);
        if (result.status !== 'applied') {
            // Nothing moved: recording an undo entry here would let a user "undo" a
            // no-op, landing on state identical to what they started from.
            if (pending) {
                pending.inverseAction = null;
                pending.redoAction = undefined;
            }
            return { status: 'no-write' };
        }
        if (pending) {
            pending.inverseAction = {
                type: 'restoreTimeOperationState',
                payload: { plan: toRestorePlanSnapshot(result.inversePlan) },
            };
            pending.redoAction = {
                type: 'restoreTimeOperationState',
                // Redo replays the guarded restore of the state this run produced, never
                // the forward operation itself: replaying `deleteTime` would delete a
                // second range instead of reinstating the one this run removed.
                payload: { plan: toRestorePlanSnapshot(reverseRestorePlan(result.inversePlan)) },
            };
        }
        return { status: 'written' };
    },
    describe: (action) => {
        const pending: PendingDeleteTimeDescription = {
            label: action.payload.trackIds !== undefined ? 'Delete Time Range' : 'Delete time',
            inverseAction: { type: 'restoreTimeOperationState', payload: { plan: PLACEHOLDER_PLAN } },
            redoAction: { type: 'restoreTimeOperationState', payload: { plan: PLACEHOLDER_PLAN } },
        };
        pendingDescriptions.set(action, pending);
        return pending;
    },
    undoable: true,
});
