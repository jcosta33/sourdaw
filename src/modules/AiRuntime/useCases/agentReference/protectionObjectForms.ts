/** The vocabulary of the object forms a protection names a project object by, and how each is read. */

/** A phrase naming the rest of the mix, which stands for no particular object a protection must bind. */
export const REST_OF_MIX =
    /^(?:everything(?:\s+else)?|anything\s+else|all\s+else|(?:the\s+)?rest|(?:the\s+)?others|the\s+rest(?:\s+of\s+(?:it|the\s+(?:mix|project|tracks|session|arrangement|song)))?|(?:all\s+)?(?:the\s+)?other\s+tracks|every\s+other\s+track|the\s+others|the\s+remaining\s+tracks|(?:all|any|every|each)(?:\s+one)?\s+(?:of\s+)?(?:the\s+)?tracks?|both\s+(?:of\s+)?(?:the\s+)?tracks?)(?:\s+(?:the\s+same|as\s+is))?$/iu;
/** A project-wide setting, which no object a batch could target carries. */
export const PROJECT_SETTING =
    /^(?:the\s+)?(?:tempo|bpm|time\s+signature|meter|key\s+signature|loop(?:\s+region)?|metronome)$/iu;
export const CONNECTIVE_WORDS: ReadonlySet<string> = new Set([
    'the',
    'a',
    'an',
    'of',
    'and',
    'or',
    'nor',
    'both',
    'my',
    'your',
    'our',
    'in',
    'on',
    'at',
    'to',
    'for',
    'from',
    'by',
    'with',
    'into',
    'than',
]);
/** The mixer controls that name a track's level: "the Drums fader", "the volume of the Drums". */
export const LEVEL_CONTROL_WORDS: readonly string[] = ['gain', 'volume', 'fader', 'level'];
/**
 * A noun after a track's name that names that track's level in the mix: "the Drums mix". Where a device
 * parameter carries the name the reference masking hides it, so it names that parameter instead.
 */
export const MIX_LEVEL_NOUNS: readonly string[] = ['mix'];
/** The mixer controls a protection may qualify an object with, in the singular; a plural reads as its singular. */
export const CONTROL_WORDS: ReadonlySet<string> = new Set([
    'pan',
    'panning',
    'solo',
    'mute',
    ...LEVEL_CONTROL_WORDS,
    'arm',
    'send',
    'routing',
    'output',
    'setting',
]);
export const SEND_ACTIONS: readonly string[] = ['addSend', 'removeSend', 'setSend'];
/** A singular kind of object beside its name ("the Ghost track"); a plural names a category, never an object. */
export const KIND_NOUNS: ReadonlySet<string> = new Set([
    'track',
    'bus',
    'group',
    'channel',
    'clip',
    'plugin',
    'device',
    'send',
    'return',
    'vca',
]);
/** The kind nouns that name a track itself, so a track's name beside one protects the whole track. */
export const TRACK_KIND_NOUNS: ReadonlySet<string> = new Set(['track', 'bus', 'group', 'channel', 'return', 'vca']);
/** The kinds of track, which beside `track` name a category ("the audio track"), not an object. */
export const TRACK_KIND_WORDS: ReadonlySet<string> = new Set([
    'audio',
    'instrument',
    'midi',
    'folder',
    'group',
    'return',
    'aux',
    'bus',
    'vca',
]);
/** Words that point at the selection rather than name an object ("the selected clip"). */
export const SELECTION_WORDS: ReadonlySet<string> = new Set(['selected', 'this', 'that', 'current']);
/** The verbs that set what they name aside from the request's change: "skip Keys", "ignoring Bass". */
export const SKIP_VERBS = ['skip', 'skipping', 'ignore', 'ignoring'] as const;
/**
 * The state toggles the refinement's operation words leave out, each with the operations that set it. The operation
 * words that toggle a state (`mute`, `solo`, `arm`) keep their actions in that one table, which the protection reader
 * reads them from.
 */
export const STATE_TOGGLE_ACTIONS: Readonly<Record<string, readonly string[]>> = {
    unmute: ['muteTrack'],
    unsolo: ['soloTrack'],
    disarm: ['armTrack'],
    bypass: ['bypassDevice'],
    lock: ['lockClip'],
    unlock: ['lockClip'],
};
/**
 * The verbs that toggle a state. A negation turns one into a prohibition of that state alone on the object it names:
 * "don't mute Keys" keeps the Keys mute, "never bypass Keys" the bypass of its devices, "don't lock Keys" the lock of
 * its clips.
 */
export const STATE_TOGGLE_VERBS: readonly string[] = ['mute', 'solo', 'arm', ...Object.keys(STATE_TOGGLE_ACTIONS)];
/**
 * Words that stand for the project's aggregate mix or conventional routing: "the overall level",
 * "the Master bus", "the FX return", "the Click track". Quoting a name still makes its whole owner explicit.
 */
export const CONVENTIONAL_WORDS: ReadonlySet<string> = new Set([
    'master',
    'mix',
    'stereo',
    'main',
    'fx',
    'click',
    'parallel',
    'sidechain',
    'overall',
]);

function isControl(lower: string): boolean {
    return CONTROL_WORDS.has(lower) || CONTROL_WORDS.has(lower.replace(/s$/u, ''));
}

export type Token = { text: string; lower: string; quoted: boolean; capitalized: boolean };

