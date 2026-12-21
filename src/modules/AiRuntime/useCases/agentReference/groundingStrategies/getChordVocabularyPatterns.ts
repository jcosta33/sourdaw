import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import { getChordVocabulary, NUMBER_WORDS } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { longestFirst } from './longestFirst';

const NOTE_BOUNDARY = String.raw`\p{L}\p{N}#♯♭`;
/** What a bare root spelling may carry directly after it to name a chord: Dm, Am7, Cmaj7, Gsus4. */
const CHORD_WORD_SUFFIX = String.raw`(?:maj|min|dim|aug|sus|add|m)\d*`;
/** The same, or a bare number, as in G7: a number alone also names a note and its octave (C4, G4). */
const CHORD_SUFFIX = String.raw`(?:${CHORD_WORD_SUFFIX}|\d+)`;

/** The number a position states: a digit, or a spelled number the chord readers resolve. */
export const POSITION_NUMBER = String.raw`(?:\d|(?:${Object.keys(NUMBER_WORDS).join('|')})(?![\p{L}\p{N}]))`;

/** The patterns that find chord vocabulary in free text, built from the one vocabulary the descriptor publishes. */
export function getChordVocabularyPatterns() {
    const { names, phrases } = getChordVocabulary();
    const roots = longestFirst(names.flat()).map(escapeRegExp).join('|');
    const qualities = longestFirst(Object.values(phrases).flat())
        .map((phrase) =>
            phrase
                .split(' ')
                .map(escapeRegExp)
                .join(String.raw`\s+`)
        )
        .join('|');
    return {
        /** A root spelling in exactly its case, standing alone as a word. */
        bareRoot: new RegExp(`(?<![${NOTE_BOUNDARY}])(?:${roots})(?![${NOTE_BOUNDARY}])`, 'gu'),
        /** A root spelling in exactly its case that a chord suffix closes: Dm, G7, Cmaj7. */
        suffixedRoot: new RegExp(`(?<![${NOTE_BOUNDARY}])(?:${roots})${CHORD_SUFFIX}(?![\\p{L}\\p{N}])`, 'u'),
        /** A root spelling that a worded chord suffix closes, which no note name carries: Dm, Am7, Cmaj7. */
        shorthandRoot: new RegExp(
            `(?<![${NOTE_BOUNDARY}])(?<root>${roots})${CHORD_WORD_SUFFIX}(?![\\p{L}\\p{N}])`,
            'u'
        ),
        quality: new RegExp(`(?<![\\p{L}\\p{N}])(?:${qualities})(?![\\p{L}\\p{N}])`, 'iu'),
        afterRoot: new RegExp(`^\\s+(?:(?:${qualities})(?![\\p{L}\\p{N}])|chords?\\b)`, 'iu'),
        afterRootPosition: new RegExp(
            `^\\s+${CHORD_POSITION_PREPOSITION}\\s+(?:beats?|bars?)\\s+${POSITION_NUMBER}`,
            'iu'
        ),
    };
}
