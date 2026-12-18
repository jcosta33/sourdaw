import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

/**
 * The words that put what follows in a time position: "at bar 9", "for 2 bars", "until the end", "between 13 and
 * 15". "to", "in" and "on" are left out on purpose, as are "named" and "called": they introduce names and targets
 * ("rename it to "Intro bar 1"", "in "Verse 2""), so a quoted label after one is a name its own command takes,
 * never a time, unless no called command takes a name or label (`QUOTED_NAME_INTRODUCERS`).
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
    'between',
] as const;

/**
 * The words that put a bare figure or ordinal in a time position without putting a quoted label there: "on the
 * 13th", "in 13". A figure has no name to take, so these join the time prepositions for figures alone.
 */
export const FIGURE_ONLY_PREPOSITIONS = ['on', 'in'] as const;

/**
 * The words that introduce a name or target, after which a quoted label is a stated time only when no called
 * command takes a name or label argument and its whole content is a time phrase.
 */
const QUOTED_NAME_INTRODUCERS = ['to', 'on', 'in'] as const;

/**
 * The hedges that may stand between a time preposition and its figure or quote: "at about 13", "at nearly 13",
 * "at approx. 13". A hedge may close on a full stop, as an abbreviation does.
 */
export const POSITION_HEDGES = [
    'about',
    'around',
    'approximately',
    'approx',
    'roughly',
    'nearly',
    'almost',
    'like',
    'exactly',
    'precisely',
    'circa',
    'ca',
] as const;

/** The signs that may stand right before a figure in a time position: "at #13", "at ~13". */
const POSITION_SIGNS = '[#~≈]';

const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;

function wordAlternatives(words: readonly string[]): string {
    return `${WORD_START}(?:${words.join('|')})${WORD_END}`;
}

const PREPOSITION = wordAlternatives(TIME_POSITION_PREPOSITIONS);
const FIGURE_PREPOSITION = wordAlternatives([...TIME_POSITION_PREPOSITIONS, ...FIGURE_ONLY_PREPOSITIONS]);
const NAME_INTRODUCER = wordAlternatives(QUOTED_NAME_INTRODUCERS);
const HEDGE = wordAlternatives(POSITION_HEDGES);
const DETERMINER = wordAlternatives(['the', 'a', 'an']);
const THE = wordAlternatives(['the']);

/** What may stand between a preposition and a quoted label: a determiner, a hedge or non-letter punctuation. */
const BEFORE_QUOTE = `(?:[^\\p{L}\\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]|${DETERMINER}|${HEDGE})*$`;

/**
 * Matches text that ends right after a time preposition, or "on" or "in", with a hedge, "the" and a sign allowed
 * between ("mute it at", "from the", "at about", "at approx.", "at #", "at ~"): the position of a figure or
 * ordinal in a time position.
 */
export const ENDS_AFTER_TIME_PREPOSITION = new RegExp(
    `${FIGURE_PREPOSITION}(?:\\s+${HEDGE}\\.?)?(?:\\s+${THE})?\\s*${POSITION_SIGNS}?\\s*$`,
    'iu'
);

/**
 * Matches text that ends after a time preposition followed by nothing but determiners, hedges and punctuation (no
 * letter, digit or masked name): the position of a quoted label in a time position, so `at the "bar 9"`,
 * `at - "bar 9"`, `at ("bar 9")` and `at about "bar 9"` read as `at "bar 9"` does.
 */
export const ENDS_AFTER_TIME_PREPOSITION_AND_PUNCTUATION = new RegExp(`${PREPOSITION}${BEFORE_QUOTE}`, 'iu');

/** Matches text that ends after "to", "on" or "in" followed by nothing but determiners, hedges and punctuation. */
export const ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION = new RegExp(`${NAME_INTRODUCER}${BEFORE_QUOTE}`, 'iu');

/** Matches text that opens on a time preposition, as a range read with its lead does: "through 16". */
export const STARTS_WITH_TIME_PREPOSITION = new RegExp(`^${PREPOSITION}`, 'iu');
