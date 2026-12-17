import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { bindDecibelFiguresToReferences, type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { findPromptNumbers } from './findPromptNumbers';
import { getAnchorClause } from './getAnchorClause';
import { type AnchorTargetRules, getAnchorReferences } from './getAnchorReferences';
import { type ActionPromptScope } from './promptScope';

/**
 * The figures a scope gives the call's own track. In a scope that took in continuation clauses each
 * clause states its own track's figures, wherever they stand in it ("set the volume to 75% on Vocals,
 * Drums to 60%"), so the anchor keeps every figure up to the end of the one clause naming it and loses
 * the later clauses' figures. An earlier clause's figure stays in the scope: the value reading binds
 * the figure after the last connector, which is then the anchor clause's own ("to 60%" for Drums).
 * A continuation stating its figure before its track ("60% on Drums") has no connector of its own, so
 * the earlier clauses' figures go too and the anchor reads that one.
 * Otherwise a figure binds to the nearest track named before it.
 */
function getAnchorNumbers<Figure extends { index: number }>(
    actionScope: ActionPromptScope,
    anchored: { anchorId: string; references: readonly PromptReferenceSpan[] },
    numbers: readonly Figure[]
): readonly Figure[] {
    if (actionScope.continuationStarts === undefined) {
        return (
            bindDecibelFiguresToReferences(actionScope.text, anchored.references, numbers).get(anchored.anchorId) ?? []
        );
    }
    const anchorClause = getAnchorClause(actionScope, anchored);
    if (anchorClause === undefined) {
        return [];
    }
    const upToClauseEnd = numbers.filter((number) => number.index < anchorClause.end);
    if (anchorClause.start === 0) {
        return upToClauseEnd;
    }
    const anchorReferenceStart = anchored.references
        .filter(
            (reference) =>
                reference.id === anchored.anchorId &&
                reference.start >= anchorClause.start &&
                reference.end <= anchorClause.end
        )
        .reduce((first, reference) => Math.min(first, reference.start), anchorClause.end);
    const firstClauseFigure = upToClauseEnd.find((number) => number.index >= anchorClause.start);
    const isFigureFirstContinuation = firstClauseFigure !== undefined && firstClauseFigure.index < anchorReferenceStart;
    if (isFigureFirstContinuation) {
        return upToClauseEnd.filter((number) => number.index >= anchorClause.start);
    }
    return upToClauseEnd;
}

/**
 * The scope a call's values are read from: where the scope names several tracks and gives the call's
 * own track a figure, the figures the anchor does not keep are blanked. In "set Vocals volume to 75%,
 * Drums to 60%" the Vocals call never reads the 60% the request gives Drums; the Drums call keeps
 * both figures and reads 60%, the one its own clause binds after the last connector.
 */
export function getAnchorValueScope(
    actionScope: ActionPromptScope,
    targetRules: AnchorTargetRules,
    groundedArguments: Record<string, unknown>,
    context: ProjectContext
): ActionPromptScope {
    const anchored = getAnchorReferences(actionScope, targetRules, groundedArguments, context);
    if (anchored === undefined) {
        return actionScope;
    }
    const numbers = findPromptNumbers(actionScope.masked);
    const anchorNumbers = getAnchorNumbers(actionScope, anchored, numbers);
    if (anchorNumbers.length === 0) {
        return actionScope;
    }
    const otherNumbers = numbers.filter((number) => !anchorNumbers.includes(number));
    const otherRanges = otherNumbers.map((number) => ({ start: number.index, end: number.end }));
    const masked = blankRanges(actionScope.masked, otherRanges, ' ');
    return { ...actionScope, masked };
}
