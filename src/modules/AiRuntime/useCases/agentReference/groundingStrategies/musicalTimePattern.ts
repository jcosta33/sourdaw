import { BAR_WORD, BEAT_WORD } from './findRangePhrases';

/** A unit of musical time a reason may name: "because it only needs two bars". */
export const MUSICAL_TIME_PATTERN = new RegExp(String.raw`\b(?:${BAR_WORD}|${BEAT_WORD})\b`, 'iu');
