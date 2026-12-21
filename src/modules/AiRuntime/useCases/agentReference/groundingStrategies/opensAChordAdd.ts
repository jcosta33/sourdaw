import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import { OPENING_REQUEST_VERB } from './chordRequestVerbs';
import { getChordVocabularyPatterns, POSITION_NUMBER } from './getChordVocabularyPatterns';

export const LEADING_WORDS =
    /^(?:(?:and then|then|and|also|now|next|ok|okay|please|can you|could you|would you)\s+)*/iu;
/**
 * The first word of the object: a root letter in either case past one article, with an optional accidental
 * and an optional attached worded chord suffix such as m or maj7. A bare digit suffix (G7) is also a note
 * and octave, which a plan that adds no chord is never asked for ("G7 observations" pin it), so it is no root.
 */
const ROOT_WORD =
    /^(?<article>an?\s+)?(?<letter>[a-g])(?<accidental>[#♯♭])?(?<suffix>(?:maj|min|dim|aug|sus|add|m)\d*)?(?![\p{L}\p{N}#♯♭])/iu;
/** A root directly followed by any point phrase ("at bar two", "on beat 4", "at the start") is placed. */
const POSITION_RIGHT_AFTER = new RegExp(`^\\s+${CHORD_POSITION_PREPOSITION}\\s+[\\p{L}\\p{N}]`, 'iu');
const POSITION_LATER = new RegExp(`\\s${CHORD_POSITION_PREPOSITION}\\s+(?:beats?|bars?)\\s+${POSITION_NUMBER}`, 'iu');
const CHORD_WORD_RIGHT_AFTER = /^\s+chords?\b/iu;

/** The letter "a" alone: no article before it, no accidental and no suffix after it. */
function isBareA(groups: Readonly<Record<string, string | undefined>>): boolean {
    const { article, letter, accidental, suffix } = groups;
    return letter?.toLowerCase() === 'a' && article === undefined && accidental === undefined && suffix === undefined;
}

/**
 * Whether the segment opens with a request verb (add, insert, put, place, write ...) and then names a chord by its root letter, in either
 * case: the letter is the first word of the object (past one article), and a quality word, a chord suffix or
 * a position at or on a bar or beat directly follows it. The letter "a" with no article before it is
 * ambiguous with the article itself, so it counts only with a quality word and a position both. A root
 * letter later in the segment ("add a marker named B at bar 2") is a name, never a chord.
 */
export function opensAChordAdd(segment: string): boolean {
    const afterLeading = segment.replace(LEADING_WORDS, '');
    const verb = OPENING_REQUEST_VERB.exec(afterLeading);
    if (verb === null) {
        return false;
    }
    const object = afterLeading.slice(verb[0].length);
    const root = ROOT_WORD.exec(object);
    if (root?.groups === undefined) {
        return false;
    }
    const after = object.slice(root[0].length);
    const hasQuality = getChordVocabularyPatterns().afterRoot.test(after) && !CHORD_WORD_RIGHT_AFTER.test(after);
    if (isBareA(root.groups)) {
        return hasQuality && POSITION_LATER.test(after);
    }
    const { suffix } = root.groups;
    return suffix !== undefined || hasQuality || POSITION_RIGHT_AFTER.test(after);
}
