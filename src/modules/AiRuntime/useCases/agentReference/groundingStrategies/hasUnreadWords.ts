import { STRAY_QUANTITY } from './chordReaderParts';
import { WORD } from './chordResidue';
import { hasUnreadMark } from './hasUnreadMark';

/**
 * The only words a chord clause may keep once its intent, roots, qualities, positions and lengths are
 * read. An allow-list: any other word may change what the clause asks for ("remove", "not", "twice",
 * "another", "until"), so a clause holding one is not read at all.
 */
const FILLER_WORDS = new Set([
    'add',
    'insert',
    'place',
    'a',
    'an',
    'the',
    'at',
    'on',
    'in',
    'chord',
    'chords',
    'and',
    'then',
    'for',
    'please',
    'could',
    'can',
    'would',
    'you',
    'kindly',
]);

/**
 * Whether the text holds a mark outside the read set, or a word that is neither filler nor a quantity the length reader
 * already judges.
 */
export function hasUnreadWords(text: string): boolean {
    return (
        hasUnreadMark(text) ||
        (text.match(WORD) ?? []).some((word) => !FILLER_WORDS.has(word.toLowerCase()) && !STRAY_QUANTITY.test(word))
    );
}
