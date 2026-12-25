import { resolveTrailingLevelSelfCorrection } from './resolveTrailingLevelSelfCorrection';
import { type PromptClauseSpan } from './splitAttachedSourceClauses';

/**
 * Applies any trailing self-correction clause directly following a level continuation clause
 * (`"set Vocals volume to 50%, Drums to 60%, actually 40%"`), keeping offsets aligned.
 */
export function adjustLevelContinuationClause(input: {
    actionName: string;
    clauses: readonly PromptClauseSpan[];
    clauseIndex: number;
    clause: PromptClauseSpan;
    maskedPrompt: string;
}): { consumedLastIndex: number; clause: PromptClauseSpan } {
    const correction = resolveTrailingLevelSelfCorrection({
        actionName: input.actionName,
        clauses: input.clauses,
        clauseIndex: input.clauseIndex,
        scopeClause: input.clause,
        maskedPrompt: input.maskedPrompt,
    });
    if (correction === null) {
        return { consumedLastIndex: input.clauseIndex, clause: input.clause };
    }
    return {
        consumedLastIndex: correction.consumedLastIndex,
        clause: { ...input.clause, end: correction.end, masked: correction.masked },
    };
}
