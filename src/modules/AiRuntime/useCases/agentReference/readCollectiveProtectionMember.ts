import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import {
    CONNECTIVE_WORDS,
    KEPT_INTENSIFIERS,
    MIX_TAIL,
    REST_OF_MIX,
    protectionObjectForms,
    type Token,
} from './protectionObjectForms';

/**
 * A plural pronoun or quantifier names no single object a protection could bind, and a protection must
 * never be dropped silently, so it is reported unresolved: "keep them unchanged" says nothing about which
 * tracks "them" are. Singular `it`, `its` and `this` point at the selection or the request's one target and
 * are read by the selection phrases.
 */
const PLURAL_PRONOUN =
    /^(?:them|they|these|those|both|all|all\s+three|each(?:\s+one)?|every\s+one|(?:all|each|every\s+one|both)\s+of\s+(?:them|these|those)|them\s+all|(?:these|those)\s+(?:tracks|channels|ones|two|three)|the\s+(?:two|three)\s+of\s+them)$/u;

/** The forms of the rest of the mix beside `REST_OF_MIX`, which other readers share and this one leaves alone. */
const REST_OF_MIX_MORE =
    /^(?:(?:all|every|each)\s+(?:the\s+)?(?:tracks?|channels?|instruments?)|(?:every\s+other|the\s+other)\s+channels?|any\s+other\s+(?:tracks?|channels?)|any\s+of\s+the\s+other\s+(?:tracks|channels)|the\s+(?:whole|entire)\s+mix|all\s+of\s+the\s+mix|all\s+the\s+(?:others|rest)|everyone\s+else|the\s+(?:other|remaining)\s+ones)$/u;

const OWNER_PREPOSITIONS: ReadonlySet<string> = new Set(['of', 'on']);
/** The other buses, which the project can tell from its other tracks. */
const OTHER_BUSES = /^the\s+(?:other|remaining)\s+(?:buses|busses)$/u;

/** The tracks a collective may stand for: every track the request does not edit, and the buses among them. */
export type CollectiveTrackIds = { all: readonly string[]; buses: readonly string[] };

export type CollectiveProtectionMember =
    /** The rest of the mix: every track but the request's own targets. */
    | { kind: 'family'; trackIds: string[]; controls: string[]; restOfMix: true }
    /** A plural pronoun or quantifier, which binds nothing. */
    | { kind: 'unbound'; text: string };

function isRestOfMix(subject: string): boolean {
    return REST_OF_MIX.test(subject) || REST_OF_MIX_MORE.test(subject);
}

/** The controls a run of words names, or null when a word of it is neither a control nor a connective. */
function readControlRun(words: readonly string[]): string[] | null {
    const content = words.filter((word) => !CONNECTIVE_WORDS.has(word));
    return content.every(protectionObjectForms.isControl) ? content : null;
}

/** The subject of a member and the controls named before it by `of` or `on` ("the faders of the rest"). */
function splitControlsAndSubject(words: readonly string[]): { controls: string[]; subject: string } | null {
    const whole = words.join(' ');
    if (isRestOfMix(whole) || PLURAL_PRONOUN.test(whole) || OTHER_BUSES.test(whole)) {
        return { controls: [], subject: whole };
    }
    const [first, ...others] = words;
    // A possessive plural owner ("their faders") has its control after it.
    if (first === 'their') {
        const controls = readControlRun(others);
        return controls === null || controls.length === 0 ? null : { controls, subject: 'them' };
    }
    const ofIndex = words.findIndex((word) => OWNER_PREPOSITIONS.has(word));
    const controls = ofIndex > 0 ? readControlRun(words.slice(0, ofIndex)) : null;
    if (controls === null || controls.length === 0) {
        return null;
    }
    return { controls, subject: words.slice(ofIndex + 1).join(' ') };
}

/** A member's words without what only stresses the keeping: an intensifier, and "in the mix". */
function readKeptWords(tokens: readonly Token[]): string[] {
    const words = tokens.map((token) => token.lower).filter((word) => !KEPT_INTENSIFIERS.includes(word));
    return words.join(' ').replace(MIX_TAIL, '').split(' ');
}

/** The tracks a subject stands for, or null when it names no collective the project can resolve. */
function readSubjectTrackIds(subject: string, rest: CollectiveTrackIds): readonly string[] | null {
    if (isRestOfMix(subject)) {
        return rest.all;
    }
    return OTHER_BUSES.test(subject) && rest.buses.length > 0 ? rest.buses : null;
}

/**
 * What a member that is the rest of the mix or a plural pronoun or quantifier, optionally with the
 * controls it names, keeps. Only a closed protection reads it (the caller passes strict slots), and a
 * quoted or named word is never one. Each form is a closed list entry, so "keep them punchy" or
 * "keep everything balanced" state a quality and read nothing. `rest` is null where the rest of the mix is
 * inert, which leaves it to the caller's own reading.
 */
export function readCollectiveProtectionMember(
    tokens: readonly Token[],
    rest: CollectiveTrackIds | null
): CollectiveProtectionMember | null {
    if (
        tokens.length === 0 ||
        tokens.some((token) => token.quoted || token.text.includes(PROJECT_REFERENCE_MASK_GLYPH))
    ) {
        return null;
    }
    const reading = splitControlsAndSubject(readKeptWords(tokens));
    if (reading === null) {
        return null;
    }
    const trackIds = rest === null ? null : readSubjectTrackIds(reading.subject, rest);
    if (trackIds !== null) {
        return { kind: 'family', trackIds: [...trackIds], controls: reading.controls, restOfMix: true };
    }
    const text = tokens.map((token) => token.text).join(' ');
    return PLURAL_PRONOUN.test(reading.subject) ? { kind: 'unbound', text } : null;
}
