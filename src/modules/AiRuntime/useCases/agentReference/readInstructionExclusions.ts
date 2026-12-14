import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { extendCompiledInstruction } from './extendCompiledInstruction';
import { type AgentReferenceTextRange } from './findAgentReferenceNameSpans';
import { getInstructionNegatedActionRanges } from './getInstructionNegatedActionRanges';
import { getInstructionRestrictionRanges } from './getInstructionRestrictionRanges';
import { getMaskedInstructionEnd } from './getMaskedInstructionEnd';
import { getNegatedActionRanges, type NegatedActionRange } from './getNegatedActionRanges';
import { findTrackControlRestrictionStarts } from './groundingStrategies/findTrackControlRestrictionStarts';
import { type getPromptClauses } from './groundingStrategies/getPromptClauses';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type MaskedRequest = {
    prompt: string;
    maskedPrompt: string;
    clauses: ReturnType<typeof getPromptClauses>;
};

export type InstructionExclusions = {
    negatedActionRanges: readonly NegatedActionRange[];
    negatedStarts: ReadonlySet<number>;
    restrictionRanges: readonly AgentReferenceTextRange[];
    instructionRestrictionRanges: readonly AgentReferenceTextRange[];
    instructionNegatedActionRanges: readonly NegatedActionRange[];
};

/**
 * Reads whole-request restriction and negated-action ranges plus the subsets scoped to the
 * call's instruction sentence.
 */
export function readInstructionExclusions(input: {
    catalog: GroundingCatalog;
    instruction: AgentReferenceTextRange | undefined;
    request: MaskedRequest;
}): InstructionExclusions {
    const { catalog, instruction, request } = input;
    const negatedActionRanges = getNegatedActionRanges(request.maskedPrompt, request.clauses, catalog);
    const negatedStarts = new Set(negatedActionRanges.map((range) => range.start));
    const restrictionRanges = findTrackControlRestrictionStarts(request.maskedPrompt).map((start) => ({
        start,
        end: getMaskedInstructionEnd({
            maskedText: request.maskedPrompt,
            clauses: request.clauses,
            start,
            catalog,
            negatedStarts,
        }),
    }));
    let instructionEnd: number | undefined;
    if (instruction !== undefined) {
        instructionEnd = extendCompiledInstruction({
            catalog,
            clause: instruction,
            clauses: request.clauses,
            maskedPrompt: request.maskedPrompt,
            negatedStarts,
            prompt: request.prompt,
        }).end;
    }
    const instructionRestrictionRanges = getInstructionRestrictionRanges({
        catalog,
        clauses: request.clauses,
        instruction,
        instructionEnd,
        maskedPrompt: request.maskedPrompt,
        restrictionRanges,
    });
    const instructionNegatedActionRanges = getInstructionNegatedActionRanges({
        catalog,
        clauses: request.clauses,
        instruction,
        maskedPrompt: request.maskedPrompt,
        negatedActionRanges,
    });
    return {
        negatedActionRanges,
        negatedStarts,
        restrictionRanges,
        instructionRestrictionRanges,
        instructionNegatedActionRanges,
    };
}
