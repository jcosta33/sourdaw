import { CLOSED_EXTENDED_PROTECTION_VERB, CORE_PROTECTION_VERB, PROTECTION_CLAUSE_OPENING } from '../protectionVerbs';
import { refinementActionWords } from '../refinementActionWords';

export const trackControlRestrictionPatterns: readonly RegExp[] = [
    /\b(?:except|excluding|besides|minus)\b/u,
    /\b(?:other|rather)\s+than\b/u,
    /\bapart\s+from\b/u,
    /\bsave\s+for\b/u,
    /\bwith\s+(?:the\s+)?exception\s+of\b/u,
    /\b(?:all\s+but|but\s+not|not\s+including)\b/u,
    new RegExp(String.raw`\b${CORE_PROTECTION_VERB}\b`, 'u'),
];

const STATE_CLOSING_WORDS = String.raw`intact|as\s+they\s+are|${refinementActionWords.protectionStateClosingPhrases.join('|')}`;
const HELD_STATE_CLOSING_WORDS = refinementActionWords.protectionHeldStatePhrases
    .map((phrase) => (phrase === 'safe' ? String.raw`(?<!\bto\s+be\s+)safe` : phrase))
    .join('|');
const CLOSED_EXTENDED_CLAUSE_TAIL = String.raw`(?:\s+(?:please|thanks|thank\s+you|now|for\s+now|too))*(?=\s*(?:$|[;.!?,\n]|\b(?:and|but|then|so|while|whilst)\b))`;

export const clauseOpeningTrackControlRestrictionPatterns: readonly RegExp[] = [
    new RegExp(String.raw`${PROTECTION_CLAUSE_OPENING}(?:protect|protecting)\b`, 'u'),
    new RegExp(
        String.raw`${PROTECTION_CLAUSE_OPENING}${CLOSED_EXTENDED_PROTECTION_VERB}\s+\S[^;.!?\n]*?\s+(?:(?:${STATE_CLOSING_WORDS})\b|(?:${HELD_STATE_CLOSING_WORDS})\b${CLOSED_EXTENDED_CLAUSE_TAIL})`,
        'u'
    ),
];

export function hasTrackControlRestriction(prompt: string): boolean {
    const lowered = prompt.toLocaleLowerCase();
    const restrictionEvidence = lowered.replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return (
        trackControlRestrictionPatterns.some((pattern) => pattern.test(restrictionEvidence)) ||
        clauseOpeningTrackControlRestrictionPatterns.some((pattern) => pattern.test(lowered))
    );
}
