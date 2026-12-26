import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { isNegatedActionClause } from './isNegatedActionClause';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedClause = AgentReferenceTextRange & { masked: string };

function isNegatedClause(
    clause: MaskedClause,
    catalog: GroundingCatalog,
    negatedStarts: ReadonlySet<number> | undefined
): boolean {
    if (negatedStarts !== undefined) {
        return negatedStarts.has(clause.start);
    }
    return isNegatedActionClause(clause.masked, catalog);
}

function opensActionWithPrepositionalTarget(input: {
    clauses: readonly MaskedClause[];
    index: number;
    limit: number;
    catalog: GroundingCatalog;
    negatedStarts: ReadonlySet<number> | undefined;
}): boolean {
    const { clauses, index, limit, catalog, negatedStarts } = input;
    const clause = clauses[index];
    const next = clauses[index + 1];
    if (clause === undefined || next === undefined || next.start >= limit) {
        return false;
    }
    return (
        clause.masked.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
        /^\s*(?:on|for)\s+\S/iu.test(clause.masked) &&
        (resolveClauseActionIntent(next.masked, catalog) !== null || isNegatedClause(next, catalog, negatedStarts))
    );
}

/**
 * Where an instruction or restriction starting at `start` ends: up to the sentence boundary or
 * the start of the next positive or negated action clause inside that sentence.
 */
export function getMaskedInstructionEnd(input: {
    maskedText: string;
    clauses: readonly MaskedClause[];
    start: number;
    catalog: GroundingCatalog;
    negatedStarts?: ReadonlySet<number>;
}): number {
    const { maskedText, clauses, start, catalog, negatedStarts } = input;
    const sentenceEnd = /[;!?\n]|\.(?!\d)/u.exec(maskedText.slice(start));
    const limit = sentenceEnd === null ? maskedText.length : start + sentenceEnd.index;
    const nextBoundary = clauses.find(
        (clause, index) =>
            clause.start > start &&
            clause.start < limit &&
            (resolveClauseActionIntent(clause.masked, catalog) !== null ||
                isNegatedClause(clause, catalog, negatedStarts) ||
                opensActionWithPrepositionalTarget({ clauses, index, limit, catalog, negatedStarts }))
    );
    return nextBoundary?.start ?? limit;
}
