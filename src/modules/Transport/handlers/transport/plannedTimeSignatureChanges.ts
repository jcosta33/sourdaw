import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { BEAT_EPSILON } from '../../models/TempoMap';
import {
    addTimeSignatureChangeTo,
    findTimeSignatureChangeAt,
    MAX_TIME_SIGNATURE_NUMERATOR,
    MIN_TIME_SIGNATURE_NUMERATOR,
    removeTimeSignatureChangeFrom,
    TIME_SIGNATURE_DENOMINATORS,
} from '../../models/TimeSignatureChangeEdits';
import { getBarAtBeat, getTimeSignatureAtBeat, type TimeSignatureChange } from '../../models/TimeSignatureMap';
import { getTimeSignatureChanges } from '../../useCases/timeSignatureChanges/getTimeSignatureChanges';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

type AddAction = Extract<AppAction, { type: 'addTimeSignatureChange' }>;
type RemoveAction = Extract<AppAction, { type: 'removeTimeSignatureChange' }>;
type SetAction = Extract<AppAction, { type: 'setTimeSignature' }>;
type TimeSignatureMeter = { numerator: number; denominator: number };
type PlannedTimeSignatureState = {
    meter: TimeSignatureMeter;
    changes: readonly TimeSignatureChange[];
};

const VALID_TIME_SIGNATURE_DENOMINATORS = new Set([2, 4, 8, 16]);

export function isValidTimeSignature(numerator: number, denominator: number): boolean {
    return (
        Number.isInteger(numerator) &&
        numerator >= 1 &&
        numerator <= 32 &&
        VALID_TIME_SIGNATURE_DENOMINATORS.has(denominator)
    );
}

function readLiveChanges(): readonly TimeSignatureChange[] {
    return getTimeSignatureChanges();
}

export function createPlannedTimeSignatureState(live: TimeSignatureMeter): PlannedTimeSignatureState {
    return { meter: live, changes: readLiveChanges() };
}

function projectThroughAction(
    changes: readonly TimeSignatureChange[],
    action: AppAction
): readonly TimeSignatureChange[] {
    if (action.type === 'addTimeSignatureChange') {
        const { beat, numerator, denominator } = action.payload;
        return addTimeSignatureChangeTo(changes, beat, numerator, denominator);
    }
    if (action.type === 'removeTimeSignatureChange') {
        return removeTimeSignatureChangeFrom(changes, action.payload.beat);
    }
    if (action.type === 'restoreTimeSignatureChanges') {
        return action.payload.replacement;
    }
    return changes;
}

function matchesExpectedMeter(
    current: TimeSignatureMeter,
    payload: { expectedNumerator?: number; expectedDenominator?: number }
): boolean {
    return (
        (payload.expectedNumerator === undefined || current.numerator === payload.expectedNumerator) &&
        (payload.expectedDenominator === undefined || current.denominator === payload.expectedDenominator)
    );
}

function applySetTimeSignatureToProjection(
    projected: PlannedTimeSignatureState,
    action: SetAction
): PlannedTimeSignatureState {
    const { numerator, denominator } = action.payload;
    if (!isValidTimeSignature(numerator, denominator)) {
        return projected;
    }
    const effective = getTimeSignatureAtBeat(
        projected.changes,
        0,
        projected.meter.numerator,
        projected.meter.denominator
    );
    if (!matchesExpectedMeter(effective, action.payload)) {
        return projected;
    }
    if (effective.numerator === numerator && effective.denominator === denominator) {
        return projected;
    }
    let changes = projected.changes;
    if (findTimeSignatureChangeAt(changes, 0) !== undefined) {
        changes = addTimeSignatureChangeTo(changes, 0, numerator, denominator);
    }
    return { meter: { numerator, denominator }, changes };
}

export function applyTimeSignatureActionToProjection(
    projected: PlannedTimeSignatureState,
    action: AppAction
): PlannedTimeSignatureState {
    if (action.type === 'setTimeSignature') {
        return applySetTimeSignatureToProjection(projected, action);
    }
    return { meter: projected.meter, changes: projectThroughAction(projected.changes, action) };
}

