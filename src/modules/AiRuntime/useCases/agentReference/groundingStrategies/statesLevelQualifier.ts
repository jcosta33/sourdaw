import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';
import { refinementActionWords } from '../refinementActionWords';

import { findRangePhrases } from './findRangePhrases';
import { getLevelClauseWords } from './getLevelClauseWords';
import { getStretchWords } from './getStretchWords';
import { type LevelClause } from './levelClauseTypes';
import { MUSICAL_TIME_PATTERN } from './musicalTimePattern';
import { namesStretchOfSong } from './namesStretchOfSong';
import { normalizePromptText } from './normalizePromptText';
import { readCutOffRemark } from './readCutOffRemark';
import { readTokens } from './readTokens';

type GroundingCatalogEntry = ReturnType<typeof getExecutableAppActionGroundingCatalog>[number];

/**
 * Whether a clause standing on its own after a level clause, the splitter having cut it off, qualifies or
 * withdraws that level: it states a unit of musical time, a range or a stretch of the song ("in the
 * chorus", "over 4 bars"), a restriction word ("only for now") or a retraction ("forget that"). Such a
 * clause says where, when or whether the level applies, which the level clause before it does not state.
 * A figure alone ("Master up 2 dB") continues the level, and a negation that is no retraction ("but
 * not in the Bridge", "except for the Intro") or a protection ("leave Bass alone") is an exception the protection readers own, so neither
 * qualifies it here.
 */
export function statesLevelQualifier(input: {
    clause: LevelClause;
    context: ProjectContext;
    entry: GroundingCatalogEntry;
}): boolean {
    const { clause, context, entry } = input;
    const remark = readCutOffRemark(clause);
    if (remark !== 'other') {
        return remark === 'retracts';
    }
    const stretchWords = getStretchWords(context);
    const levelWords = getLevelClauseWords(entry, clause.masked);
    return (
        MUSICAL_TIME_PATTERN.test(clause.masked) ||
        findRangePhrases(clause.text, context).length > 0 ||
        namesStretchOfSong(readTokens(clause, 0, clause.masked.length, context), stretchWords, levelWords) ||
        refinementActionWords.levelRestrictionWords.test(normalizePromptText(clause.masked))
    );
}
