import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedClause = AgentReferenceTextRange & { masked: string };

const SENTENCE_BOUNDARY_PATTERN = /[;!?\n]|\.(?!\d)/u;

/**
 * Restriction spans that govern the call's instruction: trailing restrictions inside the
 * instruction's extended range, plus unowned leading restrictions in the same sentence.
 */
export function getInstructionRestrictionRanges(input: {
    catalog: GroundingCatalog;
    clauses: readonly MaskedClause[];
    instruction: AgentReferenceTextRange | undefined;
    instructionEnd: number | undefined;
    maskedPrompt: string;
    restrictionRanges: readonly AgentReferenceTextRange[];
}): readonly AgentReferenceTextRange[] {
    const { catalog, clauses, instruction, instructionEnd, maskedPrompt, restrictionRanges } = input;
    if (instruction === undefined || instructionEnd === undefined) {
        return restrictionRanges;
    }
    return restrictionRanges.filter((range) => {
        if (range.end > instruction.start) {
            return range.start < instructionEnd;
        }
        return (
            !SENTENCE_BOUNDARY_PATTERN.test(maskedPrompt.slice(range.start, instruction.start)) &&
            !clauses.some(
                (clause) =>
                    clause.start < range.start &&
                    !SENTENCE_BOUNDARY_PATTERN.test(maskedPrompt.slice(clause.start, range.start)) &&
                    resolveClauseActionIntent(clause.masked, catalog) !== null
            )
        );
    });
}