function readLiveMeter(): TimeSignatureMeter {
    const live = getTransportState();
    return {
        numerator: live?.timeSignatureNumerator ?? 4,
        denominator: live?.timeSignatureDenominator ?? 4,
    };
}

/**
 * Projects the base meter and map through the earlier actions of one batch.
 * setTimeSignature writes only when its payload differs from the effective
 * starting meter; a no-op must leave both the base and the beat-0 change alone.
 */
function readPlannedTimeSignatureState(
    live: TimeSignatureMeter,
    context: HandlerValidationContext | undefined
): PlannedTimeSignatureState {
    return (context?.actions.slice(0, context.actionIndex) ?? []).reduce(
        applyTimeSignatureActionToProjection,
        createPlannedTimeSignatureState(live)
    );
}

export function projectTimeSignatureThroughPriorBatchActions(
    live: TimeSignatureMeter,
    context: HandlerValidationContext | undefined
): TimeSignatureMeter {
    return readPlannedTimeSignatureState(live, context).meter;
}

/** The change list this action finds: the live list as the earlier actions of its batch leave it. */
export function readPlannedTimeSignatureChanges(context?: HandlerValidationContext): readonly TimeSignatureChange[] {
    return readPlannedTimeSignatureState(readLiveMeter(), context).changes;
}

/** The meter the project opens with, as the earlier actions of the batch leave it. */
function readPlannedInitialMeter(context?: HandlerValidationContext): TimeSignatureMeter {
    return readPlannedTimeSignatureState(readLiveMeter(), context).meter;
}

export function projectAddedChanges(
    action: AddAction,
    context?: HandlerValidationContext
): readonly TimeSignatureChange[] {
    return projectThroughAction(readPlannedTimeSignatureChanges(context), action);
}

export function projectRemovedChanges(
    action: RemoveAction,
    context?: HandlerValidationContext
): readonly TimeSignatureChange[] {
    return projectThroughAction(readPlannedTimeSignatureChanges(context), action);
}

export function findAddRefusal(action: AddAction, context?: HandlerValidationContext): string | null {
    const { beat, numerator, denominator } = action.payload;
    if (
        !Number.isInteger(numerator) ||
        numerator < MIN_TIME_SIGNATURE_NUMERATOR ||
        numerator > MAX_TIME_SIGNATURE_NUMERATOR
    ) {
        return `The numerator must be a whole number from ${String(MIN_TIME_SIGNATURE_NUMERATOR)} through ${String(MAX_TIME_SIGNATURE_NUMERATOR)} (got ${String(numerator)})`;
    }
    if (!(TIME_SIGNATURE_DENOMINATORS as readonly number[]).includes(denominator)) {
        return `The denominator must be one of ${TIME_SIGNATURE_DENOMINATORS.join(', ')} (got ${String(denominator)})`;
    }
    if (!Number.isFinite(beat) || beat < 0) {
        return `A meter change needs a finite beat from 0 on (got ${String(beat)})`;
    }
    if (beat <= BEAT_EPSILON) {
        return 'The meter at the start of the project is the project time signature; change it with setTimeSignature';
    }
    const changes = readPlannedTimeSignatureChanges(context);
    const initial = readPlannedInitialMeter(context);
    if (!getBarAtBeat(changes, beat, initial.numerator, initial.denominator).opensBar) {
        return `Beat ${String(beat)} is not the start of a bar, so a meter change cannot start there`;
    }
    const inForce = getTimeSignatureAtBeat(changes, beat, initial.numerator, initial.denominator);
    if (inForce.numerator === numerator && inForce.denominator === denominator) {
        return `The meter in force at beat ${String(beat)} is already ${String(numerator)}/${String(denominator)}`;
    }
    return null;
}

export function findRemoveRefusal(action: RemoveAction, context?: HandlerValidationContext): string | null {
    const { beat } = action.payload;
    if (!Number.isFinite(beat) || beat < 0) {
        return `A meter change sits at a finite beat from 0 on (got ${String(beat)})`;
    }
    if (findTimeSignatureChangeAt(readPlannedTimeSignatureChanges(context), beat) !== undefined) {
        return null;
    }
    return beat <= BEAT_EPSILON
        ? 'The meter at the start of the project is the project time signature, not a change, so it cannot be removed'
        : `There is no meter change at beat ${String(beat)} to remove`;
}
