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
 * outright. Pure decibel scopes and scopes that took in no continuation clause read as before.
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
    // A scope stating any percent figure is a percent list, even beside a decibel clause ("Vocals to 75%,
    // Drums to -3 dB, Vocals to 60%"); only a pure decibel scope reads as before.
    if (/\d\s*%/u.test(actionScope.masked)) {
        return true;
    }
    const numbers = findPromptNumbers(actionScope.masked);
    return classifyPromptDecibelFigures(actionScope.masked, numbers).length === 0;
}
