import { FIGURE_ONLY_PREPOSITIONS, TIME_POSITION_PREPOSITIONS } from './timePositionPrepositions';

/**
 * The prepositions that put a chord at one point: "at bar 3", "on beat 4", "in bar 3". The other time
 * prepositions state a range, a bound or a length ("for", "from", "after", "before", "until"), so a chord
 * after one is no placement at the figure. Only a word the shared time-position table also admits counts, so
 * the chord readers and the time-phrase guard agree on what a position is.
 */
const POINT_PREPOSITIONS = ['at', 'on', 'in'] as const;

const SHARED_PREPOSITIONS: ReadonlySet<string> = new Set([...TIME_POSITION_PREPOSITIONS, ...FIGURE_ONLY_PREPOSITIONS]);

/** A regular-expression group that matches one point preposition. */
export const CHORD_POSITION_PREPOSITION = `(?:${POINT_PREPOSITIONS.filter((word) => SHARED_PREPOSITIONS.has(word)).join('|')})`;
