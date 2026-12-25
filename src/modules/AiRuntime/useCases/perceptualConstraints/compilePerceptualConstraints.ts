import {
    type PerceptualConstraintReading,
    type PerceptualConstraintScope,
    type UnsupportedPerceptualConstraint,
} from '../../models/PerceptualConstraint';
import { type ProjectContext } from '../../models/ProjectContext';
import { unionPerceptualConstraintReadings } from '../../transformers/unionPerceptualConstraintReadings';
import { maskTrackReferences } from '../maskTrackReferences';

import {
    CLAUSE_END,
    COMPARED_DIRECTION,
    DIRECTION_LEAD,
    DIRECTION_LIST,
    FROM,
    JOINED_CLAUSE_END,
    KEEP_VERBS,
    LEAVE_VERB,
    LEFT_STATE,
    LIST_JOIN,
    LOW_END,
    MASK_GLYPH,
    MIX_PRONOUNS,
    NEGATION,
    NO,
    NOT_PERMITTED,
    OBJECT_LIST,
    OBJECT_PREPOSITION,
    ROLE_WORD,
    ROLE_WORDS,
    SAME_CLAUSE_CHARACTER,
    STOP_VERB,
    THE,
    TO,
} from './constraintClauseWords';
import {
    CHANGE_NOUN,
    directionConstraintIds,
    DYNAMIC_TERM,
    FAMILY_IDS,
    LOW_END_HOLDING_VERB,
    type MeasuredConstraintId,
    QUALITY_OF,
} from './constraintDirections';
import { matchesOf } from './matchesOf';
import { createUnmeasuredMatcher, UNMEASURED_START } from './matchUnmeasuredMembers';
import { normalizeObjectText } from './normalizeObjectText';
import { readAcrossBrackets } from './readAcrossBrackets';
import { type QualifiedText, readClauseQualifier } from './readClauseQualifier';
import { type HoldClause, type HoldPart, readHoldClauses } from './readHoldClauses';
import { readInnerAsides } from './readInnerAsides';
import {
    CONTINUATION_OBJECT_CHARACTER,
    PREVENTING_VERB,
    type QualityPattern,
    readQualityPattern,
} from './readQualityPattern';
import { describeUnmeasuredTerms, UNMEASURED_OPENING_MOVE } from './readSkippedTerms';
import { readUnmeasuredTerms } from './readUnmeasuredTerms';
import { type ConsumedSpan, readUnreadConstraintClauses, type UnreadClause } from './readUnreadConstraintClauses';
import { type ObjectResolution, resolveConstraintObject } from './resolveConstraintObject';
import { trimToValidDirectionEnd } from './trimToValidDirectionEnd';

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
/** Every kept quality and kept move opens on a keep, preserve, stop or prevent verb, so a request with none holds no keep. */
const KEEP_OR_STOP_WORD = new RegExp(String.raw`${KEEP_VERBS}|${STOP_VERB}`, 'iu');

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
    /** An unmeasured opening direction the move started with, or null when it started with a measured direction. */
    unmeasured: string | null;
    /** Why the unmeasured members its direction list ended on hold nothing, or null when it ended on none. */
    skipped: string | null;
};

/** A kept quality, a quality a keep, stop or prevent names as the move it prevents, or a kept move. */
type KeepPart =
    | { kind: 'quality'; part: QualityPart }
    | { kind: 'prevented-quality'; part: QualityPart }
    | { kind: 'move'; part: MovePart };

const JOINED_CLAUSE_END_Y = new RegExp(JOINED_CLAUSE_END, 'dyiu');

function hasJoinedClauseEnd(text: string, index: number): boolean {
    JOINED_CLAUSE_END_Y.lastIndex = index;
    const matched = JOINED_CLAUSE_END_Y.exec(text) !== null;
    JOINED_CLAUSE_END_Y.lastIndex = 0;
    return matched;
}

/** "keep the mix from getting louder": a keep, stop or prevent naming the move it prevents. */
const KEPT_MOVE = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}\s+${DIRECTION_LEAD}${DIRECTION_LIST}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dgiu'
);
/** A later move under the same keep, its object its own or the one before: "and the drums from getting louder", ", from getting brighter". */
const KEPT_MOVE_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?:${OBJECT_LIST}\s+)?${FROM}\s+${DIRECTION_LEAD}${DIRECTION_LIST}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dyiu'
);
const KEPT_MOVE_UNREADABLE_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?<object>${CONTINUATION_OBJECT_CHARACTER}+?)\s+${FROM}\s+${DIRECTION_LEAD}${DIRECTION_LIST}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dyiu'
);
/** A kept move opening on an unmeasured direction, so any measured later part or trailing direction is still read. */
const UNMEASURED_KEPT_MOVE = new RegExp(
    String.raw`${PREVENTING_VERB}\s+${OBJECT_LIST}\s+${FROM}\s+${DIRECTION_LEAD}${UNMEASURED_OPENING_MOVE}(?:(?=${UNMEASURED_START})|${JOINED_CLAUSE_END})`,
    'dgiu'
);

