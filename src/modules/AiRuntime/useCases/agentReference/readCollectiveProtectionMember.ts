import { CONNECTIVE_WORDS, REST_OF_MIX, protectionObjectForms, type Token } from './protectionObjectForms';

/**
 * A plural pronoun or quantifier names no single object a protection could bind, and a protection must
 * never be dropped silently, so it is reported unresolved: "keep them unchanged" says nothing about which
 * tracks "them" are. Singular `it`, `its` and `this` point at the selection or the request's one target and
 * are read by the selection phrases.
 */
const PLURAL_PRONOUN =
    /^(?:them|they|these|those|both|all|(?:all|each|every\s+one)\s+of\s+(?:them|these|those)|them\s+all|(?:these|those)\s+(?:tracks|channels|ones))$/u;

const OWNER_PREPOSITIONS: ReadonlySet<string> = new Set(['of', 'on']);

export type CollectiveProtectionMember =
    /** The rest of the mix, over every project track; the request's own targets are exempted where it is applied. */
    | { kind: 'family'; trackIds: string[]; controls: string[]; restPhrase: string }
    /** A plural pronoun or quantifier, which binds nothing. */
    | { kind: 'unbound'; text: string };

/** The controls a run of words names, or null when a word of it is neither a control nor a connective. */
function readControlRun(words: readonly string[]): string[] | null {
    const content = words.filter((word) => !CONNECTIVE_WORDS.has(word));
    return content.every(protectionObjectForms.isControl) ? content : null;
}

/** The subject of a member and the controls named before it by `of` or `on` ("the faders of the rest"). */
function splitControlsAndSubject(words: readonly string[]): { controls: string[]; subject: string } | null {
    const whole = words.join(' ');
    if (REST_OF_MIX.test(whole) || PLURAL_PRONOUN.test(whole)) {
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

/**
 * What a member that is the rest of the mix or a plural pronoun or quantifier, optionally with the
 * controls it names, keeps. Only a closed protection reads it (the caller passes strict slots), and a
 * quoted or named word is never one. Each pronoun is a closed list entry, so "keep them punchy" or
 * "keep everything balanced" state a quality and read nothing.
 */
export function readCollectiveProtectionMember(
    tokens: readonly Token[],
    allTrackIds: readonly string[]
): CollectiveProtectionMember | null {
    if (tokens.length === 0 || tokens.some((token) => token.quoted || token.text.includes('□'))) {
        return null;
    }
    const reading = splitControlsAndSubject(tokens.map((token) => token.lower));
    if (reading === null) {
        return null;
    }
    const text = tokens.map((token) => token.text).join(' ');
    if (REST_OF_MIX.test(reading.subject)) {
        return { kind: 'family', trackIds: [...allTrackIds], controls: reading.controls, restPhrase: text };
    }
    return PLURAL_PRONOUN.test(reading.subject) ? { kind: 'unbound', text } : null;
}
