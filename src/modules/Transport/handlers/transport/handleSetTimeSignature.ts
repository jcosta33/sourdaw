import { createHandler } from '#/utils/createHandler';

import { setTimeSignature } from '../../useCases/setTimeSignature';
import { getTransportState } from '../../useCases/transportQueries/getTransportState';

import { projectTimeSignatureThroughPriorBatchActions } from './projectTransportSettingThroughPriorBatchActions';

function matchesExpectedTimeSignature(
    current: { numerator: number; denominator: number } | null,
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
        if (action.payload.expectedNumerator === undefined && action.payload.expectedDenominator === undefined) {
            return true;
        }
        const state = getTransportState();
        if (!state) {
            return false;
        }
        const projected = projectTimeSignatureThroughPriorBatchActions(
            { numerator: state.timeSignatureNumerator, denominator: state.timeSignatureDenominator },
            context
        );
        return matchesExpectedTimeSignature(projected, action.payload);
    },
    execute: (action) => {
        const state = getTransportState();
        const current = state
            ? { numerator: state.timeSignatureNumerator, denominator: state.timeSignatureDenominator }
            : null;
        if (!matchesExpectedTimeSignature(current, action.payload)) {
            return { status: 'conflict' };
        }
        setTimeSignature(action.payload.numerator, action.payload.denominator);
        return { status: 'written' };
    },
    isNoop: (action) => {
        const state = getTransportState();
        const current = state
            ? { numerator: state.timeSignatureNumerator, denominator: state.timeSignatureDenominator }
            : null;
        if (!matchesExpectedTimeSignature(current, action.payload)) {
            return false;
        }
        return (
            state?.timeSignatureNumerator === action.payload.numerator &&
            state.timeSignatureDenominator === action.payload.denominator
        );
    },
    describe: (action, context) => {
        const state = getTransportState();
        const previous = state
            ? projectTimeSignatureThroughPriorBatchActions(
                  { numerator: state.timeSignatureNumerator, denominator: state.timeSignatureDenominator },
                  context
              )
            : null;
        return {
            label: `Set time signature ${action.payload.numerator}/${action.payload.denominator}`,
            inverseAction: previous
                ? {
                      type: 'setTimeSignature',
                      payload: {
                          numerator: previous.numerator,
                          denominator: previous.denominator,
                          expectedNumerator: action.payload.numerator,
                          expectedDenominator: action.payload.denominator,
                      },
                  }
                : null,
            redoAction: previous
                ? {
                      type: 'setTimeSignature',
                      payload: {
                          numerator: action.payload.numerator,
                          denominator: action.payload.denominator,
                          expectedNumerator: previous.numerator,
                          expectedDenominator: previous.denominator,
                      },
                  }
                : undefined,
        };
    },
    undoable: true,
});
