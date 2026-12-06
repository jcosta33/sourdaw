import { type getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type CompiledSelectorTerms } from './admitCompiledTargets';
import { getUniversalTrackControlIntentPhrases } from './groundingStrategies/getUniversalTrackControlIntentPhrases';
import { readNumericTrackPositionIds } from './readNumericTrackPositionIds';

type GroundingRules = NonNullable<ReturnType<typeof getExecutableAppActionGroundingRules>>;

/** Whether a compiler-resolved target may skip direct reference resolution based on action semantics alone. */
export function admitsCompilerResolvedTargetWithoutReferenceResolution(actionName: string, prompt: string): boolean {
    if (actionName === 'renameClip') {
        return false;
    }
    if (actionName === 'muteTrack' || actionName === 'soloTrack') {
        return getUniversalTrackControlIntentPhrases(prompt).length > 0;
    }
    return true;
}

/** Whether a compiled target assertion can bypass direct reference resolution for its command contract. */
export function admitsCompiledTargetWithoutReferenceResolution(input: {
    actionName: string;
    assertedValue: unknown;
    capability: GroundingRules['targetRules'][number]['capability'];
    context: ProjectContext;
    instructionPrompt: string;
    prompt: string;
    selectorTerms?: CompiledSelectorTerms;
}): boolean {
    const { actionName, assertedValue, capability, context, instructionPrompt, prompt, selectorTerms } = input;
    // Exact-name picks still face per-instruction numeric evidence in compiled target admission.
    // Other selector shapes need that scope here because their admission has no name pick to prove.
    const numericPrompt = selectorTerms?.where?.name === undefined ? instructionPrompt : prompt;
    return (
        admitsCompilerResolvedTargetWithoutReferenceResolution(actionName, prompt) ||
        ((actionName === 'muteTrack' || actionName === 'soloTrack') &&
            capability === 'track' &&
            typeof assertedValue === 'string' &&
            readNumericTrackPositionIds(numericPrompt, context).includes(assertedValue))
    );
}