function readTokens(blanked: string, masked: string, range: { start: number; end: number }): Token[] {
    // A capital carries no signal at the start of a sentence or clause, nor in a request written without lowercase.
    const writesCase = /\p{Ll}/u.test(masked);
    return Array.from(blanked.slice(range.start, range.end).matchAll(/[\p{L}\p{N}□]+/gu), (match) => {
        const index = range.start + match.index;
        const before = masked.slice(0, index).trimEnd();
        const startsClause = before.length === 0 || /[.!?\n;:]$/u.test(before);
        return {
            text: match[0],
            lower: match[0].toLocaleLowerCase(),
            quoted: masked[index] === ' ' && blanked[index] !== ' ',
            capitalized: writesCase && /^\p{Lu}/u.test(match[0]) && !startsClause,
        };
    });
}

export type ProtectableObjectName = { name: string; kind: 'track' | 'bus' | 'group'; trackIds: string[] };
export type ObjectForm = { kind: 'unbound'; text: string } | { kind: 'variant'; trackIds: string[] } | null;

/** Whether the tokens are written as a name: capitalized outside a sentence start, or quoted. */
function isWrittenAsName(tokens: readonly Token[]): boolean {
    return tokens.some((token) => token.capitalized || token.quoted);
}

/**
 * Whether the tokens write a name that must bind to a project object: written as a name and not the
 * project's own aggregate mix or conventional routing ("the Master", "the FX return"), unless quoted.
 */
function writesUnboundName(named: readonly Token[]): boolean {
    const conventional =
        !named.some((token) => token.quoted) && named.some((token) => CONVENTIONAL_WORDS.has(token.lower));
    return isWrittenAsName(named) && !conventional;
}

/**
 * The kind of object each track kind noun names: a track or channel any track, a bus or return a bus,
 * a group or VCA a VCA group.
 */
export const KIND_OBJECT: Readonly<Record<string, ProtectableObjectName['kind']>> = {
    track: 'track',
    channel: 'track',
    bus: 'bus',
    return: 'bus',
    group: 'group',
    vca: 'group',
};

/** The tracks the one project object a name is a singular or plural variant of, of the kind beside it. */
function readVariantTracks(
    subject: readonly Token[],
    kindNoun: string,
    objects: readonly ProtectableObjectName[]
): string[] | null {
    const kind = KIND_OBJECT[kindNoun];
    const name = subject.map((token) => token.lower).join(' ');
    const variant = name.endsWith('s') ? name.slice(0, -1) : `${name}s`;
    const kinds: Array<ProtectableObjectName['kind']> = kind === 'track' ? ['track', 'bus'] : [kind ?? 'track'];
    const matches = objects.filter((object) => object.name === variant && kinds.includes(object.kind));
    const [only] = matches;
    return kind !== undefined && matches.length === 1 && only !== undefined ? only.trackIds : null;
}

/**
 * The object form a member names, if any: a control of a name ("the fader of Ghost", "the pan on Kick"),
 * its possessive control ("Ghost's fader"), a control right after it ("the Kick fader"), or a singular
 * kind of it ("the Ghost track"). A name that is written as one refuses when it binds to nothing; a kind
 * form whose name is a variant of exactly one project object of that kind binds to it instead.
 */
function readObjectForm(
    tokens: readonly Token[],
    possessive: boolean,
    objects: readonly ProtectableObjectName[]
): ObjectForm {
    const unbound = (named: readonly Token[]): ObjectForm =>
        writesUnboundName(named) ? { kind: 'unbound', text: named.map((t) => t.text).join(' ') } : null;
    const ofIndex = tokens.findIndex((token) => token.lower === 'of' || token.lower === 'on');
    if (ofIndex > 0) {
        const before = tokens.slice(0, ofIndex).filter((token) => !CONNECTIVE_WORDS.has(token.lower));
        const after = tokens.slice(ofIndex + 1).filter((token) => !CONNECTIVE_WORDS.has(token.lower));
        const subject = after.map((token) => token.lower).join(' ');
        const isControlOf = before.length > 0 && before.every((token) => isControl(token.lower));
        if (isControlOf && after.length > 0 && !REST_OF_MIX.test(subject) && !PROJECT_SETTING.test(subject)) {
            return unbound(after);
        }
    }
    const content = tokens.filter((token) => !CONNECTIVE_WORDS.has(token.lower));
    const names = content.filter((token) => !isControl(token.lower) && !KIND_NOUNS.has(token.lower));
    const last = content.at(-1);
    // The control follows the name ("the Kick fader"); one before a word names a concept ("the Gain Staging").
    const endsOnControl = last !== undefined && (possessive ? isControl(last.lower) : CONTROL_WORDS.has(last.lower));
    // A control's capitalization cannot change whether its preceding explicit owner must resolve.
    // Aggregate and routing terminology is read by the same conventional vocabulary in every form.
    if (names.length > 0 && endsOnControl) {
        return unbound(names);
    }
    const subject = content.slice(0, -1).filter((token) => token.lower !== 'vca');
    if (last === undefined || !KIND_NOUNS.has(last.lower) || subject.length === 0) {
        return null;
    }
    if (subject.every((token) => TRACK_KIND_WORDS.has(token.lower) || SELECTION_WORDS.has(token.lower))) {
        return null;
    }
    const variantTracks = readVariantTracks(subject, last.lower, objects);
    if (variantTracks !== null) {
        return { kind: 'variant', trackIds: variantTracks };
    }
    return unbound(subject);
}

export const protectionObjectForms = { isControl, readTokens, readObjectForm, writesUnboundName } as const;
