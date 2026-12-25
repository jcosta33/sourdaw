import { type ProjectContext } from '../../../models/ProjectContext';
import { refinementCourtesy } from '../refinementCourtesy';

import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type PromptClause } from './promptScope';
import { readPercentListMember } from './readPercentListMember';
import { readWholeNamedTrackId } from './readWholeNamedTrackId';

function isStrictCourtesy(clause: PromptClause): boolean {
    return (
        !clause.masked.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
        refinementCourtesy.strict.has(normalizePromptText(clause.masked))
    );
}

const FIGURE = PERCENT_FIGURE_SOURCE;
const REFERENCE = `${PROJECT_REFERENCE_MASK_GLYPH}+`;
const LEVEL_NOUN = '(?:volume|level|gain|fader)';

/** "[please] set the <level noun> to N% on|for [the] <Track> [track]". */
const NOUN_FIRST_HEAD = new RegExp(
    String.raw`^\s*(?:please\s+)?set\s+the\s+${LEVEL_NOUN}\s+to\s+${FIGURE}\s+(?:on|for)\s+(?:the\s+)?(${REFERENCE})(?:\s+track)?\s*$`,
    'iu'
);

/** "[please] set [the] <Track>['s] [track] <level noun> to N%". */
const TRACK_FIRST_HEAD = new RegExp(
    String.raw`^\s*(?:please\s+)?set\s+(?:the\s+)?(${REFERENCE})(?:['’]s|['’])?(?:\s+track)?\s+${LEVEL_NOUN}\s+to\s+${FIGURE}\s*$`,
    'iu'
);

/**
 * The track the first clause levels and the one percent figure it states, or null. The clause must be exactly
 * one of two plain statements of an absolute level, so a relative, comparative, bounded, ranged, clip or
 * otherwise qualified head ("turn Vocals down 30%", "at least 75%") never turns the members into absolute levels.
 */
function readHead(clause: PromptClause, context: ProjectContext): { percent: number; trackId: string } | null {
    const trackId =
        readWholeNamedTrackId(clause, NOUN_FIRST_HEAD, context) ??
        readWholeNamedTrackId(clause, TRACK_FIRST_HEAD, context);
    const figure = new RegExp(FIGURE, 'u').exec(clause.masked)?.[0];
    if (trackId === null || figure === undefined) {
        return null;
    }
    return { percent: Number.parseFloat(figure), trackId };
}

/**
 * The percent figure each track of a pure percent list states, or null when the whole request is no such
 * list (or the action is not a track gain): optional leading strict courtesy clauses, a head clause stating
 * one percent figure for one track, then only members, each one percent figure for one other whole-named
 * track, or strict courtesy, with at least one member that states its figure before its track. The master
 * is never a member. Only in such a list does a figure-first member continue the head's percent level onto
 * its own track.
 */
export function readsPurePercentList(
    actionName: string,
    clauses: readonly PromptClause[],
    context: ProjectContext
): ReadonlyMap<string, number> | null {
    if (actionName !== 'setTrackGain') {
        return null;
    }
    const headIndex = clauses.findIndex((clause) => !isStrictCourtesy(clause));
    if (headIndex < 0) {
        return null;
    }
    const head = clauses[headIndex];
    const stated = head === undefined ? null : readHead(head, context);
    if (stated === null) {
        return null;
    }
    const rest = clauses.slice(headIndex + 1);
    const percents = new Map([[stated.trackId, stated.percent]]);
    let hasFigureFirstMember = false;
    for (const clause of rest) {
        if (isStrictCourtesy(clause)) {
            continue;
        }
        const member = readPercentListMember(clause, context);
        if (member === null || percents.has(member.trackId)) {
            return null;
        }
        percents.set(member.trackId, member.percent);
        hasFigureFirstMember ||= member.figureFirst;
    }
    return hasFigureFirstMember ? percents : null;
}
