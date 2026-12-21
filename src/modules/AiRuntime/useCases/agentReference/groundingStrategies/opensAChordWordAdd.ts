import { NUMBER_WORDS } from './chordReaderParts';
import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';
import { LEADING_WORDS } from './opensAChordAdd';

/** Make and give are left out: "Make Chords louder" changes a thing called Chords and adds none. */
const ADD_VERB = 'add|insert|put|place|write|create';
const OBJECT_WORD = [
    'a',
    'an',
    'the',
    'some',
    'new',
    'more',
    'few',
    String.raw`\d+`,
    ...Object.keys(NUMBER_WORDS),
].join('|');
/** After the chord word, these make it part of the name of another thing ("chord notes", "chords track"). */
const OTHER_HEAD_NOUN = 'notes|track|bus|clip|group|channel|lane';

/**
 * Whether the segment opens with a verb of adding and the chord word is that verb's object, with nothing
 * between them but an article, a count, a root and a quality ("write two C minor chords").
 */
export function opensAChordWordAdd(segment: string): boolean {
    const { bareRoot, quality } = getChordVocabularyPatterns();
    const pattern = new RegExp(
        String.raw`^(?:${ADD_VERB})\s+(?:(?:${OBJECT_WORD}|${bareRoot.source}|${quality.source})(?![\p{L}\p{N}#♯♭])\s+)*chords?(?![\p{L}\p{N}])(?!\s+(?:${OTHER_HEAD_NOUN})(?![\p{L}\p{N}]))`,
        'iu'
    );
    return pattern.test(segment.replace(LEADING_WORDS, ''));
}
