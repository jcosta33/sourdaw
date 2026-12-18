import { type ProjectContext } from '../../../models/ProjectContext';
import { refinementCourtesy } from '../refinementCourtesy';

import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';
import { PERCENT_FIGURE_SOURCE } from './percentFigureSource';
import { type PromptClause } from './promptScope';
import { readPercentListMember } from './readPercentListMember';

const PERCENT_FIGURE = new RegExp(PERCENT_FIGURE_SOURCE, 'gu');

function isStrictCourtesy(clause: PromptClause): boolean {
    return (
        !clause.masked.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
        refinementCourtesy.strict.has(normalizePromptText(clause.masked))
    );
}

/** The one track the first clause levels at exactly one percent figure, and that figure, or null. */
function readHead(clause: PromptClause, context: ProjectContext): { percent: number; trackId: string } | null {
    const spans = getNamedReferenceSpans(clause.text, context.tracks);
    const figures = clause.masked.match(PERCENT_FIGURE) ?? [];
    const trackId = spans[0]?.id;
    const figure = figures[0];
    if (spans.length !== 1 || figures.length !== 1 || trackId === undefined || figure === undefined) {
        return null;
    }
    // The master's level is its own fader, never a track a percent list counts.
    if (context.tracks.find((track) => track.id === trackId)?.kind === 'master') {
        return null;
    }
    return { percent: Number.parseFloat(figure), trackId };
}

/**
 * The percent figure each track of a pure percent list states, or null when the whole request is no such
 * list (or the action is not a track gain): a head clause stating one percent figure for one track, then
 * only members, each one percent figure for one other whole-named track, or strict courtesy, with at least
 * one member that states its figure before its track. The master is never a member. Only in such a list
 * does a figure-first member continue the head's percent level onto its own track.
 */
export function readsPurePercentList(
    actionName: string,
    clauses: readonly PromptClause[],
    context: ProjectContext
): ReadonlyMap<string, number> | null {
    if (actionName !== 'setTrackGain') {
        return null;
    }
    const [head, ...rest] = clauses;
    const stated = head === undefined ? null : readHead(head, context);
    if (stated === null) {
        return null;
    }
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
