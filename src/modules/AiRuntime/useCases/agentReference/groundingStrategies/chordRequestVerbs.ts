/** The verbs that ask for a chord to be made, as regular-expression alternatives: one list for every reader. */
const CHORD_REQUEST_VERBS = 'add|insert|put|place|write|create|give|make';

/** A request verb anywhere in the text. */
export const REQUEST_VERB = new RegExp(`\\b(?:${CHORD_REQUEST_VERBS})\\b`, 'iu');

/** A request verb opening the text, with the whitespace after it. */
export const OPENING_REQUEST_VERB = new RegExp(`^(?:${CHORD_REQUEST_VERBS})\\s+`, 'iu');
