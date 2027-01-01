import { createHandler } from '#/utils/createHandler';
import { type AppAction, type HandlerSessionActionEntry, type HandlerValidationContext } from '#/utils/handlerContract';

import { takeLaneStore } from '../../stores/takeLaneStore';
import { compRegionInterval } from '../../useCases/comping/compRegionInterval';
import { takeLaneSelection } from '../../useCases/comping/takeLaneSelection';

type SelectTakeAction = Extract<AppAction, { type: 'selectTake' }>;
type SelectTakeSessionPayloads = {
    readonly action: SelectTakeAction['payload'];
    readonly inverse: SelectTakeAction['payload'];
    readonly redo: SelectTakeAction['payload'];
};

function resolveSelection(action: SelectTakeAction, context?: HandlerValidationContext) {
    const state = takeLaneStore.value;
    if (!state) {
        return null;
    }
    const projected = context
        ? compRegionInterval.projectTakeLaneStateThroughMaterializedActionPrefix(state, context)
        : state;
    return projected ? takeLaneSelection.resolve(projected, action) : null;
}

function isSelectTakeAction(action: AppAction | null | undefined): action is SelectTakeAction {
    return action?.type === 'selectTake';
}

function sameSelectedTakeIds(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const rightIds = new Set(right);
    return left.every((takeId) => rightIds.has(takeId));
}

function selectionMatchesTarget(
    selection: NonNullable<ReturnType<typeof resolveSelection>>,
    action: SelectTakeAction
): boolean {
    if (action.payload.selectedTakeIds === undefined) {
        return selection.selectedTakeId === action.payload.takeId;
    }
    return sameSelectedTakeIds(takeLaneSelection.selectedTakeIds(selection.lane), action.payload.selectedTakeIds);
}

function hasValidReplayTakeSets(
    action: SelectTakeAction['payload'],
    inverse: SelectTakeAction['payload'],
    redo: SelectTakeAction['payload']
): boolean {
    return (
        takeLaneSelection.hasValidReplayTakeSet(action) &&
        takeLaneSelection.hasValidReplayTakeSet(inverse) &&
        takeLaneSelection.hasValidReplayTakeSet(redo)
    );
}

function readSelectTakeSessionPayloads(entry: HandlerSessionActionEntry): SelectTakeSessionPayloads | null {
    if (
        !isSelectTakeAction(entry.action) ||
        !isSelectTakeAction(entry.inverseAction) ||
        !isSelectTakeAction(entry.redoAction)
    ) {
        return null;
    }
    if (
        entry.action.payload.takeId === null ||
        entry.inverseAction.payload.expectedLaneId === undefined ||
        entry.redoAction.payload.expectedLaneId === undefined
    ) {
        return null;
    }
    return {
        action: entry.action.payload,
        inverse: entry.inverseAction.payload,
        redo: entry.redoAction.payload,
    };
}

function isSelectTakeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const payloads = readSelectTakeSessionPayloads(entry);
    if (payloads === null) {
        return false;
    }
    const { action, inverse, redo } = payloads;
    if (!hasValidReplayTakeSets(action, inverse, redo)) {
        return false;
    }
    const forwardIds = takeLaneSelection.targetSelectedTakeIds(action);
    const inverseIds = takeLaneSelection.targetSelectedTakeIds(inverse);
    const redoIds = takeLaneSelection.targetSelectedTakeIds(redo);
    return (
        inverse.trackId === action.trackId &&
        redo.trackId === action.trackId &&
        inverse.expectedLaneId === redo.expectedLaneId &&
        (action.expectedLaneId === undefined || action.expectedLaneId === inverse.expectedLaneId) &&
        inverse.expectedSelectedTakeId === action.takeId &&
        redo.takeId === action.takeId &&
        sameSelectedTakeIds(redoIds, forwardIds) &&
        redo.expectedSelectedTakeId === inverse.takeId &&
        (action.expectedSelectedTakeId === undefined || action.expectedSelectedTakeId === inverse.takeId) &&
        !sameSelectedTakeIds(forwardIds, inverseIds)
    );
}

export const handleSelectTake = createHandler<'selectTake'>({
    // Conflicts when the lane's live selection no longer matches
    // `expectedSelectedTakeId`, or the lane or take vanished. Proven by the
    // `canReportConflict` registry honesty spec; undo step-over (#2881)
    // relies on it.
    canReportConflict: true,
    validate: (action, context) => resolveSelection(action, context) !== null,
    execute: (action) => {
        const state = takeLaneStore.value;
        const selected = state ? takeLaneSelection.apply(state, action) : null;
        if (!selected) {
            return { status: 'conflict' };
        }
        takeLaneStore.set(selected);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const selection = resolveSelection(action);
        return selection !== null && selectionMatchesTarget(selection, action);
    },
    describe: (action, context) => {
        const selection = resolveSelection(action, context);
        if (!selection) {
            return { label: 'Select take', inverseAction: null };
        }
        if (selectionMatchesTarget(selection, action)) {
            return { label: 'Select take', inverseAction: null };
        }
        const previousTakeIds = takeLaneSelection.selectedTakeIds(selection.lane);
        const previousTakeId = previousTakeIds[0] ?? null;
        const targetTakeIds = takeLaneSelection.targetSelectedTakeIds(action.payload);
        const inversePayload: SelectTakeAction['payload'] = {
            trackId: action.payload.trackId,
            takeId: previousTakeId,
            expectedLaneId: selection.lane.id,
            expectedSelectedTakeId: action.payload.takeId,
        };
        if (previousTakeIds.length > 1) {
            inversePayload.selectedTakeIds = previousTakeIds;
        }
        // Redo runs against the post-undo state, whose selection is exactly
        // the pre-execution selection read here.
        const redoPayload: SelectTakeAction['payload'] = {
            trackId: action.payload.trackId,
            takeId: action.payload.takeId,
            expectedLaneId: selection.lane.id,
            expectedSelectedTakeId: previousTakeId,
        };
        if (targetTakeIds.length > 1) {
            redoPayload.selectedTakeIds = targetTakeIds;
        }
        return {
            label: 'Select take',
            inverseAction: { type: 'selectTake', payload: inversePayload },
            redoAction: { type: 'selectTake', payload: redoPayload },
        };
    },
    validateSessionEntry: isSelectTakeSessionEntry,
    undoable: true,
});
