import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type TimeOperationRestorePlanSnapshot } from '../../events/arrangementClipAppActions';
import { duplicateTimeRange } from '../../useCases/timeOperations/duplicateTimeRange';
import { reverseRestorePlan } from '../../useCases/timeOperations/reverseRestorePlan';

import { findBeatRangeRefusal } from './findTimeOperationRefusal';
import { isMaterializedTimeOperationPayload, materializeTimeOperationReplayPlan } from './timeOperationReplayPlan';
import { isDuplicateTimeRangeSessionEntry } from './validateClipEditSessionEntries';
import { admitWriteTargets, findWriteProtectionRefusal, type WriteTargets } from './writeProtection';

type RestoreTimeOperationStateAction = {
    type: 'restoreTimeOperationState';
    payload: { plan: TimeOperationRestorePlanSnapshot };
};

type PendingDuplicateTimeRangeDescription = {
    label: string;
    inverseAction: RestoreTimeOperationStateAction | null;
    redoAction: RestoreTimeOperationStateAction | undefined;
};

// Placeholder for the window between `describe()` and `execute()`: the real plan only
// exists once the operation has actually applied, and nothing reads this value before then.
const PLACEHOLDER_PLAN: TimeOperationRestorePlanSnapshot = { version: undefined };

// Keyed by action so concurrent duplications cannot cross. `execute()` mutates the very
// object `describe()` already returned to the caller, which is how `executeAppAction` —
// reading that object only after execution completes — ends up with the real plan.
const pendingDescriptions = new WeakMap<object, PendingDuplicateTimeRangeDescription>();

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

type DuplicateTimeRangeAction = Extract<AppAction, { type: 'duplicateTimeRange' }>;

function declareWriteTargets(action: DuplicateTimeRangeAction): WriteTargets {
    return { movesClipsEndingAfterBeat: action.payload.startBeat };
}

function findRefusal(action: DuplicateTimeRangeAction): string | null {
    const { startBeat, endBeat } = action.payload;
    return findBeatRangeRefusal(startBeat, endBeat) ?? findWriteProtectionRefusal(declareWriteTargets(action));
}

export const handleDuplicateTimeRange = createHandler<'duplicateTimeRange'>({
    // Each run captures its restore plan from the state it actually moved, so it cannot share a batch.
    batchExecution: 'singleton',
    validate: (action) => findRefusal(action) === null,
    validationRefusalReason: findRefusal,
    admitForwardDispatch: admitWriteTargets(declareWriteTargets),
    // A range the operation rejects writes nothing, so it returns silently before protection is judged.
    isNoop: (action) => findBeatRangeRefusal(action.payload.startBeat, action.payload.endBeat) !== null,
    validateSessionEntry: isDuplicateTimeRangeSessionEntry,
    materializeCommandArgumentsAt: 'admission',
    materializeCommandArguments: materializeTimeOperationReplayPlan,
    validateMaterializedCommandArguments: (payload) =>
        isMaterializedTimeOperationPayload('duplicateTimeRange', payload),
    execute: (action) => {
        const { startBeat, endBeat, replayPlan } = action.payload;
        let result: ReturnType<typeof duplicateTimeRange>;
        if (replayPlan === undefined) {
            result = duplicateTimeRange(startBeat, endBeat);
        } else {
            result = duplicateTimeRange(startBeat, endBeat, replayPlan);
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
                // the forward operation itself: replaying `duplicateTimeRange` would
                // duplicate the range a second time instead of reinstating the one copy.
                payload: { plan: toRestorePlanSnapshot(reverseRestorePlan(result.inversePlan)) },
            };
        }
        return { status: 'written' };
    },
    describe: (action) => {
        const pending: PendingDuplicateTimeRangeDescription = {
            label: 'Duplicate time range',
            inverseAction: { type: 'restoreTimeOperationState', payload: { plan: PLACEHOLDER_PLAN } },
            redoAction: { type: 'restoreTimeOperationState', payload: { plan: PLACEHOLDER_PLAN } },
        };
        pendingDescriptions.set(action, pending);
        return pending;
    },
    undoable: true,
});
