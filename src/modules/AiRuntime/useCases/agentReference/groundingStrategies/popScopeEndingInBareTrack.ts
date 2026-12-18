import { type ProjectContext } from '../../../models/ProjectContext';

import { AMOUNT_QUALIFIER_PHRASES } from './amountQualifierWords';
import { escapeRegExp } from './escapeRegExp';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/** The shared words that close a clause without naming an object ("Bass too", "Bass as well"). */
const CLOSING_WORDS = AMOUNT_QUALIFIER_PHRASES.map((phrase) =>
    escapeRegExp(phrase).replaceAll(' ', String.raw`\s+`)
).join('|');

/**
 * Whether the clause is one track's whole name, with at most "also" before it and "track" or a closing
 * word ("too", "as well") after it, and nothing else ("Vocals" in "75% on Vocals, 60% on
 * Drums and Vocals") right after a scope that took in a percent continuation. The name states no figure
 * of its own, so a reader could give it the figure before it; the caller refuses the scope rather than
 * drop the clause silently.
 */
function endsPercentListInBareTrack(
    clause: PromptClause,
    previousScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    if (previousScope?.continuationStarts === undefined || !/\d\s*%/u.test(previousScope.masked)) {
        return false;
    }
    const bare = new RegExp(
        String.raw`^(\s*(?:also\s+)?(?:(?:the|a|an)\s+)?)(${PROJECT_REFERENCE_MASK_GLYPH}+)(?:\s+track)?(?:\s+(?:${CLOSING_WORDS}))?\s*$`,
        'iu'
    ).exec(clause.masked);
    const [, lead, reference] = bare ?? [];
    if (bare === null || lead === undefined || reference === undefined) {
        return false;
    }
    const end = lead.length + reference.length;
    return getNamedReferenceSpans(clause.text, context.tracks).some(
        (span) => span.start === lead.length && span.end === end
    );
}

/**
 * Withdraws the last scope when the clause ends its percent list in a bare track name ("60% on Drums and
 * Vocals" may give Vocals 60%): the list is ambiguous, so it grounds no call.
 */
export function popScopeEndingInBareTrack(
    scopes: ActionPromptScope[],
    input: { clause: PromptClause; context: ProjectContext; continuesScope: boolean }
): void {
    if (input.continuesScope && endsPercentListInBareTrack(input.clause, scopes.at(-1), input.context)) {
        scopes.pop();
    }
}
