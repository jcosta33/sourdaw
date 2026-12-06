import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { getMaskedInstructionEnd } from './getMaskedInstructionEnd';
import { getNegatedClauseActionTypes } from './getNegatedClauseActionTypes';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { isNegatedActionClause } from './isNegatedActionClause';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedClause = AgentReferenceTextRange & { masked: string };

export type NegatedActionRange = AgentReferenceTextRange & { actionTypes: readonly string[] };

const NEGATION_CUE_PATTERN = /\b(?:do\s+not|don['’]?t|dont|never|not)\b/iu;

function getSentenceLimit(maskedPrompt: string, start: number): number {
    const sentenceEnd = /[;!?\n]|\.(?!\d)/u.exec(maskedPrompt.slice(start));
    return sentenceEnd === null ? maskedPrompt.length : start + sentenceEnd.index;
}

/**
 * Every negated action clause of a masked request, scanning trailing non-positive continuations
 * when a clause starts with a negation cue whose phrase splits across `and` ("do not turn tracks
 * 2 and 3 down"), and ending each span before the next positive or negated instruction or sentence end.
 */
export function getNegatedActionRanges(
    maskedPrompt: string,
    clauses: readonly MaskedClause[],
    catalog: GroundingCatalog
): NegatedActionRange[] {
    const candidates: Array<{ start: number; scanStart: number; actionTypes: readonly string[] }> = [];
    for (const [clauseIndex, clause] of clauses.entries()) {
        let actionTypes = getNegatedClauseActionTypes(clause.masked, catalog);
        let scanStart = clause.start;
        if (
            actionTypes.length === 0 &&
            resolveClauseActionIntent(clause.masked, catalog) === null &&
            NEGATION_CUE_PATTERN.test(clause.masked)
        ) {
            const limit = getSentenceLimit(maskedPrompt, clause.start);
            for (let nextIndex = clauseIndex + 1; nextIndex < clauses.length; nextIndex += 1) {
                const nextClause = clauses[nextIndex];
                if (nextClause === undefined || nextClause.start >= limit) {
                    break;
                }
                if (
                    resolveClauseActionIntent(nextClause.masked, catalog) !== null ||
                    NEGATION_CUE_PATTERN.test(nextClause.masked) ||
                    isNegatedActionClause(nextClause.masked, catalog)
                ) {
                    break;
                }
                const combinedTypes = getNegatedClauseActionTypes(
                    maskedPrompt.slice(clause.start, nextClause.end),
                    catalog
                );
                if (combinedTypes.length > 0) {
                    actionTypes = combinedTypes;
                    scanStart = nextClause.start;
                    break;
                }
            }
        }
        if (actionTypes.length > 0) {
            candidates.push({ start: clause.start, scanStart, actionTypes });
        }
    }
    const negatedStarts = new Set(candidates.map((candidate) => candidate.start));
    return candidates.map(({ start, scanStart, actionTypes }) => ({
        start,
        end: getMaskedInstructionEnd(maskedPrompt, clauses, scanStart, catalog, negatedStarts),
        actionTypes,
    }));
}
