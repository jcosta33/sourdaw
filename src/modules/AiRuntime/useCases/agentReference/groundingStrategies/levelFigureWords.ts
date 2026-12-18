/** One number the prompt states, as the scope tokenizer found it. */
export type PromptNumber = {
    end: number;
    index: number;
    raw: string;
};

export const ARTICLES: ReadonlySet<string> = new Set(['a', 'an', 'the']);

/** Words that put the figure where the level should land. */
export const ABSOLUTE_CONNECTORS: ReadonlySet<string> = new Set(['at', 'to']);

/** Words that bind a figure as the starting state rather than the requested destination. */
export const SOURCE_CONNECTORS: ReadonlySet<string> = new Set(['from']);

/** Words that put the figure on the distance the level should move. */
export const RELATIVE_CONNECTORS: ReadonlySet<string> = new Set(['by', 'down', 'up']);

export const QUIETER_SUFFIXES: ReadonlySet<string> = new Set(['less', 'lower', 'quieter', 'softer']);

export const LOUDER_SUFFIXES: ReadonlySet<string> = new Set(['higher', 'hotter', 'louder', 'more']);

/** The direction and qualifier words a level clause states beside its figure. */
export const LEVEL_DIRECTION_WORDS: ReadonlySet<string> = new Set([
    ...RELATIVE_CONNECTORS,
    ...QUIETER_SUFFIXES,
    ...LOUDER_SUFFIXES,
]);

/** Words anywhere in the action scope that decide which way a figure with no adjacent cue moves. */
export const QUIETER_SCOPE_PHRASES: readonly string[] = [
    'attenuate',
    'cut',
    'drop',
    'lower',
    'quieter',
    'reduce',
    'softer',
    'turn down',
];

export const LOUDER_SCOPE_PHRASES: readonly string[] = ['boost', 'higher', 'hotter', 'louder', 'raise', 'turn up'];

/**
 * Range-automation verbs that move a level for a stretch of time: "dip the Vocals by 6 dB in the
 * chorus" lowers, "lift the Drum Bus by 1.5 dB" raises. They sign a figure here only; the
 * refinement grammar reads its own closed direction list.
 */
export const QUIETER_RANGE_VERBS: readonly string[] = ['dip', 'duck'];

export const LOUDER_RANGE_VERBS: readonly string[] = ['lift'];

/**
 * Words that soften where a level lands without turning it into a change: "to about 60%" still
 * lands at 60%. Normalized lowercase, space-joined.
 */
export const LANDING_HEDGE_PHRASES: readonly string[] = [
    'about',
    'around',
    'roughly',
    'approximately',
    'approx',
    'exactly',
    'precisely',
    'just',
    'only',
    'like',
    'nearly',
    'almost',
    'full',
    'max of',
    'maximum of',
    'minimum of',
    'no more than',
    'no less than',
    'not more than',
    'something like',
    'somewhere around',
];

/** "so it is 60%" names where the level lands. */
export const LANDING_COPULAS: readonly string[] = ['it is', 'it s', 'it will be', 'it ll be'];
