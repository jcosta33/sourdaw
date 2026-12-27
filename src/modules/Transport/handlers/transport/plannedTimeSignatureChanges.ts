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

import { isValidTimeSignature } from './projectTransportSettingThroughPriorBatchActions';

type AddAction = Extract<AppAction, { type: 'addTimeSignatureChange' }>;
type RemoveAction = Extract<AppAction, { type: 'removeTimeSignatureChange' }>;

function readLiveChanges(): readonly TimeSignatureChange[] {
    return getTimeSignatureChanges();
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
    if (action.type === 'setTimeSignature') {
        if (!isValidTimeSignature(action.payload.numerator, action.payload.denominator)) {
            return changes;
        }
        if (findTimeSignatureChangeAt(changes, 0) === undefined) {
            return changes;
        }
        return addTimeSignatureChangeTo(changes, 0, action.payload.numerator, action.payload.denominator);
    }
    return changes;
}

/** The change list this action finds: the live list as the earlier actions of its batch leave it. */
export function readPlannedTimeSignatureChanges(context?: HandlerValidationContext): readonly TimeSignatureChange[] {
    const earlier = context?.actions.slice(0, context.actionIndex) ?? [];
    return earlier.reduce(projectThroughAction, readLiveChanges());
}

/** The meter the project opens with, as the earlier actions of the batch leave it. */
function readPlannedInitialMeter(context?: HandlerValidationContext): { numerator: number; denominator: number } {
    const live = getTransportState();
    let meter = { numerator: live?.timeSignatureNumerator ?? 4, denominator: live?.timeSignatureDenominator ?? 4 };
    for (const action of context?.actions.slice(0, context.actionIndex) ?? []) {
        if (action.type === 'setTimeSignature') {
            meter = { numerator: action.payload.numerator, denominator: action.payload.denominator };
        }
    }
    return meter;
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
    if (!TIME_SIGNATURE_DENOMINATORS.some((allowed) => allowed === denominator)) {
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
