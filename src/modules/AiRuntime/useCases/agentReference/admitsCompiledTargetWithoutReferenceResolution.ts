import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type CompiledSelectorTerms } from './admitCompiledTargets';
import { getPromptClauses } from './groundingStrategies/getPromptClauses';
import { getUniversalTrackControlIntentPhrases } from './groundingStrategies/getUniversalTrackControlIntentPhrases';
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

function getScopedNumericPrompt(input: {
    catalog: GroundingCatalog;
    context: ProjectContext;
    instructionPrompt: string;
    instructionRange: { start: number; end: number } | undefined;
    prompt: string;
}): string {
    const { catalog, context, instructionPrompt, instructionRange, prompt } = input;
    if (instructionRange === undefined) {
        return instructionPrompt;
    }
    const maskedPrompt = maskQuotedLabels(maskProjectReferences(prompt, context));
    const sentenceEnd = /[;!?\n]|\.(?!\d)/u.exec(maskedPrompt.slice(instructionRange.start));
    const limit = sentenceEnd === null ? prompt.length : instructionRange.start + sentenceEnd.index;
    const nextInstruction = getPromptClauses(prompt, maskedPrompt).find(
        (clause) =>
            clause.start > instructionRange.start &&
            clause.start < limit &&
            resolveClauseActionIntent(clause.masked, catalog) !== null
    );
    return prompt.slice(instructionRange.start, Math.max(instructionRange.end, nextInstruction?.start ?? limit));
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
    const scopedNumericPrompt = getScopedNumericPrompt({
        catalog,
        context,
        instructionPrompt,
        instructionRange,
        prompt,
    });
    // Exact-name picks still face per-instruction numeric evidence in compiled target admission.
    // Other selector shapes need that scope here because their admission has no name pick to prove.
    const numericPrompt = selectorTerms?.where?.name === undefined ? scopedNumericPrompt : prompt;
    return (
        admitsCompilerResolvedTargetWithoutReferenceResolution(actionName, prompt) ||
        ((actionName === 'muteTrack' || actionName === 'soloTrack') &&
            capability === 'track' &&
            typeof assertedValue === 'string' &&
            readNumericTrackPositionIds(numericPrompt, context).includes(assertedValue))
    );
}
