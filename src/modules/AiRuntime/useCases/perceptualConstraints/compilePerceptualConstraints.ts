import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import {
    type PerceptualConstraintReading,
    type PerceptualConstraintScope,
    type UnsupportedPerceptualConstraint,
} from '../../models/PerceptualConstraint';
import { type ProjectContext } from '../../models/ProjectContext';
import { unionPerceptualConstraintReadings } from '../../transformers/unionPerceptualConstraintReadings';
import { maskTrackReferences } from '../maskTrackReferences';

import {
    AS,
    CLAUSE_END,
    CLAUSE_STOP,
    DIRECTION_LEAD,
    FROM,
    holdingKeep,
    IN_CLAUSE_CHARACTER,
    JOINED_CLAUSE_END,
    KEEP,
    KEEP_VERBS,
    LEAVE_VERB,
    LEFT_STATE,
    LINKING_VERB,
    LIST_JOIN,
    LISTED_MOVE,
    LOW_END,
    MASK_GLYPH,
    MIX_PRONOUNS,
    MOVE_JOIN,
    MOVE_LEAD_VERB,
    NEGATION,
    NO,
    NOT_PERMITTED,
    OBJECT_LIST,
    OBJECT_MEMBER,
    OBJECT_MEMBERS,
    OBJECT_PREPOSITION,
    ROLE_WORD,
    ROLE_WORDS,
    SAME_CLAUSE_CHARACTER,
    STOP_VERB,
    STRESSED,
    TERM_JOIN,
    THE,
    TO,
    WORD_CHARACTER,
} from './constraintClauseWords';
import {
    CHANGE_NOUN,
    DIRECTION,
    directionConstraintIds,
    DYNAMIC_TERM,
    FAMILY_IDS,
    LOW_END_HOLDING_VERB,
    type MeasuredConstraintId,
    QUALITY_OF,
    UNMEASURED_COMPARATIVE,
    WORD_END,
} from './constraintDirections';
import { matchesOf } from './matchesOf';
import { normalizeObjectName } from './normalizeObjectName';
import { normalizeObjectText } from './normalizeObjectText';
import { normalizePhrase } from './normalizePhrase';
import { readAcrossBrackets } from './readAcrossBrackets';
import { type QualifiedText, readClauseQualifier } from './readClauseQualifier';
import { type HoldClause, type HoldPart, readHoldClauses } from './readHoldClauses';
import { readInnerAsides } from './readInnerAsides';
import { describeUnmeasuredTerms, UNMEASURED_MEMBER_TAIL, UNMEASURED_RUN } from './readSkippedTerms';
import { readUnmeasuredTerms } from './readUnmeasuredTerms';
import { readUnmeasuredWords } from './readUnmeasuredWords';
import { type ConsumedSpan, readUnreadConstraintClauses, type UnreadClause } from './readUnreadConstraintClauses';
import { type ObjectResolution, resolveConstraintObject } from './resolveConstraintObject';
import { HYPHEN_OR_SPACE, words } from './words';

type ClauseMatch = { clause: string; object: string | null; start: number; end: number };

const OBJECT_TAIL = String.raw`(?:\s+${OBJECT_PREPOSITION}\s+(?<object>${SAME_CLAUSE_CHARACTER}+?))?`;
/** Both low end patterns require the low end's own words, so a request naming none holds no low end clause. */
const LOW_END_WORD = new RegExp(LOW_END, 'iu');
const LOW_END_PROHIBITION = new RegExp(
    String.raw`\b(?:${NEGATION}|${NO}\s+${CHANGE_NOUN}\s+${TO})\s+(?:${LOW_END_HOLDING_VERB}\s+)?${THE}\s+${LOW_END}${OBJECT_TAIL}${CLAUSE_END}`,
    'dgiu'
);
const LOW_END_PRESERVATION = new RegExp(
    String.raw`${NOT_PERMITTED}\b(?:${LEAVE_VERB}|${KEEP_VERBS})\s+${THE}\s+${LOW_END}${OBJECT_TAIL}\s+${LEFT_STATE}${CLAUSE_END}`,
    'dgiu'
);
/**
 * At most four words, so a quality later in the request never reads as this clause's object, and never
 * "from", after which a keep names the move it prevents ("keep the mix from getting wider").
 */
