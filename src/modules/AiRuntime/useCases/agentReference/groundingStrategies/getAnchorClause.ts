import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { type ActionPromptScope } from './promptScope';

export type AnchorClause = { start: number; end: number };

/**
 * The one clause of a scope that took in continuation clauses that names the anchor track, or
 * `undefined` where the scope has no continuation clauses or the anchor is named in none or in several.
 */
export function getAnchorClause(
    actionScope: ActionPromptScope,
    anchored: { anchorId: string; references: readonly PromptReferenceSpan[] }
): AnchorClause | undefined {
    if (actionScope.continuationStarts === undefined) {
        return undefined;
    }
    const starts = [0, ...actionScope.continuationStarts];
    const clauses = starts.map((start, index) => ({ start, end: starts[index + 1] ?? actionScope.text.length }));
    const anchorClauses = clauses.filter((clause) =>
        anchored.references.some(
            (reference) =>
                reference.id === anchored.anchorId && reference.start >= clause.start && reference.end <= clause.end
        )
    );
    return anchorClauses.length === 1 ? anchorClauses[0] : undefined;
}
