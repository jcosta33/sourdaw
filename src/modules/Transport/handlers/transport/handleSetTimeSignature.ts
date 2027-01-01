import { createHandler } from '#/utils/createHandler';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { getTimeSignatureAtBeat } from '../../models/TimeSignatureMap';
import { setTimeSignature } from '../../useCases/setTimeSignature';
import { getTimeSignatureChanges } from '../../useCases/timeSignatureChanges/getTimeSignatureChanges';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { isSetTimeSignatureSessionEntry } from './isTransportSettingSessionEntry';
import { readPlannedTimeSignatureChanges } from './plannedTimeSignatureChanges';
import {
    isValidTimeSignature,
    projectTimeSignatureThroughPriorBatchActions,
} from './projectTransportSettingThroughPriorBatchActions';

type TimeSignature = { numerator: number; denominator: number };

function readEffectiveStartingTimeSignature(): TimeSignature | null {
    const state = getTransportState();
    if (!state) {
        return null;
    }
    return getTimeSignatureAtBeat(
        getTimeSignatureChanges(),
        0,
        state.timeSignatureNumerator,
        state.timeSignatureDenominator
    );
}

function readProjectedEffectiveStartingTimeSignature(context?: HandlerValidationContext): TimeSignature | null {
    const state = getTransportState();
    if (!state) {
        return null;
    }
    const base = projectTimeSignatureThroughPriorBatchActions(
        { numerator: state.timeSignatureNumerator, denominator: state.timeSignatureDenominator },
        context
    );
    return getTimeSignatureAtBeat(readPlannedTimeSignatureChanges(context), 0, base.numerator, base.denominator);
}

function matchesExpectedTimeSignature(
    current: TimeSignature | null,
    payload: { expectedNumerator?: number; expectedDenominator?: number }
): boolean {
    if (payload.expectedNumerator !== undefined && current?.numerator !== payload.expectedNumerator) {
        return false;
    }
    if (payload.expectedDenominator !== undefined && current?.denominator !== payload.expectedDenominator) {
        return false;
    }
    return true;
}

export const handleSetTimeSignature = createHandler<'setTimeSignature'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) =>
        action.payload.expectedNumerator !== undefined && action.payload.expectedDenominator !== undefined,
    validate: (action, context) => {
        if (!isValidTimeSignature(action.payload.numerator, action.payload.denominator)) {
            return false;
        }
        if (action.payload.expectedNumerator === undefined && action.payload.expectedDenominator === undefined) {
            return true;
        }
        const current = readProjectedEffectiveStartingTimeSignature(context);
        if (!current) {
            return false;
        }
        return matchesExpectedTimeSignature(current, action.payload);
    },
    execute: (action) => {
        const current = readEffectiveStartingTimeSignature();
        if (!matchesExpectedTimeSignature(current, action.payload)) {
            return { status: 'conflict' };
        }
        if (!current) {
            return { status: 'no-write' };
        }
        if (!isValidTimeSignature(action.payload.numerator, action.payload.denominator)) {
            return { status: 'conflict' };
        }
        setTimeSignature(action.payload.numerator, action.payload.denominator);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const current = readEffectiveStartingTimeSignature();
        if (!matchesExpectedTimeSignature(current, action.payload)) {
            return false;
        }
        return current?.numerator === action.payload.numerator && current.denominator === action.payload.denominator;
    },
    describe: (action, context) => {
        const label = `Set time signature ${action.payload.numerator}/${action.payload.denominator}`;
        const previous = readProjectedEffectiveStartingTimeSignature(context);
        if (!previous || !isValidTimeSignature(action.payload.numerator, action.payload.denominator)) {
            return { label, inverseAction: null };
        }
        return {
            label,
            inverseAction: {
                type: 'setTimeSignature',
                payload: {
                    numerator: previous.numerator,
                    denominator: previous.denominator,
                    expectedNumerator: action.payload.numerator,
                    expectedDenominator: action.payload.denominator,
                },
            },
            redoAction: {
                type: 'setTimeSignature',
                payload: {
                    numerator: action.payload.numerator,
                    denominator: action.payload.denominator,
                    expectedNumerator: previous.numerator,
                    expectedDenominator: previous.denominator,
                },
            },
        };
    },
    undoable: true,
    validateSessionEntry: isSetTimeSignatureSessionEntry,
});
