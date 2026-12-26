import {
    type getExecutableAppActionGroundingCatalog,
    type getExecutableAppActionGroundingRules,
} from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type CompiledSelectorTerms } from './admitCompiledTargets';
import { getAgentReferenceCapabilityKind } from '../batchBindings/agentReferenceCapabilityKinds';
import { getUniversalTrackControlIntentPhrases } from './groundingStrategies/getUniversalTrackControlIntentPhrases';
import { readNumericTrackPositionIds } from './readNumericTrackPositionIds';
import { readScopedNumericInstructionPrompt } from './readScopedNumericInstructionPrompt';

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
    valueTexts?: readonly string[];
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
        valueTexts,
    } = input;
    const numericPrompt = readScopedNumericInstructionPrompt({
        catalog,
        context,
        instructionPrompt,
        instructionRange,
        prompt,
        scopeToInstruction: selectorTerms?.where?.name === undefined,
        valueTexts,
    });
    const scopedInstructionPrompt =
        instructionRange === undefined ? instructionPrompt : prompt.slice(instructionRange.start, instructionRange.end);
    return (
        admitsCompilerResolvedTargetWithoutReferenceResolution(actionName, scopedInstructionPrompt) ||
        ((actionName === 'muteTrack' || actionName === 'soloTrack') &&
            getAgentReferenceCapabilityKind(capability) === 'track' &&
            typeof assertedValue === 'string' &&
            readNumericTrackPositionIds(numericPrompt, context).includes(assertedValue))
    );
}
