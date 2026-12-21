import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import { getChordVocabulary, NUMBER_WORDS, type Span, STRAY_QUANTITY } from './chordReaderParts';
import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { escapeRegExp } from './escapeRegExp';
import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';
import { hasUnreadWords } from './hasUnreadWords';
import { isNegatedBefore } from './isNegatedBefore';
import { isTimePositionFigure } from './isTimePositionFigure';
import { readBarPositionBeat } from './readBarPositionBeat';
import { readChordMeter } from './readChordMeter';

/**
 * The root a lowercase letter before a quality word stands for ("in a minor", "d minor"). It names a root
 * the clause states but no pitch class resolves, so it matches no value of a call and only counts the mention.
 */
export const UNRESOLVED_ROOT = -1;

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
    /** Why the request is refused for this call, in words the user can read; null leaves the generic reason. */
    refusal: string | null;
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

const LEADING_INTENT = /^[\s,]*(?:(?:and|then)\s+)?(?:(?:add|insert|place)\s+(?:an?\s+)?)?chords?\b/iu;

const NUMBER = String.raw`\d+(?:\.\d+)?|${Object.keys(NUMBER_WORDS).join('|')}`;
const UNIT = String.raw`beats?|bars?`;
const BEAT_OF_BAR = new RegExp(String.raw`\bbeats?\s+(?:${NUMBER})\s+(?:of|in)\s+bars?\s+(?:${NUMBER})`, 'iu');
const POSITION = new RegExp(String.raw`\b(beat|bar)s?\s+(\d+(?:\.\d+)?)\b`, 'giu');
const LENGTH = new RegExp(
    String.raw`\b(?:for|lasting|lasts|spanning)\s+(${NUMBER})\s+(${UNIT})\b|\b(${NUMBER})\s+(${UNIT})\s+long\b`,
    'giu'
);
/** The word directly before a position figure must be a point preposition: "for bar 3" places nothing. */
const POINT_BEFORE_END = new RegExp(String.raw`(?:^|\s)${CHORD_POSITION_PREPOSITION}\s+$`, 'iu');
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

