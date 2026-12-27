import { createHandler } from '#/utils/createHandler';

import { getTimeSignatureAtBeat } from '../../models/TimeSignatureMap';
import { setTimeSignature } from '../../useCases/setTimeSignature';
import { getTimeSignatureChanges } from '../../useCases/timeSignatureChanges/getTimeSignatureChanges';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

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
        const current = readEffectiveStartingTimeSignature();
        if (!current) {
            return false;
        }
        const projected = projectTimeSignatureThroughPriorBatchActions(current, context);
        return matchesExpectedTimeSignature(projected, action.payload);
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
        const current = readEffectiveStartingTimeSignature();
        if (!current || !isValidTimeSignature(action.payload.numerator, action.payload.denominator)) {
            return { label, inverseAction: null };
        }
        const previous = projectTimeSignatureThroughPriorBatchActions(current, context);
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
});
