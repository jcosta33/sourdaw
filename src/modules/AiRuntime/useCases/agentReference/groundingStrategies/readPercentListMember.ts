import { type ProjectContext } from '../../../models/ProjectContext';

import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type PromptClause } from './promptScope';
import { readWholeNamedTrackId } from './readWholeNamedTrackId';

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
    const figureFirstTrackId = readWholeNamedTrackId(clause, FIGURE_FIRST_MEMBER, context);
    if (figureFirstTrackId !== null) {
        return { figureFirst: true, percent: readStatedPercent(clause), trackId: figureFirstTrackId };
    }
    const nameFirstTrackId = readWholeNamedTrackId(clause, NAME_FIRST_MEMBER, context);
    if (nameFirstTrackId === null) {
        return null;
    }
    return { figureFirst: false, percent: readStatedPercent(clause), trackId: nameFirstTrackId };
}
