import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

/**
 * The words that put what follows in a time position: "at bar 9", "for 2 bars", "until the end". "to", "in" and
 * "on" are left out on purpose, as are "named" and "called": they introduce names and targets ("rename it to
 * "Intro bar 1"", "in "Verse 2""), so a quoted label after one is a name its own command takes, never a time.
 */
export const TIME_POSITION_PREPOSITIONS = [
    'at',
    'for',
    'from',
    'until',
    'till',
    'through',
    'thru',
    'after',
    'before',
    'during',
    'since',
    'by',
    'within',
    'over',
    'around',
] as const;

const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
const PREPOSITION = `${WORD_START}(?:${TIME_POSITION_PREPOSITIONS.join('|')})${WORD_END}`;
const DETERMINER = `${WORD_START}(?:the|a|an)${WORD_END}`;

/**
 * Matches text that ends right after a time preposition, "the" allowed between ("mute it at", "from the"): the
 * position of a figure or ordinal in a time position.
 */
export const ENDS_AFTER_TIME_PREPOSITION = new RegExp(`${PREPOSITION}(?:\\s+${WORD_START}the${WORD_END})?\\s*$`, 'iu');

/**
 * Matches text that ends after a time preposition followed by nothing but determiners and punctuation (no letter,
 * digit or masked name): the position of a quoted label in a time position, so `at the "bar 9"`, `at - "bar 9"`
 * and `at ("bar 9")` read as `at "bar 9"` does.
 */
export const ENDS_AFTER_TIME_PREPOSITION_AND_PUNCTUATION = new RegExp(
    `${PREPOSITION}(?:[^\\p{L}\\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]|${DETERMINER})*$`,
    'iu'
);

/** Matches text that opens on a time preposition, as a range read with its lead does: "through 16". */
export const STARTS_WITH_TIME_PREPOSITION = new RegExp(`^${PREPOSITION}`, 'iu');