const QUALITY_OBJECT_WORD = String.raw`(?!${FROM}\b)${WORD_CHARACTER}+`;
const QUALITY_OBJECT = String.raw`(?<object>${OBJECT_MEMBERS}|(?:${QUALITY_OBJECT_WORD}\s+){0,3}?${QUALITY_OBJECT_WORD})`;
const SCOPE_NAMED = new RegExp(String.raw`${MASK_GLYPH}|\b${ROLE_WORD}\b`, 'iu');
/**
 * The qualities whose preservation a measured hold verifies. Keys are the catalog's descriptor ids and
 * `dynamic`, the one quality read beside the catalog, never words read from the request: the request's
 * words for each catalog descriptor are the catalog's own `descriptorTerms`, and for `dynamic` its own
 * term, so this is a mapping onto the direction table, not a word list.
 */
const DESCRIPTOR_HOLDS: ReadonlyMap<string, MeasuredConstraintId> = new Map([
    ['wide', FAMILY_IDS.width.held],
    ['bright', FAMILY_IDS.brightness.held],
    [DYNAMIC_TERM, FAMILY_IDS.dynamics.held],
]);
/** A kept term may stand behind a linking verb or "as": "keep the vocal sounding bright", "as dynamic". */
const TERM_LEAD = String.raw`(?:(?:${LINKING_VERB}|${AS})\s+)?`;
/** A keep, stop or prevent, which names after "from" the move it prevents: "keep the mix from …". */
const PREVENTING_VERB = String.raw`${NOT_PERMITTED}\b(?:${KEEP}|${STOP_VERB})`;
/** Every kept quality and kept move opens on a keep, preserve, stop or prevent verb, so a request with none holds no keep. */
const KEEP_OR_STOP_WORD = new RegExp(String.raw`${KEEP_VERBS}|${STOP_VERB}`, 'iu');
/**
 * What a keep, stop or prevent names before "from" when the quality it prevents is no measured one: an
 * object list, or any other words of its own clause ("them", "every track", "all of it"). Such a quality
 * is quoted unsupported and never measured, so its object is never resolved.
 */
const PREVENTED_QUALITY_OBJECT = String.raw`(?<object>${OBJECT_MEMBERS}|${IN_CLAUSE_CHARACTER}+?)`;

function readClauses(pattern: RegExp, masked: string, prompt: string): ClauseMatch[] {
    return matchesOf(pattern, masked).map((match) => {
        const end = match.index + match[0].length;
        const clause = prompt.slice(match.index, end).trim();
        const span = match.indices?.groups?.object;
        const object = span === undefined ? null : prompt.slice(span[0], span[1]);
        return { clause, object, start: match.index, end };
    });
}

/** The tracks an object names, or null where it names none. */
function namedTrackIds(object: string, context: ProjectContext): readonly string[] | null {
    const resolution = resolveConstraintObject(object, context);
    return resolution.kind === 'tracks' ? resolution.trackIds : null;
}

function toScope(resolution: Extract<ObjectResolution, { kind: 'mix' | 'tracks' }>): PerceptualConstraintScope {
    return resolution.kind === 'mix' ? { kind: 'mix' } : { kind: 'tracks', trackIds: resolution.trackIds };
}

/**
 * A hold's scope. No object means the mix; a pronoun means the mix only while the request names no
 * track or role before it, since otherwise "it" could be either.
 */
function resolveHoldObject(
    object: string | null,
    start: number,
    masked: string,
    context: ProjectContext
): ObjectResolution | { kind: 'ambiguous' } {
    if (object === null) {
        return { kind: 'mix' };
    }
    if (MIX_PRONOUNS.has(normalizeObjectText(object))) {
        return SCOPE_NAMED.test(masked.slice(0, start)) ? { kind: 'ambiguous' } : { kind: 'mix' };
    }
    return resolveConstraintObject(object, context);
}

/** A clause a reader consumed: its own words, and the span of the masked text they were read from. */
type ReadClause = { text: string; span: ConsumedSpan };
/** An unsupported entry with the span of the clause it quotes, so the net can tell which clause it came from. */
type ReadUnsupported = { entry: UnsupportedPerceptualConstraint; span: ConsumedSpan };
/** A constraint with the span of the clause it was read from. */
type ReadConstraint = { entry: PerceptualConstraintReading['constraints'][number]; span: ConsumedSpan };

/** What every reader of one request shares: its masked and own text, the project, and what it reads. */
type RequestReader = {
    masked: string;
    prompt: string;
    context: ProjectContext;
    constraints: ReadConstraint[];
    unsupported: ReadUnsupported[];
};

function readClauseOf({ start, end }: ConsumedSpan, prompt: string): ReadClause {
    return { text: prompt.slice(start, end).trim(), span: { start, end } };
}

function pushUnsupported({ unsupported }: RequestReader, clause: ReadClause, reason: string) {
    unsupported.push({ entry: { constraintId: 'unsupported', clause: clause.text, reason }, span: clause.span });
}

