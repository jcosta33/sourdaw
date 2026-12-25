import { type ProjectContext } from '../../../models/ProjectContext';

import { answersCoordinatedTargets } from './answersCoordinatedTargets';
import { type ActionPromptScope, type PromptClause } from './promptScope';
import { refusesExpandedLevelCall } from './refusesExpandedLevelCall';

type ClauseSpan = PromptClause & {
    end: number;
    start: number;
};

/**
 * Whether the selected action scope may ground the current call: coordinated target lists must
 * answer exactly their members, and a single scope expanded onto a compiled command list cannot
 * borrow its figure for a track whose own clause states another change.
 */
export function admitsResolvedActionScope(input: {
    appliesOneScopeToExpansion: boolean;
    assertedArguments: Readonly<Record<string, unknown>>;
    calls: readonly Readonly<Record<string, unknown>>[];
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    prompt: string;
    scopes: readonly ActionPromptScope[];
    selectedScope: ActionPromptScope & { start: number; end: number };
    targetRules: readonly { argument: string }[];
}): boolean {
    if (
        !answersCoordinatedTargets({
            selectedScope: input.selectedScope,
            scopes: input.scopes,
            calls: input.calls,
            targetRules: input.targetRules,
            appliesOneScopeToExpansion: input.appliesOneScopeToExpansion,
        })
    ) {
        return false;
    }
    if (!input.appliesOneScopeToExpansion) {
        return true;
    }
    return !refusesExpandedLevelCall({
        assertedArguments: input.assertedArguments,
        clauses: input.clauses,
        context: input.context,
        decibelLevelForms: input.decibelLevelForms,
        prompt: input.prompt,
        scope: input.selectedScope,
        targetRules: input.targetRules,
    });
}
