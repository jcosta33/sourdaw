import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isLevelContinuationClause } from './isLevelContinuationClause';
import { ABSOLUTE_LEVEL_HEAD_NOUNS, ABSOLUTE_LEVEL_HEAD_VERBS } from './levelClauseWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the clause continues a level the scope before it states in percent onto another track:
 * "Drums to 60%" after "set Vocals volume to 75%", or "60% on Drums" after "set the volume to 75% on
 * Vocals". The reference must be a track's whole name, so a
 * device's level ("Reverb to 30%") is never read as another track's fader.
 */
function isPercentLevelContinuationClause(
    clause: PromptClause,
    previousScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    if (previousScope === undefined || !/\d\s*%/u.test(previousScope.masked)) {
        return false;
    }
    const percent = String.raw`(?:\d+(?:\.\d+)?|\.\d+)\s*%`;
    const article = String.raw`(?:(?:the|a|an)\s+)?`;
    const trackFirst = new RegExp(
        String.raw`^(\s*${article})(${PROJECT_REFERENCE_MASK_GLYPH}+)\s+(?:at|to)\s+${percent}\s*$`,
        'iu'
    ).exec(clause.masked);
    const figureFirst = new RegExp(
        String.raw`^(\s*${percent}\s+on\s+${article})(${PROJECT_REFERENCE_MASK_GLYPH}+)\s*$`,
        'iu'
    ).exec(clause.masked);
    const continuation = trackFirst ?? figureFirst;
    const [, lead, reference] = continuation ?? [];
    if (continuation === null || lead === undefined || reference === undefined) {
        return false;
    }
    const start = continuation.index + lead.length;
    const end = start + reference.length;
    const continuedSpan = getNamedReferenceSpans(clause.text, context.tracks).find(
        (span) => span.start === start && span.end === end
    );
    return continuedSpan !== undefined && statesAbsolutePercentLevel(previousScope, percent, context);
}

/** The head clause of a scope: its text before the first continuation clause, less the separator before it. */
function readHeadClause(scope: ActionPromptScope): { masked: string; text: string } {
    const headEnd = scope.continuationStarts?.[0] ?? scope.masked.length;
    const trailingSeparator = /[\s,;]*(?:\band\s*)?$/iu;
    return {
        masked: scope.masked.slice(0, headEnd).replace(trailingSeparator, ''),
        text: scope.text.slice(0, headEnd).replace(trailingSeparator, ''),
    };
}

/**
 * Whether the scope's head clause sets a level outright, in one of two closed shapes, and nothing else:
 * figure-first "set the volume to 75% on Vocals" or track-first "set Vocals volume to 75%". Any other
 * word ("by", "up to", "down", "more") makes the figure no level another track can share, so a head such
 * as "lower the volume by 5% on Vocals" is refused. The head's reference must be a track's whole name.
 */
function statesAbsolutePercentLevel(scope: ActionPromptScope, percent: string, context: ProjectContext): boolean {
    const head = readHeadClause(scope);
    const verb = `(?:please\\s+)?(?:${ABSOLUTE_LEVEL_HEAD_VERBS.join('|')})`;
    const noun = `(?:${ABSOLUTE_LEVEL_HEAD_NOUNS.join('|')})`;
    const article = String.raw`(?:the\s+)?`;
    const reference = `(${PROJECT_REFERENCE_MASK_GLYPH}+)`;
    const figureFirst = new RegExp(
        String.raw`^(\s*${verb}\s+${article}${noun}\s+(?:to|at)\s+${percent}\s+on\s+${article})${reference}\s*$`,
        'iu'
    ).exec(head.masked);
    const trackFirst = new RegExp(
        String.raw`^(\s*${verb}\s+${article})${reference}(?:\s+${noun})?\s+(?:to|at)\s+${percent}\s*$`,
        'iu'
    ).exec(head.masked);
    const shape = figureFirst ?? trackFirst;
    const [, lead, headReference] = shape ?? [];
    if (shape === null || lead === undefined || headReference === undefined) {
        return false;
    }
    const start = shape.index + lead.length;
    const end = start + headReference.length;
    return getNamedReferenceSpans(head.text, context.tracks).some((span) => span.start === start && span.end === end);
}

/**
 * Whether the clause continues the level change before it in decibels or in percent onto another track.
 * A percent continuation reads only the scope directly before it, so the caller passes no
 * `percentScope` when a skipped clause between them levelled another fader.
 */
export function continuesLevelChange(
    clause: PromptClause,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[],
    percentScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    return (
        isLevelContinuationClause(clause.masked, decibelLevelForms) ||
        isPercentLevelContinuationClause(clause, percentScope, context)
    );
}