function pushMeasuredHolds(reader: RequestReader, clause: ReadClause, hold: Omit<HoldPart, 'unmeasured'>) {
    const { masked, context, constraints } = reader;
    const { object, constraintIds } = hold;
    if (constraintIds.length === 0) {
        return;
    }
    const qualities = Array.from(new Set(constraintIds.map((id) => QUALITY_OF[id]))).join(' and ');
    if (hold.unreadable !== null) {
        pushUnsupported(reader, clause, hold.unreadable);
        return;
    }
    const resolution = resolveHoldObject(object, hold.start, masked, context);
    if (resolution.kind === 'ambiguous') {
        pushUnsupported(
            reader,
            clause,
            `“${object ?? ''}” names no single scope: the request names a track or role before it.`
        );
        return;
    }
    if (resolution.kind === 'unresolved') {
        pushUnsupported(reader, clause, `“${object ?? ''}” names no track or mix whose ${qualities} can be measured.`);
        return;
    }
    for (const constraintId of constraintIds) {
        constraints.push({
            entry: { constraintId, clause: clause.text, scope: toScope(resolution), protection: { kind: 'measured' } },
            span: clause.span,
        });
    }
}

/** A hold's list ending on members that name no measured quality: the bounds before them stand, the clause is unsupported. */
function pushHoldClauses(reader: RequestReader, clauses: readonly HoldClause[]) {
    for (const hold of clauses) {
        const clause = { text: hold.clause, span: { start: hold.start, end: hold.end } };
        const before = reader.unsupported.length;
        for (const part of hold.parts) {
            pushMeasuredHolds(reader, clause, part);
        }
        if (hold.skipped !== null && reader.unsupported.length === before) {
            const whole = readClauseOf({ start: hold.start, end: hold.skipped.end }, reader.prompt);
            pushUnsupported(reader, whole, hold.skipped.reason);
        }
    }
}

/** The masked text with each consumed clause blanked, so no later reader reads its words again. */
function maskClauses(masked: string, clauses: readonly ConsumedSpan[]): string {
    const characters = masked.split('');
    for (const { start, end } of clauses) {
        characters.fill(' ', start, end);
    }
    return characters.join('');
}

function readLowEndConstraints(reader: RequestReader): ConsumedSpan[] {
    const { masked, prompt, context, constraints } = reader;
    if (!LOW_END_WORD.test(masked)) {
        return [];
    }
    const clauses = [
        ...readClauses(LOW_END_PROHIBITION, masked, prompt),
        ...readClauses(LOW_END_PRESERVATION, masked, prompt),
    ].toSorted((left, right) => left.start - right.start);
    for (const { clause, object, start, end } of clauses) {
        const resolution: ObjectResolution =
            object === null ? { kind: 'mix' } : resolveConstraintObject(object, context);
        if (resolution.kind === 'unresolved') {
            const read = { text: clause, span: { start, end } };
            pushUnsupported(reader, read, `“${object ?? ''}” names no track or mix the low end can be measured on.`);
            continue;
        }
        constraints.push({
            entry: {
                constraintId: 'low-end-untouched-v1',
                clause,
                scope: toScope(resolution),
                protection: { kind: 'exclude-dimension', dimension: 'low-frequency-band' },
            },
            span: { start, end },
        });
    }
    return clauses;
}

type QualityPattern = {
    /** The pattern of the terms a kept quality holds, which the net reads its keeps with too. */
    terms: string;
    pattern: RegExp;
    prevented: RegExp;
    continuation: RegExp;
    termPattern: RegExp;
    descriptorOf: (term: string) => string | undefined;
};

/**
 * A kept quality: a catalog term, or "dynamic", which no recipe produces but a crest factor measures.
 * Further terms joined by "and", "but" or commas share the object ("keep the vocal intimate and
 * dynamic"), and are read only when the clause ends after them, so "and warm up the drums" is not one.
 * A later object with its own term continues the keep ("keep the vocal warm and the drums bright"),
 * while one with a direction asks for a move and continues nothing ("and the mix wider").
 */
