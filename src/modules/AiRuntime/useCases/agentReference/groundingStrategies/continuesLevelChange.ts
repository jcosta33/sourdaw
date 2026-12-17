import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isLevelContinuationClause } from './isLevelContinuationClause';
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
    if (previousScope === undefined || !/\d%/u.test(previousScope.masked)) {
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
    return getNamedReferenceSpans(clause.text, context.tracks).some((span) => span.start === start && span.end === end);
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
