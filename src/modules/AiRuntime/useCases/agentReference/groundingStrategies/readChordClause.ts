import { timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { getBarStartBeat } from '#/modules/Transport/useCases';

import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { hasUnreadWords, isNegatedBefore, maskChordPrompt } from './chordResidue';
import { getChordVocabulary, longestFirst, NUMBER_WORDS, SENTENCE_END, STRAY_QUANTITY } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { maskQuotedLabels } from './maskQuotedLabels';

/** What a chord's length reads as: stated in beats, stated in a way no unit here resolves, or not stated. */
export type ChordLengthReading = { stated: false } | { stated: true; beats: number | null };

/**
 * What one chord clause of a request states. A part the clause states more than once with different
 * values, or in a form the reader cannot resolve, never reads as a value.
 */
export type ChordClauseReading = {
    /**
     * Whether the request is read whole for this call: it holds exactly as many chord clauses as the
     * batch holds chord calls, this clause is not negated or declined, and every word of it is read.
     * Otherwise no value of the call holds.
     */
    readsWhole: boolean;
    beat: number | null;
    roots: readonly number[];
    qualities: readonly string[];
    /** A bass or slash phrase names a second pitch the call cannot carry. */
    namesBassNote: boolean;
    length: ChordLengthReading;
};

/**
 * `prefix` is the masked text from the start of the clause's sentence up to the clause; `start` and
 * `end` are the clause's span in the prompt.
 */
export type ChordClause = { text: string; masked: string; prefix: string; start: number; end: number };

type Span = { start: number; end: number };
type Meter = {
    numerator: number;
    denominator: number;
    changes: readonly { beat: number; numerator: number; denominator: number }[];
};

const TRAILING_CONNECTIVE = /[\s,]*(?:\b(?:and|then)\b)?[\s,]*$/iu;
const LEADING_INTENT = /^[\s,]*(?:(?:and|then)\s+)?(?:(?:add|insert|place)\s+(?:an?\s+)?)?chords?\b/iu;

/** An elided chord ("an F minor chord") continues the request only straight after a bare coordinator. */
const BARE_COORDINATOR = /(?:,|\b(?:and|then))[\s,]*$/iu;

const NUMBER = String.raw`\d+(?:\.\d+)?|${Object.keys(NUMBER_WORDS).join('|')}`;
const UNIT = String.raw`beats?|bars?`;
const BEAT_OF_BAR = new RegExp(String.raw`\bbeats?\s+(?:${NUMBER})\s+(?:of|in)\s+bars?\s+(?:${NUMBER})`, 'iu');
const POSITION = new RegExp(String.raw`\b(beat|bar)s?\s+(\d+(?:\.\d+)?)\b`, 'giu');
const LENGTH = new RegExp(
    String.raw`\b(?:for|lasting|lasts|spanning)\s+(${NUMBER})\s+(${UNIT})\b|\b(${NUMBER})\s+(${UNIT})\s+long\b`,
    'giu'
);
const BASS_PHRASE = /\b(?:over|bass|inversion|slash)\b|[A-G][#b♯♭]?\s*\/\s*[A-G]/u;
const POSITION_EPSILON = 1e-9;
const LETTER_OR_ACCIDENTAL = String.raw`\p{L}\p{N}#♯♭`;
const LETTER_OR_DIGIT = String.raw`\p{L}\p{N}`;

function findSpans(text: string, pattern: RegExp): Span[] {
    return Array.from(text.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length }));
}

function isEnclosedByLonger(span: Span, all: readonly Span[]): boolean {
    return all.some(
        (other) => other.start <= span.start && other.end >= span.end && other.end - other.start > span.end - span.start
    );
}

function dropEnclosed<T extends { span: Span }>(items: readonly T[]): T[] {
    return items.filter(
        (item) =>
            !isEnclosedByLonger(
                item.span,
                items.map((other) => other.span)
            )
    );
}

function readRoots(text: string, names: readonly (readonly string[])[]) {
    const roots = names.flatMap((spellings, pitchClass) =>
        spellings.flatMap((spelling) => {
            const pattern = new RegExp(
                `(?<![${LETTER_OR_ACCIDENTAL}])${escapeRegExp(spelling)}(?![${LETTER_OR_ACCIDENTAL}])`,
                'gu'
            );
            return findSpans(text, pattern).map((span) => ({ pitchClass, span }));
        })
    );
    return dropEnclosed(roots);
}

