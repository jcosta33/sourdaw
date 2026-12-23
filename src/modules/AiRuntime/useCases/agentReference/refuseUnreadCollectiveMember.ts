import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import {
    KEPT_INTENSIFIERS,
    LEVEL_CONTROL_WORDS,
    MIX_TAIL,
    TRACK_KIND_NOUNS,
    type Token,
} from './protectionObjectForms';
import { type CollectiveTrackIds } from './readCollectiveProtectionMember';

/**
 * The words that name the rest of the mix or a plural collectively. Deliberately without `all`, `any`,
 * `each`, `every` and `none`, which quantify ordinary nouns ("keep any reverb unchanged").
 */
const COLLECTIVE_MARKERS: ReadonlySet<string> = new Set([
    'else',
    'rest',
    'other',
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

const TRACK_NOUNS: ReadonlySet<string> = new Set([
    ...[...TRACK_KIND_NOUNS, 'thing'].flatMap((noun) => [noun, `${noun}${noun.endsWith('s') ? 'es' : 's'}`]),
    'stuff',
]);
/** The mixer controls of a track itself; a send, a device or automation is something else's. */
const TRACK_CONTROLS: readonly string[] = [...LEVEL_CONTROL_WORDS, 'pan', 'mute', 'solo'];
/** Every word, beside the markers, that a member about tracks and the mix alone is written with. */
const MIX_WORDS: ReadonlySet<string> = new Set([
    ...['and', 'the', 'my', 'our', 'your', 'it', 'all', 'any', 'each', 's'],
    ...KEPT_INTENSIFIERS,
    ...TRACK_NOUNS,
    ...TRACK_CONTROLS.flatMap((control) => [control, `${control}s`]),
]);

function isProjectName(token: Token): boolean {
    return token.text.includes(PROJECT_REFERENCE_MASK_GLYPH);
}

/** Whether a project name is written as a track's, by a track noun after it ("the other Bass track"). */
function namesTrackByNoun(tokens: readonly Token[], index: number): boolean {
    const after = tokens.slice(index).find((token) => !isProjectName(token));
    return after !== undefined && TRACK_NOUNS.has(after.lower);
}

/** Whether every word of the member is about tracks and the mix, so no other reader can own what it keeps. */
function speaksOfTracksAlone(tokens: readonly Token[]): boolean {
    const phrase = tokens.map((token) => token.lower).join(' ');
    const stated = MIX_TAIL.test(phrase) ? tokens.slice(0, -3) : tokens;
    return stated.every((token, index) => {
        if (token.quoted) {
            return false;
        }
        if (isProjectName(token)) {
            return namesTrackByNoun(stated, index);
        }
        return COLLECTIVE_MARKERS.has(token.lower) || MIX_WORDS.has(token.lower);
    });
}

/** The pronouns whose own possessive ("everyone's levels") describes the mix rather than naming what to keep. */
const POSSESSIVE_PRONOUNS: ReadonlySet<string> = new Set(['everyone', 'everybody', 'anything', 'everything']);

export const collectiveMarkers = {
    /** The first word that names objects collectively, if any. */
    find: (tokens: readonly Token[]): Token | undefined =>
        tokens.find(
            (token, index) =>
                COLLECTIVE_MARKERS.has(token.lower) &&
                // The tokenizer splits a possessive into the word and an `s`.
                !(POSSESSIVE_PRONOUNS.has(token.lower) && tokens[index + 1]?.lower === 's')
        ),
} as const;

/**
 * A narrow backstop behind the closed lists: a member of a closed preservation clause (one a protection verb
 * opens and a closing word closes) that reads as protecting nothing yet names its objects
 * collectively is reported unresolved, as "keep the other stuff unchanged" is. Plain wordings for the other
 * tracks that no closed form reads ("keep all of the others unchanged", "keep the remaining unchanged") are
 * left as ordinary words, so a request that states one runs. It never fires in a prohibition or a carve-out,
 * and where the rest of the mix is inert (a refinement's text, `rest` null) it leaves the reading as it is.
 * Returns the member it was given, or the unresolved reading that replaces it, naming it in the `original` words.
 */
export function refuseUnreadCollectiveMember<Member extends { kind: string }>(
    member: Member,
    slot: { strict: boolean; lead: 'verb' | 'prohibition' | 'carve-out' | null },
    words: { tokens: readonly Token[]; original: readonly Token[] },
    rest: CollectiveTrackIds | null
): Member | { kind: 'unbound'; text: string } {
    const { strict, lead } = slot;
    const { tokens, original } = words;
    const onlyNames = 'onlyNames' in member && member.onlyNames === true;
    const protectsNothing = member.kind === 'ignore' || (member.kind === 'bound' && !onlyNames);
    const outOfScope = !strict || rest === null || lead !== 'verb';
    if (outOfScope || !protectsNothing || !speaksOfTracksAlone(tokens)) {
        return member;
    }
    if (collectiveMarkers.find(tokens) === undefined) {
        return member;
    }
    return { kind: 'unbound', text: original.map((token) => token.text).join(' ') };
}