function buildQualityPattern(): QualityPattern {
    const catalog = getMixRecipeCatalog();
    const entries = [
        ...catalog.descriptors.flatMap((descriptor) =>
            catalog.descriptorTerms[descriptor].map((term) => ({ term, descriptor }))
        ),
        { term: DYNAMIC_TERM, descriptor: DYNAMIC_TERM },
    ];
    const terms = words(
        entries.map((entry) => entry.term),
        HYPHEN_OR_SPACE
    );
    const term = String.raw`${terms}${WORD_END}`;
    const more = String.raw`(?<more>(?:${TERM_JOIN}(?:${AS}\s+)?${term})+${JOINED_CLAUSE_END})?`;
    const pattern = new RegExp(
        String.raw`\b${holdingKeep(terms)}\s+${QUALITY_OBJECT}\s+${TERM_LEAD}(?<term>${term})${more}`,
        'dgiu'
    );
    // The words of the move stand between "from" and the quality: "from getting muddy", "from losing the punch".
    const prevented = new RegExp(
        String.raw`${PREVENTING_VERB}\s+(?=\S)${PREVENTED_QUALITY_OBJECT}\s+${FROM}(?:\s+${QUALITY_OBJECT_WORD}){1,2}?\s+${TERM_LEAD}(?!${DIRECTION})(?<term>${term})${more}`,
        'dgiu'
    );
    const continuation = new RegExp(
        String.raw`${TERM_JOIN}(?<object>${OBJECT_MEMBER})\s+${TERM_LEAD}(?!${DIRECTION})(?<term>${term})${more}${CLAUSE_END}`,
        'dyiu'
    );
    const descriptorOf = (candidate: string): string | undefined => {
        const normalized = normalizePhrase(candidate.replaceAll('-', ' '));
        return entries.find((entry) => entry.term.replaceAll('-', ' ') === normalized)?.descriptor;
    };
    return { terms, pattern, prevented, continuation, termPattern: new RegExp(term, 'giu'), descriptorOf };
}

let qualityPattern: QualityPattern | undefined;

/** The kept-quality patterns, built from the catalog's terms the first time a request needs them. */
function readQualityPattern(): QualityPattern {
    qualityPattern ??= buildQualityPattern();
    return qualityPattern;
}

function pushUnmeasuredQuality(reader: RequestReader, clause: ReadClause, term: string) {
    pushUnsupported(reader, clause, `No measurement the application takes shows that “${term}” holds.`);
}

function readIntimacy(reader: RequestReader, clause: ReadClause, object: string) {
    const resolution = resolveConstraintObject(object, reader.context);
    const vocal =
        resolution.kind === 'tracks' &&
        (ROLE_WORDS.get(normalizeObjectText(object)) === 'vocal' ||
            resolution.families.every((family) => family === 'vocal'));
    if (resolution.kind !== 'tracks' || !vocal) {
        pushUnsupported(reader, clause, `Intimacy is measured only on vocal tracks, and “${object}” names none.`);
        return;
    }
    reader.constraints.push({
        entry: {
            constraintId: 'vocal-intimacy-v1',
            clause: clause.text,
            scope: { kind: 'tracks', trackIds: resolution.trackIds },
            protection: { kind: 'exclude-dimension', dimension: 'ambience' },
        },
        span: clause.span,
    });
}

type QualityPart = { start: number; object: string; terms: string[] };

/** A kept quality's object and terms, read from the prompt by the match's own offsets. */
function readQualityPart(match: RegExpExecArray, prompt: string, termPattern: RegExp): QualityPart {
    const span = match.indices?.groups?.object;
    const terms = [
        match.groups?.term ?? '',
        ...Array.from((match.groups?.more ?? '').matchAll(termPattern), (entry) => entry[0]),
    ];
    return { start: match.index, object: span === undefined ? '' : prompt.slice(span[0], span[1]), terms };
}

/** A kept move's object, read from the prompt, or the object of the part it continues. */
type MovePart = {
    start: number;
    object: string | null;
    constraintIds: MeasuredConstraintId[];
    /** The words its move list names that no measurement reads, each once, in the order stated. */
    unmeasured: string[];
};

/** A kept quality, a quality a keep, stop or prevent names as the move it prevents, or a kept move. */
type KeepPart =
    | { kind: 'quality'; part: QualityPart }
    | { kind: 'prevented-quality'; part: QualityPart }
    | { kind: 'move'; part: MovePart };

/**
 * A kept move's list: any mix of measured and unmeasured moves that ends on a measured one ("punchier or
 * louder", "wider, harsher or louder"). The `direction` group holds the measured words for their
 * constraints and the unmeasured ones for the terms recorded beside them. A lone unmeasured move is a
 * prevented quality instead.
 */
