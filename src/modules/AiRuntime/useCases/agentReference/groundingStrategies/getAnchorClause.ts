import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { type AnchorClause, getAnchorClauses } from './getAnchorClauses';
import { type ActionPromptScope } from './promptScope';

export type { AnchorClause };

/**
 * The one clause of a scope that took in continuation clauses that names the anchor track, or
 * `undefined` where the scope has no continuation clauses or the anchor is named in none or in several.
 */
export function getAnchorClause(
    actionScope: ActionPromptScope,
    anchored: { anchorId: string; references: readonly PromptReferenceSpan[] }
): AnchorClause | undefined {
    const anchorClauses = getAnchorClauses(actionScope, anchored);
    return anchorClauses.length === 1 ? anchorClauses[0] : undefined;
}
