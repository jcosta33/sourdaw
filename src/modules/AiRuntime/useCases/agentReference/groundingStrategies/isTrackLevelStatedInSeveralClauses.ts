import { type ProjectContext } from '../../../models/ProjectContext';

import { classifyPromptDecibelFigures } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { getAnchorClauses } from './getAnchorClauses';
import { type AnchorTargetRules, getAnchorTrackReferences } from './getAnchorTrackReferences';
import { type ActionPromptScope } from './promptScope';

/**
 * Whether a percent level list names the call's own track in more than one of its clauses ("75% on
 * Vocals and 60% on Vocals"). Each clause states its own level, so no one figure is the track's: the
 * continuation stays a continuation (the slot count still refuses a single call), and a scope with
 * no figure binds no value (an absent figure admits any), so the caller refuses the call's number
 * outright. Decibel scopes and scopes that took in no continuation clause read as before.
 */
export function isTrackLevelStatedInSeveralClauses(
    actionScope: ActionPromptScope,
    targetRules: AnchorTargetRules,
    groundedArguments: Record<string, unknown>,
    context: ProjectContext
): boolean {
    if (actionScope.continuationStarts === undefined) {
        return false;
    }
    const anchored = getAnchorTrackReferences(actionScope, targetRules, groundedArguments, context);
    if (anchored === undefined || getAnchorClauses(actionScope, anchored).length < 2) {
        return false;
    }
    const numbers = findPromptNumbers(actionScope.masked);
    return classifyPromptDecibelFigures(actionScope.masked, numbers).length === 0;
}
