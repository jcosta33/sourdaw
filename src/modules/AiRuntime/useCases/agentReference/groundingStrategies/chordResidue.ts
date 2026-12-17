import { isNegatedIntent } from './isNegatedIntent';
import { STRAY_QUANTITY } from './chordReaderParts';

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
    'chord',
    'chords',
    'and',
    'then',
    'for',
    'lasting',
    'long',
    'please',
    'could',
    'can',
    'would',
    'you',
    'kindly',
]);

const WORD = /[\p{L}\p{N}]+/gu;

/** Whether the text holds a word that is neither filler nor a quantity the length reader already judges. */
export function hasUnreadWords(text: string): boolean {
    return (text.match(WORD) ?? []).some((word) => !FILLER_WORDS.has(word.toLowerCase()) && !STRAY_QUANTITY.test(word));
}

/** Whether the words before a chord request negate it, read by the one negation reader the planner uses. */
export function isNegatedBefore(prefix: string): boolean {
    return isNegatedIntent(`${prefix} add chord`, 'add chord');
}
