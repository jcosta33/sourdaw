import { type ProjectContext } from '../../../models/ProjectContext';

import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { type AnchorTargetRules, getAnchorTrackReferences } from './getAnchorTrackReferences';
import { type ActionPromptScope } from './promptScope';

export type { AnchorTargetRules };

/** The track a call acts on and every track its scope names beside it, when the scope names two or more. */
export function getAnchorReferences(
    actionScope: ActionPromptScope,
    targetRules: AnchorTargetRules,
    groundedArguments: Record<string, unknown>,
    context: ProjectContext
): { anchorId: string; references: readonly PromptReferenceSpan[] } | undefined {
    const anchored = getAnchorTrackReferences(actionScope, targetRules, groundedArguments, context);
    if (anchored === undefined || new Set(anchored.references.map((reference) => reference.id)).size < 2) {
        return undefined;
    }
    return anchored;
}
