import { findPromptNumbers } from './findPromptNumbers';
import { findTrailingBarePercentAmount } from './findTrailingBarePercentAmount';
import { type ActionPromptScope } from './promptScope';
import { resolveTrailingLevelSelfCorrection } from './resolveTrailingLevelSelfCorrection';
import { type PromptClauseSpan } from './splitAttachedSourceClauses';

type MatchedLevelIntent = {
    phrase: string;
    referenceSlot?: { start: number; end: number };
    referenceKindNoun?: string;
};

export type AdjustedLevelScope = {
    consumedLastIndex: number;
    end: number;
    scope: ActionPromptScope & { end: number; start: number };
};

/**
 * Builds the `ActionPromptScope` for a matched level clause, checking trailing clauses for either:
 * 1. A self-correction carrying a replacement level figure (`, no, 40%`, `, actually -9 dB`, etc.),
 *    which replaces the withdrawn figure in place and consumes the correction clauses; or
 * 2. When the scope itself carries no figure, a comma-cut bare or relative percent amount (`, 5%`,
 *    `, not Drums, by 5%`), which records `trailingRelativePercent` so linear levels refuse it.
 */
export function readTrailingLevelScopeAdjustment(
    actionName: string,
    clauses: readonly PromptClauseSpan[],
    clauseIndex: number,
    options: { clause: PromptClauseSpan; intent: MatchedLevelIntent; maskedPrompt: string }
): AdjustedLevelScope {
    const { clause, intent, maskedPrompt } = options;
    const baseScope: ActionPromptScope & { end: number; start: number } = {
        ...clause,
        directional: false,
        matchedIntentPhrase: intent.phrase,
        referencedSlot: intent.referenceSlot && clause.text.slice(intent.referenceSlot.start, intent.referenceSlot.end),
        referencedKindNoun: intent.referenceKindNoun,
    };
    const correction = resolveTrailingLevelSelfCorrection({
        actionName,
        clauses,
        clauseIndex,
        scopeClause: clause,
        maskedPrompt,
    });
    if (correction !== null) {
        return {
            consumedLastIndex: correction.consumedLastIndex,
            end: correction.end,
            scope: { ...baseScope, end: correction.end, masked: correction.masked },
        };
    }
    if (findPromptNumbers(clause.masked).length === 0) {
        const trailingRelativePercent = findTrailingBarePercentAmount(actionName, clauses, clauseIndex);
        if (trailingRelativePercent !== null) {
            return {
                consumedLastIndex: clauseIndex,
                end: clause.end,
                scope: { ...baseScope, trailingRelativePercent },
            };
        }
    }
    return { consumedLastIndex: clauseIndex, end: clause.end, scope: baseScope };
}