function readQualities(text: string, phrases: Readonly<Record<string, readonly string[]>>) {
    const qualities = Object.entries(phrases).flatMap(([quality, qualityPhrases]) =>
        qualityPhrases.flatMap((phrase) => {
            const words = phrase.split(' ').map(escapeRegExp).join(`[^${LETTER_OR_DIGIT}]+`);
            const pattern = new RegExp(`(?<![${LETTER_OR_DIGIT}])${words}(?![${LETTER_OR_DIGIT}])`, 'giu');
            return findSpans(text, pattern).map((span) => ({ quality, span }));
        })
    );
    return dropEnclosed(qualities);
}

function blank(text: string, spans: readonly Span[]): string {
    return spans.reduce(
        (result, span) => result.slice(0, span.start) + ' '.repeat(span.end - span.start) + result.slice(span.end),
        text
    );
}

function distinct<T>(values: readonly T[]): T[] {
    return [...new Set(values)];
}

function readNumber(raw: string): number {
    return NUMBER_WORDS[raw.toLowerCase()] ?? Number(raw);
}

function readMeter(context: ProjectContext): Meter | null {
    const transport = transportStore.value;
    const [numerator, denominator] = context.timeSignature;
    if (
        !transport ||
        transport.timeSignatureNumerator !== numerator ||
        transport.timeSignatureDenominator !== denominator
    ) {
        return null;
    }
    return { numerator, denominator, changes: timeSignatureMapStore.value?.changes ?? [] };
}

/** A bar position is the meter map's own bar start, so it holds across every meter change. */
export function readBarPositionBeat(bar: number, context: ProjectContext): number | null {
    if (readMeter(context) === null) {
        return null;
    }
    return getBarStartBeat(bar);
}

/** Bars count as beats only where exactly one meter holds from the chord's beat to its end. */
function readBarsAsBeats(bars: number, atBeat: number, context: ProjectContext): number | null {
    const meter = readMeter(context);
    if (meter === null) {
        return null;
    }
    const inForce = meter.changes
        .filter((change) => change.beat <= atBeat + POSITION_EPSILON)
        .toSorted((left, right) => left.beat - right.beat)
        .at(-1) ?? { numerator: meter.numerator, denominator: meter.denominator };
    const beats = bars * inForce.numerator * (4 / inForce.denominator);
    const changesInside = meter.changes.some(
        (change) => change.beat > atBeat + POSITION_EPSILON && change.beat < atBeat + beats - POSITION_EPSILON
    );
    return changesInside ? null : beats;
}

function readBeat(text: string, context: ProjectContext): number | null {
    if (BEAT_OF_BAR.test(text)) {
        return null;
    }
    const positions = Array.from(text.matchAll(POSITION));
    const [only] = positions;
    if (positions.length !== 1 || only === undefined) {
        return null;
    }
    const value = Number(only[2]);
    if (only[1]!.toLowerCase() === 'beat') {
        return value;
    }
    return Number.isInteger(value) && value >= 1 ? readBarPositionBeat(value, context) : null;
}

function readLength(text: string, beat: number | null, context: ProjectContext): ChordLengthReading {
    const withoutPositions = text.replace(BEAT_OF_BAR, ' ').replaceAll(POSITION, ' ');
    const lengths = Array.from(withoutPositions.matchAll(LENGTH));
    const rest = withoutPositions.replaceAll(LENGTH, ' ');
    const stray = STRAY_QUANTITY.test(rest);
    if (lengths.length === 0 && !stray) {
        return { stated: false };
    }
    const [only] = lengths;
    if (lengths.length !== 1 || only === undefined || stray) {
        return { stated: true, beats: null };
    }
    const amount = readNumber(only[1] ?? only[3]!);
    const unit = (only[2] ?? only[4]!).toLowerCase();
    if (unit.startsWith('beat')) {
        return { stated: true, beats: amount };
    }
    return { stated: true, beats: beat === null ? null : readBarsAsBeats(amount, beat, context) };
}

/**
 * A chord clause starts at its intent phrase ("add a chord", "add chords"), at an elided repeat ("a chord",
 * "an F minor chord"), or at an intent that names the chord in its own words ("add a C major chord").
 */
