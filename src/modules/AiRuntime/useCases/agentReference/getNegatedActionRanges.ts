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

function findContinuationActionTypes(input: {
    maskedPrompt: string;
    clauses: readonly MaskedClause[];
    clauseIndex: number;
    catalog: GroundingCatalog;
}): { actionTypes: readonly string[]; scanStart: number } | null {
    const { maskedPrompt, clauses, clauseIndex, catalog } = input;
    const clause = clauses[clauseIndex];
    if (
        clause === undefined ||
        resolveClauseActionIntent(clause.masked, catalog) !== null ||
        !NEGATION_CUE_PATTERN.test(clause.masked)
    ) {
        return null;
    }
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
        const combinedTypes = getNegatedClauseActionTypes(maskedPrompt.slice(clause.start, nextClause.end), catalog);
        if (combinedTypes.length > 0) {
            return { actionTypes: combinedTypes, scanStart: nextClause.start };
        }
    }
    return null;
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
        const directTypes = getNegatedClauseActionTypes(clause.masked, catalog);
        if (directTypes.length > 0) {
            candidates.push({ start: clause.start, scanStart: clause.start, actionTypes: directTypes });
            continue;
        }
        const continuation = findContinuationActionTypes({ maskedPrompt, clauses, clauseIndex, catalog });
        if (continuation !== null) {
            candidates.push({ start: clause.start, ...continuation });
        }
    }
    const negatedStarts = new Set(candidates.map((candidate) => candidate.start));
    return candidates.map(({ start, scanStart, actionTypes }) => ({
        start,
        end: getMaskedInstructionEnd({ maskedText: maskedPrompt, clauses, start: scanStart, catalog, negatedStarts }),
        actionTypes,
    }));
}