/** The move's own object, or, for "…, from getting brighter", the object of the part it continues. */
function moveObjectOf(match: RegExpExecArray, prompt: string, before: KeepPart | undefined): string | null {
    const span = match.indices?.groups?.object;
    if (span !== undefined) {
        return prompt.slice(span[0], span[1]);
    }
    return before?.part.object ?? null;
}

const MOVE_CONTINUATION_HEAD = new RegExp(
    String.raw`${LIST_JOIN}(?:${OBJECT_LIST}\s+)?${FROM}\s+${DIRECTION_LEAD}`,
    'dyiu'
);
const CLAUSE_END_Y = new RegExp(CLAUSE_END, 'yu');
const UNREAD_MOVE_CONTINUATION = new RegExp(
    String.raw`${LIST_JOIN}(?:${CONTINUATION_OBJECT_CHARACTER}+?\s+)?${FROM}\s+${DIRECTION_LEAD}${DIRECTION_LIST}`,
    'dyiu'
);
const COMPARED_TAIL = new RegExp(String.raw`\b${COMPARED_DIRECTION}`, 'iu');
const COMPARATIVE_CONTINUATION_REASON =
    'It compares against another track or the mix, and a measured bound holds one scope only to its own figures.';
const UNREAD_CONTINUATION_REASON =
    'The application reads no measured bound or hold in these words, so nothing it measures shows that they hold.';

function hasNextMoveContinuation(text: string, index: number): boolean {
    MOVE_CONTINUATION_HEAD.lastIndex = index;
    const matched = MOVE_CONTINUATION_HEAD.exec(text) !== null;
    MOVE_CONTINUATION_HEAD.lastIndex = 0;
    return matched;
}

function unreadContinuationEnd(text: string, start: number): number {
    let cursor = start;
    while (cursor < text.length) {
        CLAUSE_END_Y.lastIndex = cursor;
        if (CLAUSE_END_Y.exec(text) !== null) {
            CLAUSE_END_Y.lastIndex = 0;
            return cursor;
        }
        cursor += 1;
    }
    CLAUSE_END_Y.lastIndex = 0;
    return cursor;
}

function readUnreadMoveContinuation(unread: string, start: number): { end: number; reason: string } | null {
    UNREAD_MOVE_CONTINUATION.lastIndex = start;
    const match = UNREAD_MOVE_CONTINUATION.exec(unread);
    UNREAD_MOVE_CONTINUATION.lastIndex = 0;
    if (match === null) {
        return null;
    }
    const end = unreadContinuationEnd(unread, match.index + match[0].length);
    const reason = COMPARED_TAIL.test(unread.slice(match.index, end))
        ? COMPARATIVE_CONTINUATION_REASON
        : UNREAD_CONTINUATION_REASON;
    return { end, reason };
}

function isValidMoveEnd(text: string, end: number): boolean {
    return (
        createUnmeasuredMatcher(text)(end) !== null ||
        hasJoinedClauseEnd(text, end) ||
        hasNextMoveContinuation(text, end)
    );
}

function readMovePart(match: RegExpExecArray, unread: string, prompt: string, before?: KeepPart): ReadKeepPart | null {
    const valid = trimToValidDirectionEnd(match, unread, isValidMoveEnd);
    if (valid === null) {
        return null;
    }
    const baseEnd = valid.index + valid[0].length;
    const skippedEnd = createUnmeasuredMatcher(unread)(baseEnd);
    const object = moveObjectOf(valid, prompt, before);
    const unmeasured = valid.groups?.unmeasured ?? null;
    const direction = unmeasured === null ? valid.groups?.direction : valid.groups?.trailing;
    const constraintIds = direction === undefined ? [] : directionConstraintIds(direction);
    let skipped: string | null = null;
    if (skippedEnd !== null) {
        skipped = describeUnmeasuredTerms(readUnmeasuredTerms(unread.slice(baseEnd, skippedEnd)));
    }
    return {
        part: { kind: 'move', part: { start: valid.index, object, constraintIds, unmeasured, skipped } },
        end: skippedEnd ?? baseEnd,
    };
}

