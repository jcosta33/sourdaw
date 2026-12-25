import { isNonLevelPercentFigure } from './isNonLevelPercentFigure';
import { LANDING_HEDGE_WORDS, type PromptNumber } from './levelFigureWords';

const LANDING_HEDGE_WORD_SOURCE = Array.from(LANDING_HEDGE_WORDS)
    .map((word) => (word === 'approx' ? 'approx\\.?' : word))
    .join('|');
const LANDING_HEDGE_GAP_PATTERN = new RegExp(
    `^(?:[\\s:=]|(?<![\\p{L}\\p{N}])(?:${LANDING_HEDGE_WORD_SOURCE})(?![\\p{L}\\p{N}]))*$`,
    'iu'
);

export type FindConnectorBoundNumberOptions = {
    allowLandingHedges?: boolean;
    excludeNonLevelPercents?: boolean;
};

export function findConnectorBoundNumber(
    maskedScope: string,
    numbers: readonly PromptNumber[],
    options?: FindConnectorBoundNumberOptions
): PromptNumber | null {
    const allowLandingHedges = options?.allowLandingHedges === true;
    const excludeNonLevelPercents = options?.excludeNonLevelPercents === true;
    let boundNumber: PromptNumber | null = null;
    for (const connector of maskedScope.matchAll(/\b(?:to|at|position|index|value|level|bpm|tempo)\b/giu)) {
        const connectorWord = connector[0].toLowerCase();
        const connectorEnd = connector.index + connector[0].length;
        const canCrossHedges = allowLandingHedges && (connectorWord === 'to' || connectorWord === 'at');
        const number = numbers.find((candidate) => {
            if (candidate.index < connectorEnd) {
                return false;
            }
            if (excludeNonLevelPercents && isNonLevelPercentFigure(maskedScope, candidate)) {
                return false;
            }
            const gap = maskedScope.slice(connectorEnd, candidate.index);
            return canCrossHedges ? LANDING_HEDGE_GAP_PATTERN.test(gap) : /^[\s:=]*$/u.test(gap);
        });
        if (number) {
            boundNumber = number;
        }
    }
    return boundNumber;
}