function buildChordStart(): RegExp {
    const { names, phrases } = getChordVocabulary();
    const roots = longestFirst(names.flat()).map(escapeRegExp).join('|');
    const qualities = longestFirst(Object.values(phrases).flat())
        .map((phrase) =>
            phrase
                .split(' ')
                .map(escapeRegExp)
                .join(String.raw`\s+`)
        )
        .join('|');
    const namedChord = String.raw`an?\s+(?:${roots})(?:\s+(?:${qualities}))?\s+chords?`;
    return new RegExp(
        String.raw`\b(?:(?:add|insert|place)\s+(?:an?\s+)?chords?|a\s+chord|(?:(?:add|insert|place)\s+)?${namedChord})\b`,
        'giu'
    );
}

const CLAUSE_COORDINATOR = /\s*,\s*(?:(?:and then|then|and)\s+)?|\s+(?:and then|then|and)\s+/giu;

/** A chord clause ends where a coordinator hands over to another action's own command ("and mute track B"). */
function findCommandBoundary(projectMasked: string, start: number, end: number): number {
    const catalog = getExecutableAppActionGroundingCatalog();
    const body = projectMasked.slice(start, end);
    const boundary = Array.from(body.matchAll(CLAUSE_COORDINATOR)).find(
        (separator) =>
            separator.index > 0 && isExplicitCommandClause(body.slice(separator.index + separator[0].length), catalog)
    );
    return boundary === undefined ? end : start + boundary.index;
}

/**
 * Where each chord clause of the request runs: from its chord phrase to the next chord, the sentence
 * end, or the coordinator before another action's command.
 */
export function splitChordClauses(prompt: string, context: ProjectContext): ChordClause[] {
    const masked = maskQuotedLabels(prompt);
    const projectMasked = maskChordPrompt(prompt, context);
    const clauses: ChordClause[] = [];
    let previousStart: number | null = null;
    const starts: number[] = [];
    for (const match of masked.matchAll(buildChordStart())) {
        const elided = /^an?\s/iu.test(match[0]);
        const continuesSentence =
            previousStart !== null &&
            !SENTENCE_END.test(masked.slice(previousStart, match.index)) &&
            BARE_COORDINATOR.test(masked.slice(0, match.index));
        if (elided && !continuesSentence) {
            continue;
        }
        previousStart = match.index;
        starts.push(match.index);
    }
    for (const [index, start] of starts.entries()) {
        const nextStart = starts[index + 1] ?? masked.length;
        const sentence = SENTENCE_END.exec(masked.slice(start));
        const sentenceEnd = Math.min(nextStart, sentence === null ? masked.length : start + sentence.index);
        const end = findCommandBoundary(projectMasked, start, sentenceEnd);
        const body = masked.slice(start, end);
        const trimmedEnd = start + body.search(TRAILING_CONNECTIVE);
        const sentenceStart = Math.max(
            ...Array.from(masked.slice(0, start).matchAll(new RegExp(SENTENCE_END, 'gu')), (end) => end.index + 1),
            0
        );
        clauses.push({
            text: prompt.slice(start, trimmedEnd),
            masked: masked.slice(start, trimmedEnd),
            prefix: masked.slice(sentenceStart, start),
            start,
            end: trimmedEnd,
        });
    }
    return clauses;
}

/** Reads one chord clause. Nothing is defaulted: a part the clause does not state reads as absent. */
export function readChordClause(
    clause: ChordClause,
    context: ProjectContext,
    readsWholeRequest: boolean
): ChordClauseReading {
    const { names, phrases } = getChordVocabulary();
    const text = clause.masked.replace(LEADING_INTENT, (intent) => ' '.repeat(intent.length));
    const roots = readRoots(text, names);
    const qualities = readQualities(text, phrases);
    const remaining = blank(
        text,
        [...roots, ...qualities].map((part) => part.span)
    );
    const beat = readBeat(remaining, context);
    const unread = remaining.replace(BEAT_OF_BAR, ' ').replaceAll(POSITION, ' ').replaceAll(LENGTH, ' ');
    return {
        readsWhole: readsWholeRequest && !isNegatedBefore(clause.prefix) && !hasUnreadWords(unread),
        beat,
        roots: distinct(roots.map((root) => root.pitchClass)),
        qualities: distinct(qualities.map((quality) => quality.quality)),
        namesBassNote: BASS_PHRASE.test(text),
        length: readLength(remaining, beat, context),
    };
}
