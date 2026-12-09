import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { DECIBEL_UNIT_PATTERN } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { type LevelClause } from './levelClauseTypes';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { statesLevelRange } from './statesLevelRange';

type GroundingCatalogEntry = ReturnType<typeof getExecutableAppActionGroundingCatalog>[number];

const LEVEL_RANGE_OPENER = new RegExp(`\\b(?:${SECTION_RANGE_PREPOSITIONS.join('|')})\\b`, 'giu');
const FALLBACK_RANGE_OPENER = /\b(?:at|on)\b/giu;
const TRAILING_SEPARATORS = /[\s\-–—:/~*([]+$/u;

function hasLevelFigure(masked: string): boolean {
    return findPromptNumbers(masked).some(
        (number) => number.raw.endsWith('%') || DECIBEL_UNIT_PATTERN.test(masked.slice(number.end))
    );
}

function findFigureEnd(masked: string): number | null {
    let lastEnd: number | null = null;
    for (const number of findPromptNumbers(masked)) {
        if (number.raw.endsWith('%')) {
            lastEnd = number.end;
            continue;
        }
        const decibel = DECIBEL_UNIT_PATTERN.exec(masked.slice(number.end));
        if (decibel !== null) {
            lastEnd = number.end + decibel[0].length;
        }
    }
    return lastEnd;
}

function findRangeWithOpener(input: {
    clause: LevelClause;
    context: ProjectContext;
    entry: GroundingCatalogEntry;
    figureEnd: number;
    opener: RegExp;
}): string | null {
    const { clause, context, entry, figureEnd, opener } = input;
    const afterFigure = clause.masked.slice(figureEnd);
    for (const match of afterFigure.matchAll(opener)) {
        const cut = figureEnd + match.index;
        const rangeClause: LevelClause = {
            text: clause.text.slice(cut),
            masked: clause.masked.slice(cut),
        };
        const prefixMasked = clause.masked.slice(0, cut).replace(TRAILING_SEPARATORS, '');
        if (hasLevelFigure(prefixMasked) && statesLevelRange({ clause: rangeClause, context, entry })) {
            return rangeClause.text.trim();
        }
    }
    return null;
}

/**
 * When a `setTrackGain` clause carrying a target and a level figure (`%` or `dB`) fails level reading
 * because a trailing range or song-stretch phrase ("in the chorus", "from bar 5") limits it to part of
 * the song, returns that trailing range phrase so the refusal can name it.
 */
export function findInlineLevelRange(input: {
    actionName: string;
    clause: LevelClause;
    context: ProjectContext;
    entry: GroundingCatalogEntry | undefined;
}): string | null {
    const { actionName, clause, context, entry } = input;
    if (actionName !== 'setTrackGain' || entry === undefined || !hasLevelFigure(clause.masked)) {
        return null;
    }
    const figureEnd = findFigureEnd(clause.masked);
    if (figureEnd === null) {
        return null;
    }
    return (
        findRangeWithOpener({ clause, context, entry, figureEnd, opener: LEVEL_RANGE_OPENER }) ??
        findRangeWithOpener({ clause, context, entry, figureEnd, opener: FALLBACK_RANGE_OPENER })
    );
}
