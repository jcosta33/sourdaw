import { DETERMINER, POSSESSIVE_DETERMINER } from '../../perceptualConstraints/constraintClauseWords';
import { words } from '../../perceptualConstraints/words';

import { ARTICLES } from './classifyPromptDecibelFigures';

export const ARTICLE = words(Array.from(ARTICLES));

/** A word that opens a noun phrase rather than a clause: "to the send", "so the low band". */
export const DETERMINER_PATTERN = new RegExp(String.raw`^(?:${ARTICLE}|${DETERMINER}|${POSSESSIVE_DETERMINER})$`, 'iu');
