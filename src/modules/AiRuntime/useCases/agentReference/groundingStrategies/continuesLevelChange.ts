import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isLevelContinuationClause } from './isLevelContinuationClause';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type ActionPromptScope, type PromptClause } from './promptScope';

const PERCENT_FIGURE = new RegExp(PERCENT_FIGURE_SOURCE, 'u');

/** Connector and percent figure ending a level continuation clause: "to 60%", "at 75%". */
export const PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE = String.raw`(?:at|to)\s+${PERCENT_FIGURE_SOURCE}`;

const TRACK_PERCENT_CONTINUATION_PATTERN = new RegExp(
    String.raw`^(\s*(?:(?:the|a|an)\s+)?)(${PROJECT_REFERENCE_MASK_GLYPH}+)\s+${PERCENT_LEVEL_CONTINUATION_TAIL_SOURCE}\s*$`,
    'iu'
);

/**
 * Whether the clause continues a level the scope before it states in percent onto another track:
 * "Drums to 60%" after "set Vocals volume to 75%". The reference must be a track's whole name, so a
 * device's level ("Reverb to 30%") is never read as another track's fader.
 */
function isPercentLevelContinuationClause(
    clause: PromptClause,
    previousScope: Pick<ActionPromptScope, 'masked'> | undefined,
    context: ProjectContext
): boolean {
    if (previousScope === undefined || !PERCENT_FIGURE.test(previousScope.masked)) {
        return false;
    }
    const continuation = TRACK_PERCENT_CONTINUATION_PATTERN.exec(clause.masked);
    const [, lead, reference] = continuation ?? [];
    if (continuation === null || lead === undefined || reference === undefined) {
        return false;
    }
    const start = continuation.index + lead.length;
    const end = start + reference.length;
    return getNamedReferenceSpans(clause.text, context.tracks).some((span) => span.start === start && span.end === end);
}

/** Whether the clause continues the level change before it in decibels or in percent onto another track. */
export function continuesLevelChange(
    clause: PromptClause,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[],
    previousScope: Pick<ActionPromptScope, 'masked'> | undefined,
    context: ProjectContext
): boolean {
    return (
        isLevelContinuationClause(clause.masked, decibelLevelForms) ||
        isPercentLevelContinuationClause(clause, previousScope, context)
    );
}
