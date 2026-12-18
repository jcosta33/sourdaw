import { type ProjectContext } from '../../../models/ProjectContext';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type PromptClause } from './promptScope';

const FIGURE = PERCENT_FIGURE_SOURCE;
const REFERENCE = `${PROJECT_REFERENCE_MASK_GLYPH}+`;

/** "N% on|for [the] <Track> [track]": a member that states its figure before the track it levels. */
const FIGURE_FIRST_MEMBER = new RegExp(
    String.raw`^\s*(?:and\s+)?${FIGURE}\s+(?:on|for)\s+(?:the\s+)?(${REFERENCE})(?:\s+track)?\s*$`,
    'iu'
);

/** "[and] [the] <Track> [track] to|at N%": a member that names its track first. */
const NAME_FIRST_MEMBER = new RegExp(
    String.raw`^\s*(?:and\s+)?(?:the\s+)?(${REFERENCE})(?:\s+track)?\s+(?:at|to)\s+${FIGURE}\s*$`,
    'iu'
);

/** The one project track a member clause names by whole name, or null when the clause is not exactly that member. */
function readNamedTrackId(clause: PromptClause, pattern: RegExp, context: ProjectContext): string | null {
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
    // The master's level is its own fader, never a track a percent list counts.
    return context.tracks.find((track) => track.id === span.id)?.kind === 'master' ? null : span.id;
}

/** The percent figure a member clause states, as the number before its percent sign ("60 %" is 60). */
function readStatedPercent(clause: PromptClause): number {
    return Number.parseFloat(new RegExp(PERCENT_FIGURE_SOURCE, 'u').exec(clause.masked)?.[0] ?? '');
}

/**
 * The member of a percent list a clause is: exactly one percent figure and one whole-named track, with no other
 * words but an optional leading "and", "the" and a trailing "track". The figure stands either before the track
 * ("60% on Drums") or after it ("Drums to 60%"). The master is never a member.
 */
export function readPercentListMember(
    clause: PromptClause,
    context: ProjectContext
): { figureFirst: boolean; percent: number; trackId: string } | null {
    const figureFirstTrackId = readNamedTrackId(clause, FIGURE_FIRST_MEMBER, context);
    if (figureFirstTrackId !== null) {
        return { figureFirst: true, percent: readStatedPercent(clause), trackId: figureFirstTrackId };
    }
    const nameFirstTrackId = readNamedTrackId(clause, NAME_FIRST_MEMBER, context);
    if (nameFirstTrackId === null) {
        return null;
    }
    return { figureFirst: false, percent: readStatedPercent(clause), trackId: nameFirstTrackId };
}
