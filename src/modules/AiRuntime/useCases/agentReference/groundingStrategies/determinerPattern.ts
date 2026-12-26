import { ARTICLES } from './classifyPromptDecibelFigures';
import { DETERMINER, POSSESSIVE_DETERMINER } from './groundingClauseWords';
import { words } from './words';

export const ARTICLE = words(Array.from(ARTICLES));

/** A word that opens a noun phrase rather than a clause: "to the send", "so the low band". */
export const DETERMINER_PATTERN = new RegExp(String.raw`^(?:${ARTICLE}|${DETERMINER}|${POSSESSIVE_DETERMINER})$`, 'iu');
