import { NUMBER_WORDS } from './chordReaderParts';
import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';

const LEADING_WORDS = /^(?:(?:and then|then|and|also|now|next|ok|okay|please|can you|could you|would you)\s+)*/iu;
const ADD_VERB = /^(?:add|insert|place|put|write)\s+/iu;
const DETERMINER = ['a', 'an', 'some', 'new', String.raw`\d+`, ...Object.keys(NUMBER_WORDS)].join('|');
const AT_OR_ON = 'at|on|in|from|for';

/**
 * Whether the text opens with a request to add a chord the request words as one: a verb of adding, then a root
 * and the chord word, or a determiner and the chord word, or "chords" at a beat or bar. Any other word directly
 * after the chord word ("chord track", "chords to ...") makes it something else. A root is read in exactly the
 * case the vocabulary spells it, so it has a pattern of its own without the case-insensitive flag.
 */
export function opensAChordWordAdd(text: string): boolean {
    const opening = text.replace(LEADING_WORDS, '');
    const verb = ADD_VERB.exec(opening);
    if (verb === null) {
        return false;
    }
    const object = opening.slice(verb[0].length);
    return addsARootedChord(object) || addsAnUnrootedChord(object);
}

/** "a C minor chord", "C, F and G chords". */
function addsARootedChord(object: string): boolean {
    const { bareRoot, quality } = getChordVocabularyPatterns();
    const root = bareRoot.source;
    const roots = new RegExp(
        String.raw`^(?:[Aa][Nn]?\s+)?${root}(?:(?:\s*,\s*(?:[Aa][Nn][Dd]\s+)?|\s+[Aa][Nn][Dd]\s+)${root})*`,
        'u'
    ).exec(object);
    if (roots === null) {
        return false;
    }
    const chordWord = new RegExp(
        String.raw`^\s+(?:(?:${quality.source})\s+)?chords?(?![\p{L}\p{N}])(?=\s*(?:$|[.,;:!?…()\[\]{}–—]|(?:and|then|but|${AT_OR_ON})(?![\p{L}\p{N}])))`,
        'iu'
    );
    return chordWord.test(object.slice(roots[0].length));
}

/** "a minor chord", "two chords at bar 3", "chords on beat 1". */
function addsAnUnrootedChord(object: string): boolean {
    const { quality } = getChordVocabularyPatterns();
    const determined = new RegExp(
        String.raw`^(?:${DETERMINER})\s+(?:(?:${quality.source})\s+)?chords?(?![\p{L}\p{N}])(?=\s*(?:$|[.!?]|(?:${AT_OR_ON})(?![\p{L}\p{N}])))`,
        'iu'
    );
    const placed = /^chords(?=\s+(?:at|on)\s+(?:beats?|bars?)(?![\p{L}\p{N}]))/iu;
    return determined.test(object) || placed.test(object);
}
