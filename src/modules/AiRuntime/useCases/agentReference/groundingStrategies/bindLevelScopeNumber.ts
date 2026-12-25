import { findConnectorBoundNumber } from './findConnectorBoundNumber';
import { isNonLevelPercentFigure } from './isNonLevelPercentFigure';
import { isReferenceModifyingPercent } from './isReferenceModifyingPercent';
import { type PromptNumber } from './levelFigureWords';
import { LEVEL_UNIT_SOURCE, SIGNED_LEVEL_BOUND_SOURCE } from './levelWordedNumberPatterns';

function findDirectionBoundNumber(maskedScope: string, numbers: readonly PromptNumber[]): PromptNumber | null {
    return numbers.find((number) => /^\s*(?:left|right)\b/iu.test(maskedScope.slice(number.end))) ?? null;
}

const BETWEEN_LOWER_BEFORE_PATTERN = /\bbetween\s+(?:minus\s+|[+-])?$/iu;
const BETWEEN_LOWER_AFTER_PATTERN = new RegExp(String.raw`^\s*(?:${LEVEL_UNIT_SOURCE})?\s+and\s+`, 'iu');
const BETWEEN_UPPER_BEFORE_PATTERN = new RegExp(
    String.raw`\bbetween\s+${SIGNED_LEVEL_BOUND_SOURCE}\s+and\s+(?:minus\s+|[+-])?$`,
    'iu'
);

function isBetweenRangeBound(maskedScope: string, number: PromptNumber): boolean {
    const before = maskedScope.slice(0, number.index);
    const after = maskedScope.slice(number.end);
    const isLowerBound = BETWEEN_LOWER_BEFORE_PATTERN.test(before) && BETWEEN_LOWER_AFTER_PATTERN.test(after);
    const isUpperBound = BETWEEN_UPPER_BEFORE_PATTERN.test(before);
    return isLowerBound || isUpperBound;
}

/**
 * Selects the prompt numbers that may bind to a number rule without keywords or a named connector.
 *
 * - For `direction: 'pan'`, direction-bound figures (`20% right`) win over connector-bound figures
 *   so `"pan Vocals 20% right after lowering it to 60%"` binds `20%` rather than `60%`.
 * - For `levelForm: 'linear'`, non-level percent figures (`60% width`, `60% wet`, `25% through`,
 *   `20% right`) and `between X and Y` range lower bounds are excluded before both connector binding
 *   and sole-number fallback, and landing hedges between `to`/`at` and the number are allowed
 *   (`"lower Vocals volume 80% to about 60%"`).
 * - When `levelForm: 'linear'` excludes every figure and none merely modifies a masked project
 *   reference (`"100% wet Reverb"`) or opens a `between X and Y` range, returns
 *   `refuseAllNonLevel: true` so `"set Vocals volume to 50% wet"` refuses rather than falling
 *   through to an empty expected list.
 */
export function bindLevelScopeNumber(input: {
    direction?: string;
    levelForm?: string;
    maskedScope: string;
    numbers: readonly PromptNumber[];
}): { boundNumber: PromptNumber | null; remainingNumbers: readonly PromptNumber[]; refuseAllNonLevel?: boolean } {
    const isLinear = input.levelForm === 'linear';
    let remainingNumbers: readonly PromptNumber[] = input.numbers;
    if (isLinear) {
        remainingNumbers = input.numbers.filter(
            (number) =>
                !isNonLevelPercentFigure(input.maskedScope, number) && !isBetweenRangeBound(input.maskedScope, number)
        );
    }
    if (remainingNumbers.length === 0) {
        const allAllowedExcluded =
            input.numbers.length > 0 &&
            input.numbers.every(
                (number) =>
                    isReferenceModifyingPercent(input.maskedScope, number) ||
                    isBetweenRangeBound(input.maskedScope, number)
            );
        return {
            boundNumber: null,
            remainingNumbers,
            refuseAllNonLevel: isLinear && input.numbers.length > 0 && !allAllowedExcluded,
        };
    }
    if (input.direction === 'pan') {
        const boundNumber =
            findDirectionBoundNumber(input.maskedScope, remainingNumbers) ??
            findConnectorBoundNumber(input.maskedScope, remainingNumbers);
        return { boundNumber, remainingNumbers };
    }
    const boundNumber =
        findConnectorBoundNumber(input.maskedScope, remainingNumbers, {
            allowLandingHedges: isLinear,
            excludeNonLevelPercents: isLinear,
        }) ?? findDirectionBoundNumber(input.maskedScope, remainingNumbers);
    return { boundNumber, remainingNumbers };
}