const KEPT_MOVES = String.raw`(?<direction>(?:${LISTED_MOVE}${MOVE_JOIN})*${DIRECTION})`;
/** "keep the mix from getting louder": a keep, stop or prevent naming the move it prevents. */
const KEPT_MOVE = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}${STRESSED}\s+${DIRECTION_LEAD}${KEPT_MOVES}(?:${UNMEASURED_MEMBER_TAIL}|${JOINED_CLAUSE_END})`,
    'dgiu'
);
/** A later move under the same keep, its object its own or the one before: "and the drums from getting louder", ", from getting brighter". */
const KEPT_MOVE_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?:${OBJECT_LIST}\s+)?${FROM}${STRESSED}\s+${DIRECTION_LEAD}${KEPT_MOVES}(?:${UNMEASURED_MEMBER_TAIL}|${JOINED_CLAUSE_END})`,
    'dyiu'
);

/**
 * A kept move naming only moves no measurement reads ("keep the vocal from getting harsher"): it holds
 * nothing itself, but opens the chain a measured move may continue ("… and the drums from getting louder").
 */
const KEPT_UNMEASURED_MOVE = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}${STRESSED}\s+(?=${MOVE_LEAD_VERB}\s)${DIRECTION_LEAD}(?<lead>${UNMEASURED_RUN}${UNMEASURED_COMPARATIVE})(?=${CLAUSE_STOP}|${LIST_JOIN})`,
    'dgiu'
);

/** A later move of unmeasured words alone under the same keep: "and the drums from getting dimmer". */
const KEPT_UNMEASURED_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?:${OBJECT_LIST}\s+)?${FROM}${STRESSED}\s+(?=${MOVE_LEAD_VERB}\s)${DIRECTION_LEAD}(?<lead>${UNMEASURED_RUN}${UNMEASURED_COMPARATIVE})(?=${CLAUSE_STOP}|${LIST_JOIN})`,
    'dyiu'
);

/** The move's own object, or, for "…, from getting brighter", the object of the part it continues. */
function moveObjectOf(match: RegExpExecArray, prompt: string, before: KeepPart | undefined): string | null {
    const span = match.indices?.groups?.object;
    if (span !== undefined) {
        return prompt.slice(span[0], span[1]);
    }
    return before?.part.object ?? null;
}

function readMovePart(match: RegExpExecArray, prompt: string, before: KeepPart | undefined): KeepPart {
    const object = moveObjectOf(match, prompt, before);
    const constraintIds = directionConstraintIds(match.groups?.direction ?? '', true);
    const terms = [
        ...new Set([
            ...readUnmeasuredWords(match.groups?.lead ?? ''),
            ...readUnmeasuredWords(match.groups?.direction ?? ''),
            ...readUnmeasuredTerms(match.groups?.skipped ?? ''),
        ]),
    ];
    return { kind: 'move', part: { start: match.index, object, constraintIds, unmeasured: terms } };
}

/** A keep part and where it ends in the text. */
type ReadKeepPart = { part: KeepPart; end: number };

/** The text a keep chain is read from: the unread masked text, the prompt, and the quality continuation. */
type KeepText = { unread: string; prompt: string } & Pick<QualityPattern, 'continuation' | 'termPattern'>;

/** The part a continuation adds after `last` under the same keep: a kept quality, or a kept move. */
function readNextKeepPart(text: KeepText, last: ReadKeepPart): ReadKeepPart | null {
    const { unread, prompt, continuation, termPattern } = text;
    continuation.lastIndex = last.end;
    const quality = continuation.exec(unread);
    if (quality !== null) {
        const part: KeepPart = { kind: 'quality', part: readQualityPart(quality, prompt, termPattern) };
        return { part, end: quality.index + quality[0].length };
    }
    KEPT_MOVE_CONTINUATION.lastIndex = last.end;
    const move = KEPT_MOVE_CONTINUATION.exec(unread);
    if (move !== null) {
        return { part: readMovePart(move, prompt, last.part), end: move.index + move[0].length };
    }
    KEPT_UNMEASURED_CONTINUATION.lastIndex = last.end;
    const unmeasured = KEPT_UNMEASURED_CONTINUATION.exec(unread);
    if (unmeasured !== null) {
        return { part: readMovePart(unmeasured, prompt, last.part), end: unmeasured.index + unmeasured[0].length };
    }
    return null;
}

/** The opening part and every later quality or move a continuation adds under its keep, with where the last one ends. */
function readKeepParts(first: ReadKeepPart, text: KeepText): { parts: KeepPart[]; end: number } {
    const parts = [first.part];
    let last = first;
    let next = readNextKeepPart(text, last);
    while (next !== null) {
        parts.push(next.part);
        last = next;
        next = readNextKeepPart(text, last);
    }
    return { parts, end: last.end };
}

/** One kept term of a quality clause, with the clause it is quoted by and the part holding its object. */
type KeptTerm = { term: string; clause: ReadClause; part: QualityPart };

