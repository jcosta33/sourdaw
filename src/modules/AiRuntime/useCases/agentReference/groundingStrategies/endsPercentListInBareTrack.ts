import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the clause is one track's whole name and nothing else ("Vocals" in "75% on Vocals, 60% on
 * Drums and Vocals") right after a scope that took in a percent continuation. The name states no figure
 * of its own, so a reader could give it the figure before it; the caller refuses the scope rather than
 * drop the clause silently.
 */
export function endsPercentListInBareTrack(
    clause: PromptClause,
    previousScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    if (previousScope?.continuationStarts === undefined || !/\d\s*%/u.test(previousScope.masked)) {
        return false;
    }
    const bare = new RegExp(String.raw`^(\s*(?:(?:the|a|an)\s+)?)(${PROJECT_REFERENCE_MASK_GLYPH}+)\s*$`, 'iu').exec(
        clause.masked
    );
    const [, lead, reference] = bare ?? [];
    if (bare === null || lead === undefined || reference === undefined) {
        return false;
    }
    const end = lead.length + reference.length;
    return getNamedReferenceSpans(clause.text, context.tracks).some(
        (span) => span.start === lead.length && span.end === end
    );
}
