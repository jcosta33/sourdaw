import { classifyPromptDecibelFigures } from './classifyPromptDecibelFigures';
import { describeRelativePercentLevelRefusal } from './describeRelativePercentLevelRefusal';
import { findPromptNumbers } from './findPromptNumbers';
import { findRelativePercentFigure } from './findRelativePercentFigure';

/**
 * Whether the request put a decibel figure on this action at all.
 *
 * A level stated in decibels is not an amplitude the caller may convert on the
 * model's behalf: the conversion is the acceptor's, and a provider answering
 * "-6 dB" with `0.5` has done arithmetic nobody can check against the request.
 */
function statesDecibelFigure(maskedScope: string): boolean {
    return classifyPromptDecibelFigures(maskedScope, findPromptNumbers(maskedScope)).length > 0;
}

/**
 * Why a linear level argument cannot take the figure the request states, or `null` when the
 * level form is not linear or the request states nothing the argument misreads.
 *
 * A linear argument is where the control lands, so a decibel figure (a different unit, converted
 * by nobody who can be checked) and a percent change (two readings) are both refused here.
 */
export function describeLinearLevelFormRefusal(
    levelForm: string | undefined,
    argument: string,
    maskedScope: string
): string | null {
    if (levelForm !== 'linear') {
        return null;
    }
    if (statesDecibelFigure(maskedScope)) {
        return `Provider value ${argument} must use the decibel form the request states`;
    }
    const relativePercent = findRelativePercentFigure(maskedScope);
    if (relativePercent !== null) {
        return describeRelativePercentLevelRefusal(argument, relativePercent);
    }
    return null;
}