function pushQualityTerm(
    reader: RequestReader,
    { term, clause, part }: KeptTerm,
    descriptorOf: QualityPattern['descriptorOf']
) {
    const descriptor = descriptorOf(term);
    const hold = descriptor === undefined ? undefined : DESCRIPTOR_HOLDS.get(descriptor);
    if (hold !== undefined) {
        const holdPart = { start: part.start, object: part.object, constraintIds: [hold], unreadable: null };
        pushMeasuredHolds(reader, clause, holdPart);
        return;
    }
    if (descriptor === 'intimate') {
        readIntimacy(reader, clause, part.object);
        return;
    }
    pushUnmeasuredQuality(reader, clause, term);
}

/**
 * Each keep's opening part in reading order: a kept quality, a prevented quality, or a kept move where
 * no quality opens at the same keep, so "keep the vocal bright and the mix from getting wider" opens on
 * the quality and never reads "the vocal bright and the mix" as a kept move's object.
 */
function readKeepOpenings(
    { unread, prompt, termPattern }: KeepText,
    { pattern, prevented }: Pick<QualityPattern, 'pattern' | 'prevented'>
): ReadKeepPart[] {
    const qualities = matchesOf(pattern, unread).map((match) => ({
        part: { kind: 'quality', part: readQualityPart(match, prompt, termPattern) } satisfies KeepPart,
        end: match.index + match[0].length,
    }));
    const preventedQualities = matchesOf(prevented, unread).map((match) => ({
        part: { kind: 'prevented-quality', part: readQualityPart(match, prompt, termPattern) } satisfies KeepPart,
        end: match.index + match[0].length,
    }));
    const moves = matchesOf(KEPT_MOVE, unread).map((match) => ({
        part: readMovePart(match, prompt, undefined),
        end: match.index + match[0].length,
    }));
    const unmeasuredMoves = matchesOf(KEPT_UNMEASURED_MOVE, unread).map((match) => ({
        part: readMovePart(match, prompt, undefined),
        end: match.index + match[0].length,
    }));
    // The sort is stable: at one keep a kept move, which ends on a measured direction, outranks the
    // prevented quality its leading unmeasured move also reads as ("from getting punchier or louder"),
    // and a move of unmeasured words alone opens only where nothing else does.
    return [...qualities, ...moves, ...preventedQualities, ...unmeasuredMoves].toSorted(
        (left, right) => left.part.part.start - right.part.part.start
    );
}

function pushKeepPart(
    reader: RequestReader,
    clause: ReadClause,
    keep: KeepPart,
    descriptorOf: QualityPattern['descriptorOf']
) {
    if (keep.kind === 'move') {
        // The unmeasured terms of a move are recorded once for the whole chain, by `pushKeepChain`.
        if (keep.part.constraintIds.length > 0) {
            pushMeasuredHolds(reader, clause, { ...keep.part, unreadable: null });
        }
        return;
    }
    // A measured hold verifies a quality kept, never one prevented, so a prevented quality is never measured.
    if (keep.kind === 'prevented-quality') {
        for (const term of keep.part.terms) {
            pushUnmeasuredQuality(reader, clause, term);
        }
        return;
    }
    const { part } = keep;
    // An object of nothing but quotation marks (`keep "" warm`) names nothing to hold a quality on.
    if (normalizeObjectText(part.object).length === 0) {
        return;
    }
    for (const term of part.terms) {
        pushQualityTerm(reader, { term, clause, part }, descriptorOf);
    }
}

/**
 * Every part of one keep chain, its unmeasured terms recorded unsupported once for the clause, naming each,
 * unless a part already recorded the clause unsupported.
 */
function pushKeepChain(
    reader: RequestReader,
    clause: ReadClause,
    parts: readonly KeepPart[],
    descriptorOf: QualityPattern['descriptorOf']
) {
    const before = reader.unsupported.length;
    for (const part of parts) {
        pushKeepPart(reader, clause, part, descriptorOf);
    }
    const moveParts = parts.flatMap((part) => (part.kind === 'move' ? [part.part] : []));
    const unmeasuredTerms = new Set<string>();
    // One term restated on one object (compared by its name, as tracks are matched) is one member, as the
    // hold readers count it, so it makes no list; nor does a kept quality beside one lone unmeasured move.
    // A shared list is skipped once two members are counted, keeping this linear.
    const distinctMembers = new Set<string>();
    for (const [index, move] of moveParts.entries()) {
        const isShared = move.unmeasured === moveParts[index - 1]?.unmeasured;
        if (isShared && distinctMembers.size >= 2) {
            continue;
        }
        const objectKey = normalizeObjectName(move.object ?? '');
        for (const term of move.unmeasured) {
            unmeasuredTerms.add(term);
            distinctMembers.add(`${objectKey}\u0000${term}`);
        }
    }
    const makesList = distinctMembers.size >= 2 || moveParts.some((move) => move.constraintIds.length > 0);
    if (makesList && unmeasuredTerms.size > 0 && reader.unsupported.length === before) {
        pushUnsupported(reader, clause, describeUnmeasuredTerms([...unmeasuredTerms]));
    }
}

