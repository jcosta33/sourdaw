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
 * Words that may stand between a change word and its figure without ending its reach: the thing
 * the level belongs to ("lower the Vocals fader 5%", "lower Vocals now 5%"). Only the percent
 * reader reads this table. The masked reference counts as one of them, and so does an apostrophe.
 */
export const REACH_OBJECT_WORDS: ReadonlySet<string> = new Set([
    'it',
    'its',
    'my',
    'our',
    'your',
    'his',
    'her',
    'them',
    'their',
    'this',
    'that',
    'volume',
    'gain',
    'level',
    'levels',
    'fader',
    'faders',
    'send',
    'sends',
    'master',
    'metronome',
    'click',
    'track',
    'tracks',
    'channel',
    'bus',
    's',
    'of',
    'now',
]);

/**
 * Direction words that may stand between a figure and the "to" that ends its range ("by 5 up to
 * 10%"). Only the percent reader reads this table.
 */
export const RANGE_JOIN_DIRECTION_WORDS: readonly string[] = ['down', 'up'];

/**
 * Words that soften or qualify a figure and may stand between a change word and it ("by about
 * 5%", "lower Vocals a good 5%"), or between a landing connector and its figure ("to about
 * 3 dB"). The percent and decibel readers share this closed table.
 */
export const REACH_HEDGE_WORDS: ReadonlySet<string> = new Set([
    'a',
    'an',
    'the',
    'about',
    'around',
    'roughly',
    'approximately',
    'approx',
    'exactly',
    'full',
    'additional',
    'nearly',
    'almost',
    'some',
    'good',
    'solid',
    'another',
    'further',
    'extra',
    'just',
]);

/** Relative hedges that must not let a preceding landing connector suppress an after-unit change. */
export const RELATIVE_HEDGE_WORDS: ReadonlySet<string> = new Set(['additional', 'another', 'further', 'extra']);

/** Approximation hedges that may stand between a landing connector ("to", "at") and its figure. */
export const LANDING_HEDGE_WORDS: ReadonlySet<string> = new Set(
    Array.from(REACH_HEDGE_WORDS).filter((word) => !RELATIVE_HEDGE_WORDS.has(word))
);

/**
 * Particle verbs the percent reader treats like a scope phrase, which the shared scope phrases do
 * not list: "bring down Vocals 5%" lowers by 5. "set up" is deliberately absent.
 */
export const PERCENT_PARTICLE_VERB_PHRASES: readonly string[] = ['bring down', 'bring up', 'pull down', 'pull up'];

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
 * Phrases that land the figure after them: "should end up 60%" says where the level lands, though
 * the "up" in it would read as a relative connector, and "set up a 60% send" configures one.
 * Normalized lowercase, space-joined.
 */
export const LEVEL_LANDING_PHRASES: readonly string[] = ['end up', 'ends up', 'ended up', 'ending up', 'set up'];

/**
 * Phrases that contain a landing word yet still state a distance: "by up to 5%" and "by at least
 * 5%" move the level by the figure, they do not land on it. Normalized lowercase, space-joined.
 */
export const QUALIFIED_CHANGE_PHRASES: readonly string[] = ['by up to', 'by close to', 'by at least', 'by at most'];
