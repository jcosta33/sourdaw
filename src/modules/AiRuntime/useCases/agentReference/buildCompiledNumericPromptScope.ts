import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../models/ProjectContext';

import { type CompiledTargetCallTerms } from './admitCompiledTargets';
import { getTargetPromptScope } from './groundingStrategies/getTargetPromptScope';
import { type ActionPromptScope } from './groundingStrategies/promptScope';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;

export type CompiledNumericPromptScope = {
    catalog: GroundingCatalog;
    compiledTargetAuthority: CompiledTargetCallTerms;
    context: ProjectContext;
    instructionPrompt: string;
    instructionRange: { start: number; end: number } | undefined;
    prompt: string;
    valueTexts: readonly string[];
};

/** Builds the instruction-scoped numeric prompt inputs for a compiled target authority, or `null` when none exists. */
export function buildCompiledNumericPromptScope(input: {
    actionScope: ActionPromptScope;
    catalog: GroundingCatalog;
    compiledTargetAuthority: CompiledTargetCallTerms | null;
    context: ProjectContext;
    instruction: { start: number; end: number } | undefined;
    prompt: string;
    promptRole: Parameters<typeof getTargetPromptScope>[1];
    targetPrompt: string;
    valueTexts: readonly string[];
}): CompiledNumericPromptScope | null {
    const {
        actionScope,
        catalog,
        compiledTargetAuthority,
        context,
        instruction,
        prompt,
        promptRole,
        targetPrompt,
        valueTexts,
    } = input;
    if (compiledTargetAuthority === null) {
        return null;
    }
    return {
        catalog,
        compiledTargetAuthority,
        context,
        instructionPrompt: instruction === undefined ? getTargetPromptScope(actionScope, promptRole) : targetPrompt,
        instructionRange: instruction,
        prompt,
        valueTexts,
    };
}
