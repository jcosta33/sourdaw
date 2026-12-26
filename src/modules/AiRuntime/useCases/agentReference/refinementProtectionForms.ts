import { ALL_PROTECTION_VERB } from './protectionVerbs';
import { refinementActionWords } from './refinementActionWords';
import { refinementRequestReading, type ReferenceCandidate } from './refinementRequestReading';

type FormPattern = {
    pattern: RegExp;
    /** Whether the slot may only name the rest of the mix ("keep everything else"). */
    restOnly: boolean;
    /** A `leave`/`leaving` … `alone` form, which beside a removal may narrow it. */
    leaveAlone: boolean;
    /** The imperative `leave` … `alone`, which removes the one pending object it names. */
    removalForm: boolean;
    /** A held-state form with no protection or stay verb, rejected when its slot looks like a copula or action. */
    verblessHeld: boolean;
};

type StatedForm = { kind: 'rest' } | { kind: 'objects'; stated: string; leaveAlone: boolean; removalForm: boolean };

/** The project objects a refinement can name, and every object id the pending commands act on. */
type ProtectionScope = {
    candidates: readonly ReferenceCandidate[];
    pendingIds: ReadonlySet<string>;
};

/**
 * What a protection reads as, decided by what it names: the rest of the mix, protecting nothing; the
 * objects off the card it protects; one that cannot be protected apart from the pending changes, which
 * is asked; or the imperative `leave <object> alone` of an object it cannot protect, which the removal
 * reading reads.
 */
type ProtectionRead =
    | { kind: 'rest' }
    | { kind: 'protects'; ids: readonly string[]; leaveAlone: boolean }
    | { kind: 'asked'; leaveAlone: boolean }
    | { kind: 'removal'; leaveAlone: boolean };

const form = (pattern: RegExp, options: Partial<Omit<FormPattern, 'pattern'>> = {}): FormPattern => ({
    pattern,
    restOnly: options.restOnly ?? false,
    leaveAlone: options.leaveAlone ?? false,
    removalForm: options.removalForm ?? false,
    verblessHeld: options.verblessHeld ?? false,
});

const VERBLESS_COPULA_OR_LINKING_END =
    /(?:\b(?:is|are|was|were|be|been|being|get|gets|got|getting|sounds?|feels?|seems?|looks?|becomes?|became|isn\s+t|aren\s+t|wasn\s+t|weren\s+t|don\s+t|doesn\s+t|didn\s+t|can\s+t|won\s+t))(?:\s+(?:not|never|still|already))?$/u;
const VERBLESS_PARTICLE_END = /\b(?:to|back)$/u;
const VERBLESS_ACTION_HEAD = /^(?:make|set|put|restore|revert|record|render|bounce|export|duplicate|print)\b/u;

/** The words a protection closes on after the object it keeps ("keep the Drum Bus unchanged"). */
const CLOSING_PHRASE = `(?:${refinementActionWords.protectionStateClosingPhrases.join('|')})`;
/** The held states a protection closes on only after a protection verb or a stay verb ("keep the Drum Bus locked"). */
const HELD_STATE_PHRASE = `(?:${refinementActionWords.protectionHeldStatePhrases.join('|')})`;

/**
 * The closed protection forms, in normalized words, each stating its slot once and tried in order, so a
 * form opening with its verb is read before the forms opening with their object.
 */
