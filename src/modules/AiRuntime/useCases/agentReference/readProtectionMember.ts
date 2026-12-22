import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { TRACK_KIND_NOUNS, protectionObjectForms, type Token } from './protectionObjectForms';
import { BASE_PROTECTION_VERB, PROTECTION_VERB, type ProtectionReader } from './readProtectionSlots';

const { isControl } = protectionObjectForms;

/** The phrases that name the selection, each with what it may bind to. */
const SELECTION_PHRASES: ReadonlyMap<string, 'any' | 'track'> = new Map([
    ['it', 'any'],
    ['its', 'any'],
    ['this', 'any'],
    ['this one', 'any'],
    ['selected', 'any'],
    ['selected one', 'any'],
    ['current one', 'any'],
    ['this track', 'track'],
    ['this channel', 'track'],
    ['selected track', 'track'],
    ['selected channel', 'track'],
    ['current track', 'track'],
    ['current channel', 'track'],
]);
/** A whole token that is one of the protection verbs of the set that read its slot. */
const PROTECTION_VERB_WORDS: Record<ProtectionReader, RegExp> = {
    track: new RegExp(String.raw`^${PROTECTION_VERB}$`, 'u'),
    base: new RegExp(String.raw`^${BASE_PROTECTION_VERB}$`, 'u'),
};

/** What one member of a protection's list reads as. */
export type MemberReading =
    | { kind: 'ignore' }
    | { kind: 'unbound'; text: string }
    | { kind: 'position'; text: string }
    | { kind: 'controls'; controls: string[] }
    | { kind: 'bound'; controls: string[]; onlyNames: boolean }
    | { kind: 'variant'; trackIds: string[] }
    | { kind: 'family'; trackIds: string[]; controls: string[] }
    | { kind: 'selection'; phrase: string; scope: 'any' | 'track'; controls: string[]; pronoun: boolean };

function countLeadingVerbs(tokens: readonly Token[], readBy: ProtectionReader): number {
    const firstOther = tokens.findIndex((token) => !PROTECTION_VERB_WORDS[readBy].test(token.lower));
    return firstOther === -1 ? tokens.length : firstOther;
}

function isBoundToken(token: Token): boolean {
    return token.text.includes(PROJECT_REFERENCE_MASK_GLYPH);
}

/** Whether every token belongs to one track owner and its controls, or to a control waiting for its owner. */
function fullyStatesTrackMember(tokens: readonly Token[]): boolean {
    const words = tokens
        .map((token) => token.lower)
        .filter((word) => word !== 'the' && word !== 'my' && word !== 'your' && word !== 'our');
    function isOwner(parts: readonly string[]): boolean {
        const [first, ...rest] = parts;
        return (
            SELECTION_PHRASES.has(parts.join(' ')) ||
            (first !== undefined &&
                first.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
                rest.every((word) => TRACK_KIND_NOUNS.has(word)))
        );
    }
    const ofIndex = words.findIndex((word) => word === 'of' || word === 'on');
    if (ofIndex >= 0) {
        return ofIndex > 0 && words.slice(0, ofIndex).every(isControl) && isOwner(words.slice(ofIndex + 1));
    }
    const trailingControl = words.findLastIndex((word) => !isControl(word));
    return words.length > 0 && (words.every(isControl) || isOwner(words.slice(0, trailingControl + 1)));
}

export const protectionMember = {
    SELECTION_PHRASES,
    countLeadingVerbs,
    isBoundToken,
    fullyStatesTrackMember,
} as const;
