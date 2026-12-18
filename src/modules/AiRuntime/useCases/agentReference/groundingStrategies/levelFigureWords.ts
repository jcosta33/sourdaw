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
 * Words that say the figure names where the level lands, or that a new clause states a level.
 * A change word governs a later figure only until one of these intervenes: "to 60%" and "so it
 * reads 60%" are landings, however the verb before them moves the level.
 */
export const LEVEL_LANDING_WORDS: ReadonlySet<string> = new Set([
    'to',
    'at',
    'into',
    'onto',
    'from',
    'so',
    'until',
    'till',
    'making',
    'leaving',
    'where',
    'which',
    'when',
    'while',
    'is',
    'are',
    'was',
    'be',
    'reads',
    'sits',
    'hits',
    'becomes',
    'lands',
    'stays',
    'shows',
    'measures',
    'currently',
    'set',
    'make',
    'put',
    'keep',
]);

/**
 * Inflected change verbs and change nouns that govern a later percent figure as single words:
 * "volume lowered 5%", "should be dropped 5%", "a reduction of 5%". Only the percent reader
 * reads this table, because the base verbs the shared scope phrases list already state a change
 * and the decibel and refinement readers must keep their own closed vocabularies.
 */
export const PERCENT_CHANGE_WORDS: ReadonlySet<string> = new Set([
    // Quieter.
    'lowered',
    'lowering',
    'lowers',
    'dropped',
    'dropping',
    'drops',
    'reduced',
    'reducing',
    'reduces',
    'reduction',
    'decrease',
    'decreased',
    'decreasing',
    'decreases',
    'cuts',
    'cutting',
    'attenuated',
    'attenuating',
    'attenuates',
    'attenuation',
    'dipped',
    'dipping',
    'dips',
    'ducked',
    'ducking',
    'ducks',
    // Louder.
    'raised',
    'raising',
    'raises',
    'boosted',
    'boosting',
    'boosts',
    'increase',
    'increased',
    'increasing',
    'increases',
    'lifted',
    'lifting',
    'lifts',
]);

/**
 * Words that bring a level toward a figure without stating a change of it: "down toward 60%",
 * "lowered near 60%". They land the figure only when they stand directly before it. Further back
 * they say nothing about the figure ("lower Vocals toward the end 5%" still lowers by 5%), so
 * they are not in `LEVEL_LANDING_WORDS`, which ends the governance wherever it stands.
 */
export const FIGURE_APPROACH_WORDS: ReadonlySet<string> = new Set(['toward', 'towards', 'near']);

/**
 * Phrases that land the figure after them: "should end up 60%" says where the level lands, though
 * the "up" in it would read as a relative connector. Normalized lowercase, space-joined.
 */
export const LEVEL_LANDING_PHRASES: readonly string[] = ['end up', 'ends up', 'ended up', 'ending up'];

/**
 * Phrases that contain a landing word yet still state a distance: "by up to 5%" and "by at least
 * 5%" move the level by the figure, they do not land on it. Normalized lowercase, space-joined.
 */
export const QUALIFIED_CHANGE_PHRASES: readonly string[] = ['by up to', 'by at least', 'by at most'];
