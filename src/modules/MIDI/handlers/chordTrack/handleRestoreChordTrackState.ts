import { createHandler } from '#/utils/createHandler';
import {
    type AppAction,
    type HandlerDescribeResult,
    type HandlerSessionActionEntry,
    type HandlerValidationContext,
} from '#/utils/handlerContract';
import { jsonValuesEqual } from '#/utils/jsonSemanticEquality';

import { chordTrackStore, isChordTrackState, type ChordTrackState } from '../../stores/chordTrackStore';
import { cloneChordTrackState } from '../../transformers/cloneChordTrackState';
import { findChordEventArgumentRefusal } from '../../transformers/findChordEventArgumentRefusal';
import { type ChordMutationAction, isChordTrackEditAction } from '../../transformers/isChordTrackEditAction';
import { projectChordTrackAction } from '../../transformers/projectChordTrackAction';
import { moveChordEvent } from '../../useCases/chordTrack/moveChordEvent';
import { projectChordTrackThroughActions } from '../../useCases/chordTrack/projectChordTrackState';
import { updateChordEvent } from '../../useCases/chordTrack/updateChordEvent';

function projectLiveState(state: ChordTrackState, context?: HandlerValidationContext): ChordTrackState {
    return context ? projectChordTrackThroughActions(state, context.actions.slice(0, context.actionIndex)) : state;
}

export function describeChordTrackMutation(
    action: ChordMutationAction,
    label: string,
    context?: HandlerValidationContext
): HandlerDescribeResult {
    const live = chordTrackStore.value;
    if (!live) {
        return { label, inverseAction: null };
    }
    const before = projectLiveState(live, context);
    const expected = projectChordTrackAction(before, action);
    return {
        label,
        inverseAction: {
            type: 'restoreChordTrackState',
            payload: { expected, replacement: cloneChordTrackState(before) },
        },
        // Redo is the inverse pair swapped, so it refuses once the track changed since the undo.
        redoAction: {
            type: 'restoreChordTrackState',
            payload: { expected: cloneChordTrackState(before), replacement: cloneChordTrackState(expected) },
        },
    };
}

export function isChordTrackMutationNoop(action: ChordMutationAction): boolean {
    const state = chordTrackStore.value;
    return !state || jsonValuesEqual(state, projectChordTrackAction(state, action));
}

/** Why a chord-track edit cannot be admitted into its batch, or null when it can. */
export function findChordTrackRefusal(action: ChordMutationAction, context: HandlerValidationContext): string | null {
    const live = chordTrackStore.value;
    if (!live) {
        return 'The project has no chord track';
    }
    if (action.type !== 'addChordEvent') {
        return null;
    }
    const argumentRefusal = findChordEventArgumentRefusal(action.payload);
    if (argumentRefusal !== null) {
        return argumentRefusal;
    }
    const state = projectLiveState(live, context);
    if (action.payload.eventId !== undefined && state.events.some((event) => event.id === action.payload.eventId)) {
        return `Chord event "${action.payload.eventId}" already exists`;
    }
    return null;
}

function findRestoreConflict(
    action: Extract<AppAction, { type: 'restoreChordTrackState' }>,
    context?: HandlerValidationContext
): string | null {
    const live = chordTrackStore.value;
    if (!live) {
        return 'The project has no chord track';
    }
    if (!jsonValuesEqual(projectLiveState(live, context), action.payload.expected)) {
        return 'The chord track changed after the edit this restores';
    }
    return null;
}

/**
 * A saved chord-track edit is replayable only when its undo restores the track the edit read, guarded by
 * exactly the track the edit wrote, and its redo is that same pair swapped: the stored result must be what
 * the action yields for the stored source, so a stale or tampered entry is dropped, and an undo or redo over
 * a chord edited since refuses at execution.
 */
export function isChordTrackSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (inverseAction?.type !== 'restoreChordTrackState' || redoAction?.type !== 'restoreChordTrackState') {
        return false;
    }
    if (!isChordTrackEditAction(action)) {
        return false;
    }
    if (!isChordTrackRestorePayload(inverseAction.payload) || !isChordTrackRestorePayload(redoAction.payload)) {
        return false;
    }
    if (action.type === 'addChordEvent' && !action.payload.eventId) {
        return false;
    }
    const inverse = inverseAction.payload;
    const redo = redoAction.payload;
    const isSwappedPair =
        jsonValuesEqual(redo.expected, inverse.replacement) && jsonValuesEqual(redo.replacement, inverse.expected);
    return (
        isSwappedPair &&
        jsonValuesEqual(projectChordTrackAction(cloneChordTrackState(inverse.replacement), action), inverse.expected)
    );
}

export const handleMoveChordEvent = createHandler<'moveChordEvent'>({
    execute: (action) => moveChordEvent(action.payload.eventId, action.payload.beat),
    describe: (action, context) => describeChordTrackMutation(action, 'Move chord event', context),
    validate: (action, context) => findChordTrackRefusal(action, context) === null,
    validationRefusalReason: findChordTrackRefusal,
    isNoop: isChordTrackMutationNoop,
    validateSessionEntry: isChordTrackSessionEntry,
    undoable: true,
});

export const handleUpdateChordEvent = createHandler<'updateChordEvent'>({
    execute: (action) => updateChordEvent(action.payload.eventId, action.payload),
    describe: (action, context) => describeChordTrackMutation(action, 'Update chord event', context),
    validate: (action, context) => findChordTrackRefusal(action, context) === null,
    validationRefusalReason: findChordTrackRefusal,
    isNoop: isChordTrackMutationNoop,
    validateSessionEntry: isChordTrackSessionEntry,
    undoable: true,
});

function isChordTrackRestorePayload(payload: unknown): boolean {
    return (
        typeof payload === 'object' &&
        payload !== null &&
        'expected' in payload &&
        'replacement' in payload &&
        isChordTrackState(payload.expected) &&
        isChordTrackState(payload.replacement)
    );
}

export const handleRestoreChordTrackState = createHandler<'restoreChordTrackState'>({
    execute: (action) => {
        if (findRestoreConflict(action) !== null) {
            return { status: 'conflict' };
        }
        chordTrackStore.set(cloneChordTrackState(action.payload.replacement));
        return { status: 'written' };
    },
    validate: (action, context) => findRestoreConflict(action, context) === null,
    validationRefusalReason: findRestoreConflict,
    // Every restore names the state it expects, so it may be replayed as compensation only while that state holds.
    canReapplyAfterDivergence: (action, context) => findRestoreConflict(action, context) === null,
    // An undo refuses rather than overwrite a chord edit made since: the restore names the state it expects.
    canReportConflict: true,
    validateSessionActionArguments: isChordTrackRestorePayload,
    describe: (action) => ({
        label: 'Restore chord track state',
        inverseAction: {
            type: 'restoreChordTrackState',
            payload: { expected: action.payload.replacement, replacement: action.payload.expected },
        },
    }),
    undoable: true,
});