/** A keep part and where it ends in the text. */
type ReadKeepPart = { part: KeepPart; end: number };

/** The text a keep chain is read from: the unread masked text, the prompt, and the quality continuation. */
type KeepText = { unread: string; prompt: string } & Pick<
    QualityPattern,
    'continuation' | 'preventedContinuation' | 'termPattern'
>;

/** The part a continuation adds after `last` under the same keep: a kept quality, a prevented quality, or a kept move. */
function readNextKeepPart(text: KeepText, last: ReadKeepPart): ReadKeepPart | null {
    const { unread, prompt, continuation, preventedContinuation, termPattern } = text;
    continuation.lastIndex = last.end;
    const quality = continuation.exec(unread);
    if (quality !== null) {
        const part: KeepPart = { kind: 'quality', part: readQualityPart(quality, prompt, termPattern) };
        return { part, end: quality.index + quality[0].length };
    }
    KEPT_MOVE_CONTINUATION.lastIndex = last.end;
    const move = KEPT_MOVE_CONTINUATION.exec(unread);
    if (move !== null) {
        return readMovePart(move, unread, prompt, last.part);
    }
    KEPT_MOVE_UNREADABLE_CONTINUATION.lastIndex = last.end;
    const unreadableMove = KEPT_MOVE_UNREADABLE_CONTINUATION.exec(unread);
    if (unreadableMove !== null) {
        return readMovePart(unreadableMove, unread, prompt, last.part);
    }
    preventedContinuation.lastIndex = last.end;
    const prevented = preventedContinuation.exec(unread);
    if (prevented !== null) {
        const part: KeepPart = { kind: 'prevented-quality', part: readQualityPart(prevented, prompt, termPattern) };
        return { part, end: prevented.index + prevented[0].length };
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
    const moves = matchesOf(KEPT_MOVE, unread).flatMap((match) => {
        const read = readMovePart(match, unread, prompt, undefined);
        return read === null ? [] : [read];
    });
    const unmeasuredMoves = matchesOf(UNMEASURED_KEPT_MOVE, unread).flatMap((match) => {
        const read = readMovePart(match, unread, prompt);
        return read === null ? [] : [read];
    });
    return [...qualities, ...preventedQualities, ...moves, ...unmeasuredMoves].toSorted(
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
        const before = reader.unsupported.length;
        pushMeasuredHolds(reader, clause, { ...keep.part, unreadable: null });
        if (keep.part.skipped !== null && reader.unsupported.length === before) {
            pushUnsupported(reader, clause, keep.part.skipped);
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

function unmeasuredOpeningOf(part: KeepPart): string | null {
    return part.kind === 'move' ? part.part.unmeasured : null;
}

function isStandaloneUnmeasuredMove(opening: KeepPart, partCount: number): boolean {
    return (
        opening.kind === 'move' &&
        opening.part.unmeasured !== null &&
        opening.part.constraintIds.length === 0 &&
        opening.part.skipped === null &&
        partCount === 1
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
    const { pattern, prevented, continuation, preventedContinuation, termPattern, descriptorOf } = quality;
    if (!KEEP_OR_STOP_WORD.test(unread)) {
        return [];
    }
    const text: KeepText = { unread, prompt, continuation, preventedContinuation, termPattern };
    const spans: ConsumedSpan[] = [];
    for (const opening of readKeepOpenings(text, { pattern, prevented })) {
        const start = opening.part.part.start;
        if (spans.some((span) => start < span.end)) {
            continue;
        }
        const { parts, end } = readKeepParts(opening, text);
        const trailing = readUnreadMoveContinuation(unread, end);
        if (trailing === null && isStandaloneUnmeasuredMove(opening.part, parts.length)) {
            continue;
        }
        const spanEnd = trailing === null ? end : trailing.end;
        spans.push({ start, end: spanEnd });
        const clause = readClauseOf({ start, end }, prompt);
        const before = reader.unsupported.length;
        for (const part of parts) {
            pushKeepPart(reader, clause, part, descriptorOf);
        }
        if (trailing !== null) {
            pushUnsupported(reader, readClauseOf({ start, end: trailing.end }, prompt), trailing.reason);
        }
        const unmeasured = unmeasuredOpeningOf(opening.part);
        if (reader.unsupported.length === before && unmeasured !== null) {
            pushUnsupported(reader, clause, describeUnmeasuredTerms([unmeasured]));
        }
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
    return { constraints, unsupported: [...request.unsupported, ...unsupported], consumed: request.consumed };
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
    return unread.some((clause) => clause.span.start <= span.start && span.end <= clause.span.end);
}
