import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { blankRanges } from './blankRanges';
import { getMaskedInstructionEnd } from './getMaskedInstructionEnd';
import { findTrackControlRestrictionStarts } from './groundingStrategies/findTrackControlRestrictionStarts';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';
import { isNegatedActionClause } from './isNegatedActionClause';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

function maskNumericNonPositions(prompt: string, context: ProjectContext, catalog: GroundingCatalog): string {
    const maskedPrompt = maskQuotedLabels(maskProjectReferences(prompt, context));
    const clauses = getPromptClauses(prompt, maskedPrompt);
    const restrictionRanges = findTrackControlRestrictionStarts(maskedPrompt).map((start) => ({
        start,
        end: getMaskedInstructionEnd(maskedPrompt, clauses, start, catalog),
    }));
    const negatedRanges = clauses
        .filter((clause) => isNegatedActionClause(clause.masked, catalog))
        .map((clause) => ({
            start: clause.start,
            end: getMaskedInstructionEnd(maskedPrompt, clauses, clause.start, catalog),
        }));
    return blankRanges(maskedPrompt, [...restrictionRanges, ...negatedRanges], ' ');
}

/**
 * Returns the masked prompt text scoped to the instruction's sentence and bounded before any
 * following action, negated action, or restriction span for numeric track position checks.
 */
export function readScopedNumericInstructionPrompt(input: {
    catalog: GroundingCatalog;
    context: ProjectContext;
    instructionPrompt: string;
    instructionRange: { start: number; end: number } | undefined;
    prompt: string;
    scopeToInstruction?: boolean;
}): string {
    const { catalog, context, instructionPrompt, instructionRange, prompt, scopeToInstruction = true } = input;
    const maskedPrompt = maskNumericNonPositions(prompt, context, catalog);
    if (!scopeToInstruction) {
        return maskedPrompt;
    }
    if (instructionRange === undefined) {
        return maskNumericNonPositions(instructionPrompt, context, catalog);
    }
    const clauses = getPromptClauses(prompt, maskQuotedLabels(maskProjectReferences(prompt, context)));
    const end = getMaskedInstructionEnd(maskedPrompt, clauses, instructionRange.start, catalog);
    return maskedPrompt.slice(instructionRange.start, Math.max(instructionRange.end, end));
}
