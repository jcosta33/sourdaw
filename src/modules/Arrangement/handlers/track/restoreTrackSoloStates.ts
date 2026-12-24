import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { restoreTrackSoloStates } from '../../useCases/toggleTrackState/restoreTrackSoloStates';
import { getPlannedTrackState } from '../getPlannedTrackState';

import { isRestoreTrackSoloStatesPayload } from './isTrackSoloStatesSessionEntry';
import { toSoloStateExecutionResult } from './toSoloStateExecutionResult';

type TrackSoloState = { trackId: string; soloed: boolean };

function statesMatch(states: readonly TrackSoloState[]): boolean {
    const tracks = getTrackStoreState()?.tracks;
    return Boolean(
        tracks &&
        states.length > 0 &&
        new Set(states.map((state) => state.trackId)).size === states.length &&
        states.every((state) => tracks.find((track) => track.id === state.trackId)?.soloed === state.soloed)
    );
}

function haveSameTrackIds(left: readonly TrackSoloState[], right: readonly TrackSoloState[]): boolean {
    const leftIds = new Set(left.map((state) => state.trackId));
    const rightIds = new Set(right.map((state) => state.trackId));
    if (leftIds.size !== left.length || rightIds.size !== right.length || leftIds.size !== rightIds.size) {
        return false;
    }
    return [...leftIds].every((trackId) => rightIds.has(trackId));
}

function plannedStatesMatch(states: readonly TrackSoloState[], context: HandlerValidationContext): boolean {
    return (
        states.length > 0 &&
        new Set(states.map((state) => state.trackId)).size === states.length &&
        states.every((state) => getPlannedTrackState(context, state.trackId)?.soloed === state.soloed)
    );
}

function isValidRestore(
    expected: readonly TrackSoloState[],
    replacement: readonly TrackSoloState[],
    context: HandlerValidationContext
): boolean {
    return haveSameTrackIds(expected, replacement) && plannedStatesMatch(expected, context);
}

export const handleRestoreTrackSoloStates = createHandler<'restoreTrackSoloStates'>({
    // Every restore guards all named tracks against divergence before writing. Proven by
    // the `canReportConflict` registry honesty spec; undo/redo step-over (#2881/#2878) relies on it.
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expected.length > 0 &&
        action.payload.expected.every((state) => state.trackId.length > 0) &&
        haveSameTrackIds(action.payload.expected, action.payload.replacement),
    validate: (action, context) => isValidRestore(action.payload.expected, action.payload.replacement, context),
    validationRefusalReason: (action, context) =>
        isValidRestore(action.payload.expected, action.payload.replacement, context)
            ? null
            : 'Track solo states changed after the edit this restores',
    execute: (action) => {
        if (
            !haveSameTrackIds(action.payload.expected, action.payload.replacement) ||
            !statesMatch(action.payload.expected)
        ) {
            return { status: 'conflict' };
        }
        return toSoloStateExecutionResult(
            restoreTrackSoloStates({ states: action.payload.replacement, deferRuntimeEffect: true })
        );
    },
    describe: () => ({ label: 'Restore track solo states', inverseAction: null }),
    isNoop: (action) =>
        haveSameTrackIds(action.payload.expected, action.payload.replacement) &&
        statesMatch(action.payload.replacement),
    validateSessionActionArguments: isRestoreTrackSoloStatesPayload,
    undoable: false,
});
