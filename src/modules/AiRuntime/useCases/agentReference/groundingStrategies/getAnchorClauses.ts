import { type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { type ActionPromptScope } from './promptScope';

export type AnchorClause = { start: number; end: number };

/**
 * Every clause of a scope that took in continuation clauses that names the anchor track, in order;
 * empty where the scope has no continuation clauses.
 */
export function getAnchorClauses(
    actionScope: ActionPromptScope,
    anchored: { anchorId: string; references: readonly PromptReferenceSpan[] }
): readonly AnchorClause[] {
    if (actionScope.continuationStarts === undefined) {
        return [];
    }
    const starts = [0, ...actionScope.continuationStarts];
    const clauses = starts.map((start, index) => ({ start, end: starts[index + 1] ?? actionScope.text.length }));
    return clauses.filter((clause) =>
        anchored.references.some(
            (reference) =>
                reference.id === anchored.anchorId && reference.start >= clause.start && reference.end <= clause.end
        )
    );
}
