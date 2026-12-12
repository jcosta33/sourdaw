import { type ProjectContext } from '../../../models/ProjectContext';

import { findRangePhrases, type RangeBeats } from './findRangePhrases';
import { type StatedRangeRefusal } from './readStatedRangeBeats';

/**
 * The beats a timeline edit's statement gives its one range, the musical range law's refusal of it, or null when
 * it states none or several. Only the range is read here. Whether the rest of the clause may stand is decided by
 * the whole-request time-phrase guard alone, through its token classification (masked names, whole-word figures,
 * anchors), so a word that states no time ("please", "could you", "right") never changes the reading, and a word
 * that states one ("twice", "for 2 seconds") is the guard's to refuse.
 */
export function readStatedTimelineEditRange(
    statement: string,
    context: ProjectContext
): RangeBeats | StatedRangeRefusal | null {
    const phrases = findRangePhrases(statement, context);
    const [phrase] = phrases;
    if (phrases.length !== 1 || phrase === undefined) {
        return null;
    }
    return 'refusal' in phrase ? { refusal: phrase.refusal } : phrase;
}
