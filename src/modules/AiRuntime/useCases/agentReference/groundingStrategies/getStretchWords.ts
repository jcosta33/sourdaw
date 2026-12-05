import { type ProjectContext } from '../../../models/ProjectContext';

import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { splitPhraseWords } from './splitPhraseWords';

/**
 * The words that name a stretch of the song: a kind of section ("the chorus") and each word of the
 * project's own section and marker names ("the big moment").
 */
export function getStretchWords(context: ProjectContext): ReadonlySet<string> {
    const sectionNames = context.sections?.map((section) => section.name) ?? [];
    const markerNames = context.markers?.map((marker) => marker.name) ?? [];
    const placeNames = [...sectionNames, ...markerNames];
    return new Set([...SONG_SECTION_NOUNS, ...splitPhraseWords(placeNames)].filter((word) => word.length > 0));
}
