import { getAgentReferenceCapabilityKind } from '../batchBindings/agentReferenceCapabilityKinds';

import { type CompiledTargetCallTerms } from './admitCompiledTargets';
import { type CompiledNumericPromptScope } from './buildCompiledNumericPromptScope';
import { hasNumericTrackPositionSyntax } from './hasNumericTrackPositionSyntax';
import { readScopedNumericInstructionPrompt } from './readScopedNumericInstructionPrompt';

/**
 * Whether a compiled non-clip target resolved only by selection conflicts with numeric track
 * position syntax in its scoped instruction prompt.
 */
export function hasCompiledSelectionNumericTrackConflict(input: {
    capability: string;
    compiledTargetAuthority: CompiledTargetCallTerms | null;
    numericPromptScope: CompiledNumericPromptScope | null;
    resultEvidence: string;
}): boolean {
    const { capability, compiledTargetAuthority, numericPromptScope, resultEvidence } = input;
    return (
        compiledTargetAuthority !== null &&
        numericPromptScope !== null &&
        resultEvidence === 'selection' &&
        getAgentReferenceCapabilityKind(capability) !== 'clip' &&
        hasNumericTrackPositionSyntax(readScopedNumericInstructionPrompt(numericPromptScope))
    );
}
