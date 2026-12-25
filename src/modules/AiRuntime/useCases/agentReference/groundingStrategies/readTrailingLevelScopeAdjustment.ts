import { findPromptNumbers } from './findPromptNumbers';
import { findTrailingBarePercentAmount } from './findTrailingBarePercentAmount';
import { type ActionPromptScope, type PromptClause } from './promptScope';
import { resolveTrailingLevelSelfCorrection } from './resolveTrailingLevelSelfCorrection';

type MatchedLevelIntent = {
    phrase: string;
    referenceSlot?: { start: number; end: number };
    referenceKindNoun?: string;
};

export type AdjustedLevelScope = {
    consumedLastIndex: number;
    scope: ActionPromptScope;
};

/**
 * Builds the `ActionPromptScope` for a matched level clause, checking trailing clauses for either:
 * 1. A self-correction carrying a replacement level figure (`, no, 40%`, `, actually -9 dB`), which
 *    replaces the scope's masked figure and consumes the correction clauses; or
 * 2. When the scope itself carries no figure, a comma-cut bare or relative percent amount (`, 5%`,
 *    `, not Drums, by 5%`), which records `trailingRelativePercent` so linear levels refuse it.
 */
export function readTrailingLevelScopeAdjustment(input: {
    actionName: string;
    clauses: readonly PromptClause[];
    clauseIndex: number;
    clause: PromptClause;
    intent: MatchedLevelIntent;
}): AdjustedLevelScope {
    const baseScope: ActionPromptScope = {
        ...input.clause,
        directional: false,
        matchedIntentPhrase: input.intent.phrase,
        referencedSlot:
            input.intent.referenceSlot &&
            input.clause.text.slice(input.intent.referenceSlot.start, input.intent.referenceSlot.end),
        referencedKindNoun: input.intent.referenceKindNoun,
    };
    const correction = resolveTrailingLevelSelfCorrection({
        actionName: input.actionName,
        clauses: input.clauses,
        clauseIndex: input.clauseIndex,
        scopeMasked: input.clause.masked,
    });
    if (correction !== null) {
        return {
            consumedLastIndex: correction.consumedLastIndex,
            scope: { ...baseScope, masked: correction.replacementMasked },
        };
    }
    if (findPromptNumbers(input.clause.masked).length === 0) {
        const trailingRelativePercent = findTrailingBarePercentAmount(
            input.actionName,
            input.clauses,
            input.clauseIndex
        );
        if (trailingRelativePercent !== null) {
            return {
                consumedLastIndex: input.clauseIndex,
                scope: { ...baseScope, trailingRelativePercent },
            };
        }
    }
    return { consumedLastIndex: input.clauseIndex, scope: baseScope };
}
