import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type CompiledSelectorTerms } from './admitCompiledTargets';
import { blankRanges } from './blankRanges';
import { findTrackControlRestrictionStarts } from './groundingStrategies/findTrackControlRestrictionStarts';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { getUniversalTrackControlIntentPhrases } from './groundingStrategies/getUniversalTrackControlIntentPhrases';
import { isNegatedIntent } from './groundingStrategies/isNegatedIntent';
import { maskProjectReferences } from './groundingStrategies/maskProjectReferences';
import { maskQuotedLabels } from './groundingStrategies/maskQuotedLabels';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { readNumericTrackPositionIds } from './readNumericTrackPositionIds';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type GroundingRules = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>;

function admitsCompilerResolvedTargetWithoutReferenceResolution(actionName: string, prompt: string): boolean {
    if (actionName === 'renameClip') {
        return false;
    }
    if (actionName === 'muteTrack' || actionName === 'soloTrack') {
        return getUniversalTrackControlIntentPhrases(prompt).length > 0;
    }
    return true;
}

function getSentenceLimit(prompt: string, maskedPrompt: string, start: number): number {
    const sentenceEnd = /[;!?\n]|\.(?!\d)/u.exec(maskedPrompt.slice(start));
    return sentenceEnd === null ? prompt.length : start + sentenceEnd.index;
}

function getRestrictionEnd(
    prompt: string,
    maskedPrompt: string,
    clauses: ReturnType<typeof getPromptClauses>,
    start: number,
    catalog: GroundingCatalog
): number {
    const limit = getSentenceLimit(prompt, maskedPrompt, start);
    const nextInstruction = clauses.find(
        (clause) =>
            clause.start > start && clause.start < limit && resolveClauseActionIntent(clause.masked, catalog) !== null
    );
    return nextInstruction?.start ?? limit;
}

function maskNumericPromptRestrictions(prompt: string, context: ProjectContext, catalog: GroundingCatalog): string {
    const maskedPrompt = maskQuotedLabels(maskProjectReferences(prompt, context));
    const clauses = getPromptClauses(prompt, maskedPrompt);
    const restrictionRanges = findTrackControlRestrictionStarts(maskedPrompt).map((start) => ({
        start,
        end: getRestrictionEnd(prompt, maskedPrompt, clauses, start, catalog),
    }));
    return blankRanges(maskedPrompt, restrictionRanges, ' ');
}

function isNegatedActionClause(clauseMasked: string, catalog: GroundingCatalog): boolean {
    return catalog.some((entry) => entry.intentPhrases.some((phrase) => isNegatedIntent(clauseMasked, phrase)));
}

function getScopedNumericPrompt(input: {
    catalog: GroundingCatalog;
    context: ProjectContext;
    instructionPrompt: string;
    instructionRange: { start: number; end: number } | undefined;
    maskedWithoutRestrictions: string;
    prompt: string;
}): string {
    const { catalog, context, instructionPrompt, instructionRange, maskedWithoutRestrictions, prompt } = input;
    if (instructionRange === undefined) {
        return maskNumericPromptRestrictions(instructionPrompt, context, catalog);
    }
    const maskedPrompt = maskQuotedLabels(maskProjectReferences(prompt, context));
    const limit = getSentenceLimit(prompt, maskedWithoutRestrictions, instructionRange.start);
    const nextBoundary = getPromptClauses(prompt, maskedPrompt).find(
        (clause) =>
            clause.start > instructionRange.start &&
            clause.start < limit &&
            (resolveClauseActionIntent(clause.masked, catalog) !== null ||
                isNegatedActionClause(clause.masked, catalog))
    );
    return maskedWithoutRestrictions.slice(
        instructionRange.start,
        Math.max(instructionRange.end, nextBoundary?.start ?? limit)
    );
}

/** Whether a compiled target assertion can bypass direct reference resolution for its command contract. */
export function admitsCompiledTargetWithoutReferenceResolution(input: {
    actionName: string;
    assertedValue: unknown;
    capability: GroundingRules['targetRules'][number]['capability'];
    catalog: GroundingCatalog;
    context: ProjectContext;
    instructionPrompt: string;
    instructionRange: { start: number; end: number } | undefined;
    prompt: string;
    selectorTerms?: CompiledSelectorTerms;
}): boolean {
    const {
        actionName,
        assertedValue,
        capability,
        catalog,
        context,
        instructionPrompt,
        instructionRange,
        prompt,
        selectorTerms,
    } = input;
    const maskedWithoutRestrictions = maskNumericPromptRestrictions(prompt, context, catalog);
    const scopedNumericPrompt = getScopedNumericPrompt({
        catalog,
        context,
        instructionPrompt,
        instructionRange,
        maskedWithoutRestrictions,
        prompt,
    });
    // Exact-name picks still face per-instruction numeric evidence in compiled target admission.
    // Other selector shapes need that scope here because their admission has no name pick to prove.
    const numericPrompt = selectorTerms?.where?.name === undefined ? scopedNumericPrompt : maskedWithoutRestrictions;
    return (
        admitsCompilerResolvedTargetWithoutReferenceResolution(actionName, prompt) ||
        ((actionName === 'muteTrack' || actionName === 'soloTrack') &&
            capability === 'track' &&
            typeof assertedValue === 'string' &&
            readNumericTrackPositionIds(numericPrompt, context).includes(assertedValue))
    );
}