/** One unmeasured move on one object and nothing else records nothing, as the hold readers read a lone move. */
function isLoneUnmeasuredMove(parts: readonly KeepPart[]): boolean {
    const [only] = parts;
    return (
        parts.length === 1 &&
        only?.kind === 'move' &&
        only.part.constraintIds.length === 0 &&
        only.part.unmeasured.length === 1
    );
}

/**
 * Kept qualities and kept moves, each keep with every part it chains into ("keep the vocal bright and
 * the mix from getting wider", "keep the mix from getting wider and the drums from getting louder").
 * `unread` is the masked text with the hold clauses blanked, so nothing is read twice; a pronoun's
 * scope is still judged against the whole masked request. Returns the spans it read.
 */
function readKeepConstraints(unread: string, reader: RequestReader, quality: QualityPattern): ConsumedSpan[] {
    const { prompt } = reader;
    const { pattern, prevented, continuation, termPattern, descriptorOf } = quality;
    if (!KEEP_OR_STOP_WORD.test(unread)) {
        return [];
    }
    const text: KeepText = { unread, prompt, continuation, termPattern };
    const spans: ConsumedSpan[] = [];
    for (const opening of readKeepOpenings(text, { pattern, prevented })) {
        const start = opening.part.part.start;
        if (spans.some((span) => start < span.end)) {
            continue;
        }
        const { parts, end } = readKeepParts(opening, text);
        // A lone unmeasured move records nothing here and consumes nothing, so the net reads it as it reads any other.
        if (isLoneUnmeasuredMove(parts)) {
            continue;
        }
        spans.push({ start, end });
        const clause = readClauseOf({ start, end }, prompt);
        pushKeepChain(reader, clause, parts, descriptorOf);
    }
    return spans;
}

/**
 * Reads the request's perceptual constraints: a prohibition or preservation of the low end ("don't
 * touch the low end", "leave the low end of the Bass alone"); a loudness, width, brightness or
 * dynamics clause, one-way ("don't make it louder", "don't make the mix any wider", a bound that lets
 * it move the other way) or two-way ("don't change the level", "keep the stereo width", a hold); and a
 * preserved quality ("keep the vocal intimate", "keep the mix wide"). A quality is any term of the mix
 * recipe catalog's descriptor vocabulary, or "dynamic", the one quality read beside it; one with no
 * measured invariant, a comparison with another scope, an object that resolves to nothing it can be
 * measured on, and any protective clause naming a measured quality that no reader consumed are reported
 * unsupported rather than dropped, so the batch it rides can never be approved as verified.
 */
export function compilePerceptualConstraints(prompt: string, context: ProjectContext): PerceptualConstraintReading {
    // A name keeps its place as one masked word, so a clause still holds it as its object, which is
    // then read from the prompt itself; a quality word inside a name ("Warm Pad") states nothing.
    const masked = readInnerAsides(maskTrackReferences(prompt, context, MASK_GLYPH));
    const request = withQualifiedClausesUnsupported(readMaskedRequest(masked, prompt, context), {
        masked,
        prompt,
        trackIdsOf: (object) => namedTrackIds(object, context),
    });
    return unionPerceptualConstraintReadings({
        constraints: request.constraints.map(({ entry }) => entry),
        unsupported: [
            ...request.unsupported.map(({ entry }) => entry),
            ...readBracketedClauses(masked, prompt, context, request),
        ],
    });
}

/** Every constraint and unsupported entry one masked reading of a request yields, and every span a reader read. */
type MaskedRequestReading = Pick<RequestReader, 'constraints' | 'unsupported'> & { consumed: ConsumedSpan[] };

