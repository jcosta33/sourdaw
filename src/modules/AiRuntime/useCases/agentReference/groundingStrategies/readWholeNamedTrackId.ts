import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { type PromptClause } from './promptScope';

/**
 * The one project track a clause names by whole name where the pattern's first group matches, or null when the
 * pattern does not match or the clause names another track as well. The master is never read as one, since its
 * level is its own fader and no track list counts it.
 */
export function readWholeNamedTrackId(clause: PromptClause, pattern: RegExp, context: ProjectContext): string | null {
    const match = pattern.exec(clause.masked);
    const reference = match?.[1];
    if (match === null || reference === undefined) {
        return null;
    }
    const start = match.index + match[0].indexOf(reference);
    const spans = getNamedReferenceSpans(clause.text, context.tracks);
    const span = spans.find((candidate) => candidate.start === start && candidate.end === start + reference.length);
    if (spans.length !== 1 || span === undefined) {
        return null;
    }
    return context.tracks.find((track) => track.id === span.id)?.kind === 'master' ? null : span.id;
}
