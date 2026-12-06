import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { blankRanges } from './blankRanges';
import { getMaskedInstructionEnd } from './getMaskedInstructionEnd';
import { getNegatedActionRanges } from './getNegatedActionRanges';
import { findTrackControlRestrictionStarts } from './groundingStrategies/findTrackControlRestrictionStarts';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';
import { maskNumericTrackNonPositions } from './maskNumericTrackNonPositions';
import { maskWrittenValues } from './maskWrittenValues';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

function blankExcludedInstructionText(
    text: string,
    context: ProjectContext,
    catalog: GroundingCatalog
): {
    baseMasked: string;
    clauses: ReturnType<typeof getPromptClauses>;
    negatedStarts: ReadonlySet<number>;
    withoutExcluded: string;
} {
    const baseMasked = maskQuotedLabels(maskProjectReferences(text, context));
    const clauses = getPromptClauses(text, baseMasked);
    const negatedRanges = getNegatedActionRanges(baseMasked, clauses, catalog);
    const negatedStarts = new Set(negatedRanges.map((range) => range.start));
    const restrictionRanges = findTrackControlRestrictionStarts(baseMasked).map((start) => ({
        start,
        end: getMaskedInstructionEnd({ maskedText: baseMasked, clauses, start, catalog, negatedStarts }),
    }));
    return {
        baseMasked,
        clauses,
        negatedStarts,
        withoutExcluded: blankRanges(baseMasked, [...restrictionRanges, ...negatedRanges], ' '),
    };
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
    valueTexts?: readonly string[];
}): string {
    const {
        catalog,
        context,
        instructionPrompt,
        instructionRange,
        prompt,
        scopeToInstruction = true,
        valueTexts = [],
    } = input;
    let scoped: string;
    if (!scopeToInstruction) {
        scoped = blankExcludedInstructionText(prompt, context, catalog).withoutExcluded;
    } else if (instructionRange === undefined) {
        scoped = blankExcludedInstructionText(instructionPrompt, context, catalog).withoutExcluded;
    } else {
        const { baseMasked, clauses, negatedStarts, withoutExcluded } = blankExcludedInstructionText(
            prompt,
            context,
            catalog
        );
        const end = getMaskedInstructionEnd({
            maskedText: baseMasked,
            clauses,
            start: instructionRange.start,
            catalog,
            negatedStarts,
        });
        scoped = withoutExcluded.slice(instructionRange.start, Math.max(instructionRange.end, end));
    }
    return maskWrittenValues(maskNumericTrackNonPositions(scoped, context), valueTexts, context);
}
