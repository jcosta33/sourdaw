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

/** The one track the first clause levels at exactly one percent figure, or null. */
function readHeadTrackId(clause: PromptClause, context: ProjectContext): string | null {
    const spans = getNamedReferenceSpans(clause.text, context.tracks);
    const figures = clause.masked.match(PERCENT_FIGURE) ?? [];
    return spans.length === 1 && figures.length === 1 ? (spans[0]?.id ?? null) : null;
}

/**
 * Whether the whole request is a pure percent list: a head clause stating one percent figure for one track,
 * then only members, each one percent figure for one other whole-named track, or strict courtesy, with at
 * least one member that states its figure before its track. Only in such a list does a figure-first member
 * continue the head's percent level onto its own track.
 */
export function readsPurePercentList(
    actionName: string,
    clauses: readonly PromptClause[],
    context: ProjectContext
): boolean {
    if (actionName !== 'setTrackGain') {
        return false;
    }
    const [head, ...rest] = clauses;
    const headTrackId = head === undefined ? null : readHeadTrackId(head, context);
    if (headTrackId === null) {
        return false;
    }
    const trackIds = new Set([headTrackId]);
    let hasFigureFirstMember = false;
    for (const clause of rest) {
        if (isStrictCourtesy(clause)) {
            continue;
        }
        const member = readPercentListMember(clause, context);
        if (member === null || trackIds.has(member.trackId)) {
            return false;
        }
        trackIds.add(member.trackId);
        hasFigureFirstMember ||= member.figureFirst;
    }
    return hasFigureFirstMember;
}