const PROTECTION_FORMS: readonly FormPattern[] = [
    form(new RegExp(String.raw`^${ALL_PROTECTION_VERB}\s+(.+?)\s+(?:${CLOSING_PHRASE}|${HELD_STATE_PHRASE})$`, 'u')),
    form(/^leaving\s+(.+?)\s+alone$/u, { leaveAlone: true }),
    form(/^leave\s+(.+?)\s+alone$/u, { leaveAlone: true, removalForm: true }),
    form(/^leave\s+(.+?)\s+be$/u, { leaveAlone: true }),
    form(/^with\s+(.+?)\s+unchanged$/u),
    form(new RegExp(String.raw`^with\s+(.+?)\s+${HELD_STATE_PHRASE}$`, 'u'), { verblessHeld: true }),
    form(/^without\s+(?:touching|changing)\s+(.+)$/u),
    form(/^(.+?)\s+should\s+(?:stay\s+the\s+same|not\s+change)$/u),
    form(new RegExp(String.raw`^(.+?)\s+(?:(?:stays|stay|remains|remain)\s+)?${CLOSING_PHRASE}$`, 'u')),
    form(new RegExp(String.raw`^(.+?)\s+(?:stays|stay|remains|remain)\s+${HELD_STATE_PHRASE}$`, 'u')),
    form(new RegExp(String.raw`^(.+?)\s+${HELD_STATE_PHRASE}$`, 'u'), { verblessHeld: true }),
    form(/^no\s+changes?\s+to\s+(.+)$/u),
    form(new RegExp(String.raw`^${ALL_PROTECTION_VERB}\s+(.+)$`, 'u'), { restOnly: true }),
    form(/^(.+?)\s+(?:stays|stay|remains|remain)$/u, { restOnly: true }),
    form(/^(?:do\s+not|don\s+t)\s+(?:change|touch)\s+(.+)$/u),
];
/** The slot a protection states when it keeps the rest of the mix as it is, naming nothing. */
const REST_OF_MIX =
    /^(?:(?:everything|anything|all)\s+else(?:\s+in\s+the\s+(?:mix|song|project))?|the\s+rest(?:\s+of\s+the\s+(?:mix|song|project|tracks))?|the\s+other\s+tracks)$/u;
/** The whole clauses that keep the rest of the mix as it is without a slot. */
const REST_CLAUSE = /^(?:nothing\s+else(?:\s+should\s+change)?|no\s+other\s+changes?)$/u;

/**
 * The closed form a whole clause, in normalized words, takes, and the slot it states; `null` for none.
 * The whole clause is read first, so an object whose name ends in a closing word keeps its name; only
 * when it takes no form is it read again without the one closing word it ends on ("leave the Drum Bus
 * unchanged please").
 */
function readStatedForm(words: string): StatedForm | null {
    const whole = readWholeForm(words);
    if (whole !== null) {
        return whole;
    }
    const closed = refinementActionWords.withoutClosingWord(words).trim();
    return closed === words ? null : readWholeForm(closed);
}

function isBlockedVerblessHeld(candidate: FormPattern, stated: string): boolean {
    if (!candidate.verblessHeld) {
        return false;
    }
    return (
        VERBLESS_COPULA_OR_LINKING_END.test(stated) ||
        VERBLESS_PARTICLE_END.test(stated) ||
        VERBLESS_ACTION_HEAD.test(stated)
    );
}

function readWholeForm(words: string): StatedForm | null {
    if (REST_CLAUSE.test(words)) {
        return { kind: 'rest' };
    }
    for (const candidate of PROTECTION_FORMS) {
        const stated = candidate.pattern.exec(words)?.[1];
        if (stated === undefined || isBlockedVerblessHeld(candidate, stated)) {
            continue;
        }
        if (REST_OF_MIX.test(stated)) {
            return { kind: 'rest' };
        }
        if (candidate.restOnly) {
            return null;
        }
        return { kind: 'objects', stated, leaveAlone: candidate.leaveAlone, removalForm: candidate.removalForm };
    }
    return null;
}

/**
 * The project objects a slot names, each in whole: the slot as one name, or each part of its list
 * between `and`s; `null` when any part names no project object.
 */
function resolveSlotObjects(stated: string, candidates: readonly ReferenceCandidate[]) {
    const parts = stated.split(/\s+and\s+/u);
    for (const list of parts.length > 1 ? [[stated], parts] : [[stated]]) {
        const named = list.flatMap((item) => {
            const resolved = refinementRequestReading.resolveReference(item, candidates);
            return resolved === null ? [] : [resolved];
        });
        if (named.length === list.length) {
            return named;
        }
    }
    return null;
}

type NamedObject = NonNullable<ReturnType<typeof resolveSlotObjects>>[number];

/**
 * The one object id a protection keeps for a named object: a whole object, stated with no operation
 * word, that its name alone denotes and no pending command acts on; `null` otherwise.
 */
