import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { isNegatedActionClause } from './isNegatedActionClause';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedClause = AgentReferenceTextRange & { masked: string };

/**
 * Where an instruction or restriction starting at `start` ends: up to the sentence boundary or
 * the start of the next positive or negated action clause inside that sentence.
 */
export function getMaskedInstructionEnd(
    maskedText: string,
    clauses: readonly MaskedClause[],
    start: number,
    catalog: GroundingCatalog,
    negatedStarts?: ReadonlySet<number>
): number {
    const sentenceEnd = /[;!?\n]|\.(?!\d)/u.exec(maskedText.slice(start));
    const limit = sentenceEnd === null ? maskedText.length : start + sentenceEnd.index;
    const nextBoundary = clauses.find(
        (clause) =>
            clause.start > start &&
            clause.start < limit &&
            (resolveClauseActionIntent(clause.masked, catalog) !== null ||
                (negatedStarts !== undefined
                    ? negatedStarts.has(clause.start)
                    : isNegatedActionClause(clause.masked, catalog)))
    );
    return nextBoundary?.start ?? limit;
}