function readMaskedRequest(masked: string, prompt: string, context: ProjectContext): MaskedRequestReading {
    const reader: RequestReader = { masked, prompt, context, constraints: [], unsupported: [] };
    const lowEnd = readLowEndConstraints(reader);
    const holds = readHoldClauses(masked, prompt);
    pushHoldClauses(reader, holds);
    // "keep the stereo width" would otherwise read again as the quality "width" held on "the".
    const quality = readQualityPattern();
    const keeps = readKeepConstraints(maskClauses(masked, holds), reader, quality);
    const consumed = [...lowEnd, ...holds, ...keeps];
    const unread = readUnreadConstraintClauses(masked, prompt, consumed, quality.terms);
    const unsupported = [
        ...reader.unsupported.filter(({ span }) => !isQuotedWithin(span, unread)),
        ...unread.map(({ unsupported: entry, span }) => ({ entry, span })),
    ];
    return { constraints: reader.constraints, unsupported, consumed };
}

/**
 * The reading with every constraint a qualifier follows or opens recorded unsupported once per clause,
 * quoting the clause and its qualifier (`readClauseQualifier`), never measured on any scope it names.
 */
function withQualifiedClausesUnsupported(request: MaskedRequestReading, text: QualifiedText): MaskedRequestReading {
    const qualified = request.constraints.flatMap((constraint) => {
        const qualifier = readClauseQualifier(text, constraint.entry.scope, constraint.span);
        return qualifier === null ? [] : [{ constraint, ...qualifier }];
    });
    if (qualified.length === 0) {
        return request;
    }
    const unsupported: ReadUnsupported[] = outermostSpans(qualified).map(({ start, end, reason }) => ({
        entry: { constraintId: 'unsupported', clause: text.prompt.slice(start, end).trim(), reason },
        span: { start, end },
    }));
    const constraints = request.constraints.filter(
        (constraint) => !qualified.some((entry) => entry.constraint === constraint)
    );
    // One clause yields one entry: a reader's entry inside a clause its qualifier records whole gives way.
    const standing = request.unsupported.filter(({ span }) => !unsupported.some((entry) => isWithin(span, entry.span)));
    return { constraints, unsupported: [...standing, ...unsupported], consumed: request.consumed };
}

function isWithin(span: ConsumedSpan, outer: ConsumedSpan): boolean {
    return outer.start <= span.start && span.end <= outer.end;
}

const BRACKETED_REASON =
    'A bracket stands inside these words, so the application reads no measured bound or hold in them.';

/**
 * The clauses a bracket standing inside them hid from every reader ("keep the ( drums punchy", "keep
 * the vocal ((lead)) bright"), each recorded unsupported once, quoting its words: read again with every
 * standing bracket as a masked character of its word, any clause read across one that the first reading
 * left untouched. Its object holds the bracket, so it is never measured, on that scope or any other.
 */
function readBracketedClauses(
    masked: string,
    prompt: string,
    context: ProjectContext,
    request: MaskedRequestReading
): UnsupportedPerceptualConstraint[] {
    const { text, brackets } = readAcrossBrackets(masked);
    if (brackets.length === 0) {
        return [];
    }
    const read = [...request.consumed, ...readSpans(request)];
    const across = readSpans(readMaskedRequest(text, prompt, context)).filter(
        (span) => brackets.some((index) => span.start <= index && index < span.end) && !overlapsAny(span, read)
    );
    return outermostSpans(across).map((span) => ({
        constraintId: 'unsupported',
        clause: prompt.slice(span.start, span.end).trim(),
        reason: BRACKETED_REASON,
    }));
}

function readSpans({ constraints, unsupported }: Pick<MaskedRequestReading, 'constraints' | 'unsupported'>) {
    return [...constraints, ...unsupported].map(({ span }) => span);
}

/** The outermost spans: each distinct span once, leaving out any span another contains, so one clause yields one entry. */
function outermostSpans<Span extends ConsumedSpan>(spans: readonly Span[]): Span[] {
    const distinct = spans.filter(
        (span, index) => spans.findIndex((other) => other.start === span.start && other.end === span.end) === index
    );
    return distinct.filter(
        (span) => !distinct.some((other) => other !== span && other.start <= span.start && span.end <= other.end)
    );
}

function overlapsAny(span: ConsumedSpan, spans: readonly ConsumedSpan[]): boolean {
    return spans.some((other) => other.start < span.end && span.start < other.end);
}

/**
 * Whether a wider clause the net recorded quotes a reader's clause whole. One clause yields one entry: a
 * reader's unsupported entry for such a clause gives way to the net's, which also quotes the measured
 * words no reader read ("stop the drums from losing the punch with a brighter vocal"). It is judged by
 * the reader clause's own span, so the same words read standalone elsewhere in the request keep theirs.
 */
function isQuotedWithin(span: ConsumedSpan, unread: readonly UnreadClause[]): boolean {
    return unread.some((clause) => isWithin(span, clause.span));
}