function readProtectableId(named: NamedObject, pendingIds: ReadonlySet<string>): string | null {
    const ids = Array.from(named.candidate.denotes);
    const [id] = ids;
    if (named.reference.operations !== null || id === undefined || ids.length !== 1 || pendingIds.has(id)) {
        return null;
    }
    return id;
}

type NamedProtection = Extract<ProtectionRead, { kind: 'protects' | 'asked' }>;

/** What a closed form naming objects protects, given the objects its slot names: all of them, or it asks. */
function readNamedProtection(
    stated: Extract<StatedForm, { kind: 'objects' }>,
    named: readonly NamedObject[] | null,
    pendingIds: ReadonlySet<string>
): NamedProtection {
    const ids = (named ?? []).flatMap((object) => {
        const id = readProtectableId(object, pendingIds);
        return id === null ? [] : [id];
    });
    const { leaveAlone } = stated;
    if (named === null || ids.length !== named.length) {
        return { kind: 'asked', leaveAlone };
    }
    return { kind: 'protects', ids, leaveAlone };
}

/** Whether a slot names exactly one object, and that object is one a pending command acts on. */
function namesOnePending(named: readonly NamedObject[], pendingIds: ReadonlySet<string>): boolean {
    const [only] = named;
    return (
        named.length === 1 && only !== undefined && Array.from(only.candidate.denotes).some((id) => pendingIds.has(id))
    );
}

/**
 * How one whole clause, in normalized words, reads as a protection; `null` when it takes no closed
 * form. The imperative `leave <object> alone` naming one pending object, or nothing at all, is the
 * removal the removal reading reads; naming one object off the card it cannot protect (an operation of
 * it, or a name several objects share), it is asked like any other protection.
 */
function readProtection(words: string, scope: ProtectionScope): ProtectionRead | null {
    const stated = readStatedForm(words);
    if (stated === null || stated.kind === 'rest') {
        return stated;
    }
    const named = resolveSlotObjects(stated.stated, scope.candidates);
    const read = readNamedProtection(stated, named, scope.pendingIds);
    if (read.kind === 'asked' && stated.removalForm && (named === null || namesOnePending(named, scope.pendingIds))) {
        return { kind: 'removal', leaveAlone: true };
    }
    return read;
}

/**
 * A protection naming several objects that the clause splitter cut at its `and`s and commas ("leaving
 * the Drum Bus and Bass unchanged"), read from the clauses the reader joined across nothing but those
 * separators, in normalized words: the fewest leading clauses that join, with `and`, into exactly one
 * closed form whose slot is a list of more than one whole object name, and how many clauses it spans.
 */
function readProtectionList(
    fragments: readonly string[],
    scope: ProtectionScope
): { count: number; read: NamedProtection } | null {
    for (let count = 2; count <= fragments.length; count += 1) {
        const stated = readStatedForm(fragments.slice(0, count).join(' and '));
        if (stated?.kind !== 'objects') {
            continue;
        }
        const named = resolveSlotObjects(stated.stated, scope.candidates);
        if (named !== null && named.length > 1) {
            return { count, read: readNamedProtection(stated, named, scope.pendingIds) };
        }
    }
    return null;
}

/**
 * Whether a whole clause, in normalized words, keeps the rest of the mix as it is ("nothing else",
 * "keep everything else unchanged", "the rest as is"), whatever else the refinement states.
 */
function readsRestOfMix(words: string): boolean {
    return readStatedForm(words)?.kind === 'rest';
}

/**
 * How a refinement clause reads as a protection: one closed reader of every closed form, its outcome
 * decided by what the form names. The rest of the mix protects nothing; one or more whole project
 * objects off the card, each named alone and stated with no operation word, are each protected; a
 * pending object, an operation, a name several objects share, "it", "everything" or anything else is
 * asked.
 */
export const refinementProtectionForms = {
    /** The closing words a protection takes after its object, as a regular expression source. */
    closingPhrase: CLOSING_PHRASE,
    /** The held states a protection takes only at its end, as a regular expression source. */
    heldStatePhrase: HELD_STATE_PHRASE,
    read: readProtection,
    readList: readProtectionList,
    readsRestOfMix,
} as const;
