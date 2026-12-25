import { CLOSED_EXTENDED_CLAUSE_CLOSER } from '../closedProtectionClosers';
import { CORE_PROTECTION_VERB, PROTECTION_CLAUSE_OPENING } from '../protectionVerbs';

export const trackControlRestrictionPatterns: readonly RegExp[] = [
    /\b(?:except|excluding|besides|minus)\b/u,
    /\b(?:other|rather)\s+than\b/u,
    /\bapart\s+from\b/u,
    /\bsave\s+for\b/u,
    /\bwith\s+(?:the\s+)?exception\s+of\b/u,
    /\b(?:all\s+but|but\s+not|not\s+including)\b/u,
    new RegExp(String.raw`\b${CORE_PROTECTION_VERB}\b`, 'u'),
];

export const clauseOpeningTrackControlRestrictionPatterns: readonly RegExp[] = [
    new RegExp(String.raw`${PROTECTION_CLAUSE_OPENING}(?:protect|protecting)\b`, 'u'),
    CLOSED_EXTENDED_CLAUSE_CLOSER,
];

export function hasTrackControlRestriction(prompt: string): boolean {
    const lowered = prompt.toLocaleLowerCase();
    const restrictionEvidence = lowered.replaceAll(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return (
        trackControlRestrictionPatterns.some((pattern) => pattern.test(restrictionEvidence)) ||
        clauseOpeningTrackControlRestrictionPatterns.some((pattern) => pattern.test(lowered))
    );
}
