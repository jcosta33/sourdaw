import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { type Token } from './protectionObjectForms';

/**
 * The words that name the rest of the mix or a plural collectively. Deliberately without `all`, `any`,
 * `each`, `every` and `none`, which quantify ordinary nouns ("keep any reverb unchanged").
 */
const COLLECTIVE_MARKERS: ReadonlySet<string> = new Set([
    'else',
    'rest',
    'other',
    'others',
    'remaining',
    'remainder',
    'everything',
    'anything',
    'everyone',
    'everybody',
    'nothing',
    'them',
    'they',
    'these',
    'those',
    'both',
]);

/** Nouns for things on a track: the clip and device readers own those, so a member about them reads as before. */
const NON_TRACK_NOUN = /^(?:clip|region|note|section|marker|take|device|plugin|ins|effect|insert|send)s?$/u;
/** A phrase after one of these places the member's noun rather than being it ("the other clips in the mix"). */
const PLACE_PREPOSITIONS: ReadonlySet<string> = new Set(['in', 'on', 'at', 'for', 'from', 'during']);

/** Whether the noun the member is about names something other than a track or the mix. */
function namesNonTrackNoun(tokens: readonly Token[]): boolean {
    const place = tokens.findIndex((token) => PLACE_PREPOSITIONS.has(token.lower));
    const head = tokens[(place === -1 ? tokens.length : place) - 1];
    return head !== undefined && NON_TRACK_NOUN.test(head.lower);
}

/** The pronouns whose own possessive ("everyone's levels") describes the mix rather than naming what to keep. */
const POSSESSIVE_PRONOUNS: ReadonlySet<string> = new Set(['everyone', 'everybody', 'anything', 'everything']);

/**
 * A narrow backstop behind the closed lists: a member of a closed preservation clause (a protection verb or
 * a stay clause that a closing word closes) that reads as protecting nothing yet names its objects
 * collectively is reported unresolved. A protection naming its objects collectively must never be dropped:
 * it either protects what the closed lists read or refuses. It never fires in a prohibition or a carve-out,
 * and where the rest of the mix is inert (a refinement's text, `restTrackIds` null) it leaves the reading as it is.
 * Returns the member it was given, or the unresolved reading that replaces it, naming it in the `original` words.
 */
export function refuseUnreadCollectiveMember<Member extends { kind: string }>(
    member: Member,
    slot: { strict: boolean; lead: 'verb' | 'prohibition' | 'carve-out' | null },
    words: { tokens: readonly Token[]; original: readonly Token[] },
    restTrackIds: readonly string[] | null
): Member | { kind: 'unbound'; text: string } {
    const { strict, lead } = slot;
    const { tokens, original } = words;
    const onlyNames = 'onlyNames' in member && member.onlyNames === true;
    const protectsNothing = member.kind === 'ignore' || (member.kind === 'bound' && !onlyNames);
    const outOfScope = !strict || restTrackIds === null || (lead !== 'verb' && lead !== null);
    if (outOfScope || !protectsNothing || namesNonTrackNoun(tokens)) {
        return member;
    }
    const collective = tokens.some(
        (token, index) =>
            !token.quoted &&
            !token.text.includes(PROJECT_REFERENCE_MASK_GLYPH) &&
            COLLECTIVE_MARKERS.has(token.lower) &&
            // The tokenizer splits a possessive into the word and an `s`.
            !(POSSESSIVE_PRONOUNS.has(token.lower) && tokens[index + 1]?.lower === 's')
    );
    if (!collective) {
        return member;
    }
    return { kind: 'unbound', text: original.map((token) => token.text).join(' ') };
}
