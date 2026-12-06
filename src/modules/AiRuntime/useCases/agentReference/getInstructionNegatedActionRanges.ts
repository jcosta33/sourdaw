import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { type NegatedActionRange } from './getNegatedActionRanges';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedClause = AgentReferenceTextRange & { masked: string };

const SENTENCE_BOUNDARY_PATTERN = /[;!?\n]|\.(?!\d)/u;

function hasMatchingPositiveClauseInRange(input: {
    actionTypes: readonly string[];
    catalog: GroundingCatalog;
    clauses: readonly MaskedClause[];
    end: number;
    maskedPrompt: string;
    start: number;
}): boolean {
    const { actionTypes, catalog, clauses, end, maskedPrompt, start } = input;
    return clauses.some((clause) => {
        if (
            clause.start < start ||
            clause.start >= end ||
            SENTENCE_BOUNDARY_PATTERN.test(maskedPrompt.slice(clause.start, end))
        ) {
            return false;
        }
        const intent = resolveClauseActionIntent(clause.masked, catalog);
        return intent !== null && actionTypes.includes(intent.actionType);
    });
}

/**
 * Negated action spans that govern the call's instruction: negated actions in the same sentence
 * without an intervening positive clause for the same action between them and the instruction.
 */
export function getInstructionNegatedActionRanges(input: {
    catalog: GroundingCatalog;
    clauses: readonly MaskedClause[];
    instruction: AgentReferenceTextRange | undefined;
    maskedPrompt: string;
    negatedActionRanges: readonly NegatedActionRange[];
}): readonly NegatedActionRange[] {
    const { catalog, clauses, instruction, maskedPrompt, negatedActionRanges } = input;
    if (instruction === undefined) {
        return negatedActionRanges;
    }
    return negatedActionRanges.filter((range) => {
        if (range.end > instruction.start) {
            return (
                !SENTENCE_BOUNDARY_PATTERN.test(maskedPrompt.slice(instruction.end, range.start)) &&
                !hasMatchingPositiveClauseInRange({
                    actionTypes: range.actionTypes,
                    catalog,
                    clauses,
                    end: range.start,
                    maskedPrompt,
                    start: instruction.end,
                })
            );
        }
        return (
            !SENTENCE_BOUNDARY_PATTERN.test(maskedPrompt.slice(range.start, instruction.start)) &&
            !hasMatchingPositiveClauseInRange({
                actionTypes: range.actionTypes,
                catalog,
                clauses,
                end: range.start,
                maskedPrompt,
                start: 0,
            })
        );
    });
}