function dropEnclosed<Item extends { span: Span }>(items: readonly Item[]): Item[] {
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

const LOWERCASE_LETTER = /(?<![\p{L}\p{N}#♯♭])[a-g](?![\p{L}\p{N}#♯♭])/gu;
const MINOR_KEY_INTRODUCER = /\b(?:in|of|key)\s+$/u;

/**
 * Roots written as a lowercase letter right before a quality word ("in a minor", "d minor"). The letter "a"
 * is an article everywhere else, so it counts only directly after "in", "of" or "key"; a letter the root
 * spellings already matched is not counted twice.
 */
function readLowercaseRoots(text: string, known: readonly { span: Span }[]) {
    const quality = new RegExp(`^\\s+${getChordVocabularyPatterns().quality.source}`, 'iu');
    const letters = Array.from(text.matchAll(LOWERCASE_LETTER)).filter(
        (letter) =>
            (letter[0] !== 'a' || MINOR_KEY_INTRODUCER.test(text.slice(0, letter.index))) &&
            quality.test(text.slice(letter.index + 1))
    );
    const spans = letters.map((letter) => ({ span: { start: letter.index, end: letter.index + 1 } }));
    return spans.filter(
        ({ span }) => !known.some((root) => root.span.start <= span.start && root.span.end >= span.end)
    );
}

function readQualities(text: string, phrases: Readonly<Record<string, readonly string[]>>) {
    const qualities = Object.entries(phrases).flatMap(([quality, qualityPhrases]) =>
        qualityPhrases.flatMap((phrase) => {
            const words = phrase
                .split(' ')
                .map(escapeRegExp)
                .join(String.raw`\s+`);
            const pattern = new RegExp(`(?<![${LETTER_OR_DIGIT}])${words}(?![${LETTER_OR_DIGIT}])`, 'giu');
            return findSpans(text, pattern).map((span) => ({ quality, span }));
        })
    );
    return dropEnclosed(qualities);
}

function readNumber(raw: string): number {
    return NUMBER_WORDS[raw.toLowerCase()] ?? Number(raw);
}

/** Bars count as beats only where exactly one meter holds from the chord's beat to its end. */
function readBarsAsBeats(bars: number, atBeat: number, context: ProjectContext): number | null {
    const meter = readChordMeter(context);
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

/**
 * `text` is the clause with its roots and qualities blanked; `written` is the same clause as the user wrote it,
 * so the preposition before a position is checked on the user's own words ("in C major beat 4" places nothing).
 */
function readBeat(text: string, written: string, context: ProjectContext): number | null {
    if (BEAT_OF_BAR.test(text)) {
        return null;
    }
    const positions = Array.from(text.matchAll(POSITION));
    const [only] = positions;
    if (positions.length !== 1 || only === undefined) {
        return null;
    }
    const [, positionUnit, figure] = only;
    if (positionUnit === undefined) {
        return null;
    }
    const stated = {
        kind: 'unread-figure',
        start: only.index,
        end: only.index + only[0].length,
        text: only[0],
    } as const;
    if (!isTimePositionFigure(text, stated) || !POINT_BEFORE_END.test(written.slice(0, only.index))) {
        return null;
    }
    const value = Number(figure);
    if (positionUnit.toLowerCase() === 'beat') {
        return value;
    }
    return Number.isInteger(value) && value >= 1 ? readBarPositionBeat(value, context) : null;
}

/** How many length phrases the text states once its positions are taken out. */
function countLengths(text: string): number {
    return Array.from(text.replace(BEAT_OF_BAR, ' ').replaceAll(POSITION, ' ').matchAll(LENGTH)).length;
}

/**
 * Whether the blanked clause leaves a quantity unread: a stray figure or quantity word in `rest`, or a length
 * phrase that only matches once a root or quality is blanked out ("for C major 2 beats"), which is no contiguous
 * length in the clause as the user wrote it.
 */
function hasLooseQuantity(rest: string, written: string, lengthCount: number): boolean {
    return STRAY_QUANTITY.test(rest) || countLengths(written) !== lengthCount;
}

/** `text` is the clause with its roots and qualities blanked; `written` is the clause as the user wrote it. */
function readLength(text: string, written: string, beat: number | null, context: ProjectContext): ChordLengthReading {
    const withoutPositions = text.replace(BEAT_OF_BAR, ' ').replaceAll(POSITION, ' ');
    const lengths = Array.from(withoutPositions.matchAll(LENGTH));
    const rest = withoutPositions.replaceAll(LENGTH, ' ');
    const stray = hasLooseQuantity(rest, written, lengths.length);
    if (lengths.length === 0 && !stray) {
        return { stated: false };
    }
    const [only] = lengths;
    if (lengths.length !== 1 || only === undefined || stray) {
        return { stated: true, beats: null };
    }
    const amountText = only[1] ?? only[3];
    const unitText = only[2] ?? only[4];
    if (amountText === undefined || unitText === undefined) {
        return { stated: true, beats: null };
    }
    const amount = readNumber(amountText);
    const unit = unitText.toLowerCase();
    if (unit.startsWith('beat')) {
        return { stated: true, beats: amount };
    }
    return { stated: true, beats: beat === null ? null : readBarsAsBeats(amount, beat, context) };
}

/** Whether only whitespace, or nothing, lies between the end of a root and the start of the quality span. */
function isDirectlyAfterRoot(text: string, quality: Span, roots: readonly { span: Span }[]): boolean {
    return roots.some(
        ({ span }) => span.end <= quality.start && text.slice(span.end, quality.start).trim().length === 0
    );
}

/** How many positions ("beat 4", "bar 2", "beat 3 of bar 2") the text states. */
function countPositions(text: string): number {
    return (BEAT_OF_BAR.test(text) ? 1 : 0) + Array.from(text.matchAll(POSITION)).length;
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
    const lowercaseRoots = readLowercaseRoots(text, roots);
    // A quality counts only straight after a root; one anywhere else stays in the clause as an unread word.
    const qualities = readQualities(text, phrases).filter((quality) =>
        isDirectlyAfterRoot(text, quality.span, [...roots, ...lowercaseRoots])
    );
    const remaining = blankRanges(
        text,
        [...roots, ...qualities].map((part) => part.span),
        ' '
    );
    const isContiguous = countPositions(text) === countPositions(remaining);
    const beat = isContiguous ? readBeat(remaining, text, context) : null;
    const unread = remaining.replace(BEAT_OF_BAR, ' ').replaceAll(POSITION, ' ').replaceAll(LENGTH, ' ');
    const negated = isNegatedBefore(clause.prefix);
    return {
        readsWhole: readsWholeRequest && !negated && isContiguous && !hasUnreadWords(unread),
        refusal: negated ? CHORD_WITHDRAWN_REASON : null,
        beat,
        // Every mention counts, so a root or a quality the clause names twice is no single value to match.
        roots: [...roots.map((root) => root.pitchClass), ...lowercaseRoots.map(() => UNRESOLVED_ROOT)],
        qualities: qualities.map((quality) => quality.quality),
        namesBassNote: BASS_PHRASE.test(text),
        length: readLength(remaining, text, beat, context),
    };
}
