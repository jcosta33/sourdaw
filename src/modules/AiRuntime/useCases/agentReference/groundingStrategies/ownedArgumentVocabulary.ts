/**
 * The closed vocabulary a segment owned by another command may use after the words that open the
 * command. Any other word could carry a chord, a position or a change to something already added, so it
 * leaves the segment unowned. Names, quotations, numbers and units' figures are removed before the words
 * are read. Widen the list one word at a time, with a row that shows the word hides nothing.
 */
export const OWNED_ARGUMENT_WORDS: ReadonlySet<string> = new Set([
    'on',
    'off',
    'to',
    'by',
    'at',
    'from',
    'in',
    'into',
    'of',
    'for',
    'the',
    'a',
    'an',
    'and',
    'track',
    'tracks',
    'bus',
    'clip',
    'marker',
    'volume',
    'gain',
    'level',
    'pan',
    'tempo',
    'beat',
    'beats',
    'bar',
    'bars',
    'left',
    'right',
    'center',
]);

/**
 * Unit words. One is the command's own only directly after a figure ("3 dB", "100 bpm"), where it folds into
 * the figure; anywhere else it is unread, since "Db" or "A" there may be a chord root.
 */
export const UNIT_WORDS: ReadonlySet<string> = new Set(['db', 'hz', 'khz', 'ms', 'bpm', 'percent', '%']);

/** Kind nouns that a name written bare directly after them belongs to ("marker B", "track Bass"). */
export const NAMED_KIND_NOUNS: ReadonlySet<string> = new Set(['track', 'bus', 'clip', 'marker']);

/** Courtesy and sequencing words that may stand before the command's own words. */
export const OWNED_OPENER_WORDS: ReadonlySet<string> = new Set([
    'please',
    'can',
    'could',
    'would',
    'you',
    'kindly',
    'just',
    'now',
    'also',
    'then',
    'and',
    'next',
    'ok',
    'okay',
]);

/** Words an article may not stand directly before: "a" there is a chord root ("a at beat 8"), not an article. */
export const WORDS_AFTER_ROOT: ReadonlySet<string> = new Set([
    'on',
    'off',
    'to',
    'by',
    'at',
    'from',
    'in',
    'into',
    'of',
    'for',
]);
