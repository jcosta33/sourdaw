import { findConnectorBoundNumber } from './findConnectorBoundNumber';
import { isNonLevelPercentFigure } from './isNonLevelPercentFigure';
import { type PromptNumber } from './levelFigureWords';

function findDirectionBoundNumber(maskedScope: string, numbers: readonly PromptNumber[]): PromptNumber | null {
    return numbers.find((number) => /^\s*(?:left|right)\b/iu.test(maskedScope.slice(number.end))) ?? null;
}

/**
 * Selects the prompt numbers that may bind to a number rule without keywords or a named connector.
 *
 * - For `direction: 'pan'`, direction-bound figures (`20% right`) win over connector-bound figures
 *   so `"pan Vocals 20% right after lowering it to 60%"` binds `20%` rather than `60%`.
 * - For `levelForm: 'linear'`, non-level percent figures (`60% width`, `60% wet`, `25% through`,
 *   `20% right`) are excluded before both connector binding and sole-number fallback, and landing
 *   hedges between `to`/`at` and the number are allowed (`"lower Vocals volume 80% to about 60%"`).
 */
export function bindLevelScopeNumber(input: {
    direction?: string;
    levelForm?: string;
    maskedScope: string;
    numbers: readonly PromptNumber[];
}): { boundNumber: PromptNumber | null; remainingNumbers: readonly PromptNumber[] } {
    const isLinear = input.levelForm === 'linear';
    let remainingNumbers: readonly PromptNumber[] = input.numbers;
    if (isLinear) {
        remainingNumbers = input.numbers.filter((number) => !isNonLevelPercentFigure(input.maskedScope, number));
    }
    if (remainingNumbers.length === 0) {
        return { boundNumber: null, remainingNumbers };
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
