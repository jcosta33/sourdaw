import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { bindDecibelFiguresToReferences, type PromptReferenceSpan } from './bindDecibelFiguresToReferences';
import { findPromptNumbers } from './findPromptNumbers';
import { type AnchorTargetRules, getAnchorReferences } from './getAnchorReferences';
import { PROMPT_CLAUSE_CONNECTOR_SOURCE } from './getPromptClauses';
import { isFigureFirstPercentMember } from './isFigureFirstPercentMember';
import { type ActionPromptScope } from './promptScope';

/** The separators, and the connector word the clause splitter cuts at, that end a clause's text. */
const TRAILING_SEPARATORS = new RegExp(String.raw`(?:[\s,;]+${PROMPT_CLAUSE_CONNECTOR_SOURCE})?[\s,;]*$`, 'iu');

/**
 * The figures a scope gives the call's own track. In a scope that took in continuation clauses each
 * clause states its own track's figures, wherever they stand in it ("set the volume to 75% on Vocals,
 * Drums to 60%"), so the anchor keeps every figure up to the end of the one clause naming it and loses
 * the later clauses' figures. An earlier clause's figure stays in the scope: the value reading binds
 * the figure after the last connector, which is then the anchor clause's own ("to 60%" for Drums).
 * Otherwise a figure binds to the nearest track named before it.
 */
function getAnchorNumbers<Figure extends { index: number }>(
    actionScope: ActionPromptScope,
    anchored: { anchorId: string; references: readonly PromptReferenceSpan[] },
    numbers: readonly Figure[],
    context: ProjectContext
): readonly Figure[] {
    if (actionScope.continuationStarts === undefined) {
        return (
            bindDecibelFiguresToReferences(actionScope.text, anchored.references, numbers).get(anchored.anchorId) ?? []
        );
    }
    const starts = [0, ...actionScope.continuationStarts];
    const clauses = starts.map((start, index) => ({ start, end: starts[index + 1] ?? actionScope.text.length }));
    const anchorClauses = clauses.filter((clause) =>
        anchored.references.some(
            (reference) =>
                reference.id === anchored.anchorId && reference.start >= clause.start && reference.end <= clause.end
        )
    );
    const anchorClause = anchorClauses[0];
    if (anchorClauses.length !== 1 || anchorClause === undefined) {
        return [];
    }
    // A figure-first member ("60% on Drums") states its figure ahead of its track, so only its own figure binds.
    if (readsAsFigureFirstClause(actionScope, anchorClause, context)) {
        return numbers.filter((number) => number.index >= anchorClause.start && number.index < anchorClause.end);
    }
    return numbers.filter((number) => number.index < anchorClause.end);
}

function readsAsFigureFirstClause(
    actionScope: ActionPromptScope,
    clause: { start: number; end: number },
    context: ProjectContext
): boolean {
    // The clause runs from its own start to the next one's, so it carries the separators and the connector
    // word ("and", "then") that cut the next clause off around it.
    const text = actionScope.text.slice(clause.start, clause.end);
    const leading = /^[\s,;]*/u.exec(text)?.[0].length ?? 0;
    const trailing = TRAILING_SEPARATORS.exec(text)?.[0].length ?? 0;
    const start = clause.start + leading;
    const end = clause.end - trailing;
    return isFigureFirstPercentMember(
        { masked: actionScope.masked.slice(start, end), text: actionScope.text.slice(start, end) },
        context
    );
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
    const anchorNumbers = getAnchorNumbers(actionScope, anchored, numbers, context);
    if (anchorNumbers.length === 0) {
        return actionScope;
    }
    const otherNumbers = numbers.filter((number) => !anchorNumbers.includes(number));
    const otherRanges = otherNumbers.map((number) => ({ start: number.index, end: number.end }));
    const masked = blankRanges(actionScope.masked, otherRanges, ' ');
    return { ...actionScope, masked };
}
