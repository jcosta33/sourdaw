import { ALL_PROTECTION_VERB, CLOSED_EXTENDED_PROTECTION_VERB, PROTECTION_CLAUSE_OPENING } from './protectionVerbs';
import { INSTRUCTION_VERBS } from './readHeadlessHeldCloser';
import { refinementActionWords } from './refinementActionWords';

/**
 * Shared closing-word patterns for extended protection verbs (`hold`, `maintain`, `protect`).
 * Kept separate from `protectionVerbs.ts` so `protectionVerbs.ts` remains zero-dependency.
 */
export const EXTENDED_STATE_CLOSER = String.raw`intact|as\s+they\s+are|${refinementActionWords.protectionStateClosingPhrases.join('|')}`;
export const EXTENDED_HELD_CLOSER = refinementActionWords.protectionHeldStatePhrases
    .map((phrase) => (phrase === 'safe' ? String.raw`(?<!\bto\s+be\s+)safe` : phrase))
    .join('|');
export const EXTENDED_CLOSER_TAIL = String.raw`(?:\s+(?:please|thanks|thank\s+you|now|for\s+now|too))*(?=\s*(?:$|[;.!?,\n]|\b(?:and|but|then|so|while|whilst)\b))`;

const CLAUSE_BREAK_VERB = String.raw`(?:${ALL_PROTECTION_VERB}|${INSTRUCTION_VERBS}|mute|unmute|solo|unsolo|arm|disarm|pan|pull|push|put|move|drop|have|get|let|do\s+not|don['’]?t|never)`;
const INNER_CLAUSE_BREAK_SOURCE = String.raw`(?:,\s*(?:(?:and|but|then|so|please)\s+)*|\s+(?:and|but|then|so)\s+(?:please\s+)?)${CLAUSE_BREAK_VERB}\b`;

export const INNER_CLAUSE_BREAK_PATTERN = new RegExp(INNER_CLAUSE_BREAK_SOURCE, 'iu');

export const CLOSED_EXTENDED_CLAUSE_CLOSER = new RegExp(
    String.raw`${PROTECTION_CLAUSE_OPENING}${CLOSED_EXTENDED_PROTECTION_VERB}\s+(?!${INNER_CLAUSE_BREAK_SOURCE})\S(?:(?!${INNER_CLAUSE_BREAK_SOURCE})[^;.!?\n])*?\s+(?:(?:${EXTENDED_STATE_CLOSER})\b|(?:${EXTENDED_HELD_CLOSER})\b${EXTENDED_CLOSER_TAIL})`,
    'iu'
);
