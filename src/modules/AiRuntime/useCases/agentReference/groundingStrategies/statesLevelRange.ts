import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { findRangePhrases } from './findRangePhrases';
import { getLevelClauseWords } from './getLevelClauseWords';
import { getStretchWords } from './getStretchWords';
import { type LevelClause } from './levelClauseTypes';
import { MUSICAL_TIME_PATTERN } from './musicalTimePattern';
import { namesStretchOfSong } from './namesStretchOfSong';
import { readTokens } from './readTokens';

type GroundingCatalogEntry = ReturnType<typeof getExecutableAppActionGroundingCatalog>[number];

/**
 * Whether a clause limits a level to part of the song: it states a unit of musical time, a range
 * ("over 4 bars", "in <section>") or a stretch of the song ("in the chorus").
 */
export function statesLevelRange(input: {
    clause: LevelClause;
    context: ProjectContext;
    entry: GroundingCatalogEntry;
}): boolean {
    const { clause, context, entry } = input;
    return (
        MUSICAL_TIME_PATTERN.test(clause.masked) ||
        findRangePhrases(clause.text, context).length > 0 ||
        namesStretchOfSong(
            readTokens(clause, 0, clause.masked.length, context),
            getStretchWords(context),
            getLevelClauseWords(entry, clause.masked)
        )
    );
}
