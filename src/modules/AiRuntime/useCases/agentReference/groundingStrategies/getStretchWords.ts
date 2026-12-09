import { type ProjectContext } from '../../../models/ProjectContext';
import { CONNECTIVE_WORDS } from '../protectionObjectForms';

import { SONG_SECTION_NOUNS } from './levelClauseWords';
import { SECTION_RANGE_PREPOSITIONS } from './sectionRangePrepositions';
import { splitPhraseWords } from './splitPhraseWords';

const NON_STRETCH_FUNCTION_WORDS: ReadonlySet<string> = new Set([
    ...CONNECTIVE_WORDS,
    ...SECTION_RANGE_PREPOSITIONS,
    'it',
    'is',
    'as',
    'me',
]);

/**
 * The words that name a stretch of the song: a kind of section ("the chorus") and substantive words
 * from the project's own section and marker names ("the big moment"), excluding function words.
 */
export function getStretchWords(context: ProjectContext): ReadonlySet<string> {
    const sectionNames = context.sections?.map((section) => section.name) ?? [];
    const markerNames = context.markers?.map((marker) => marker.name) ?? [];
    const placeNames = [...sectionNames, ...markerNames];
    const placeWords = splitPhraseWords(placeNames).filter(
        (word) => word.length > 0 && !NON_STRETCH_FUNCTION_WORDS.has(word)
    );
    return new Set([...SONG_SECTION_NOUNS, ...placeWords]);
}
