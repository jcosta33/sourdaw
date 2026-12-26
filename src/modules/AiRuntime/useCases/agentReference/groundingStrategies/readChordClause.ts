import { type ProjectContext } from '../../../models/ProjectContext';
import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { blankRanges } from '../blankRanges';

import { type ChordClauseReading, type ChordLengthReading } from './chordClauseReading';
import { CHORD_POSITION_PREPOSITION } from './chordPositionPreposition';
import {
    CHORD_TRACK_TARGET,
    CHORD_VERBS,
    DIGIT_ONLY_QUALITIES,
    getChordVocabulary,
    NUMBER_WORDS,
    type Span,
    STRAY_QUANTITY,
} from './chordReaderParts';
import { CHORD_WITHDRAWN_REASON } from './chordResidue';
import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';
import { hasUnreadWords } from './hasUnreadWords';
import { isNegatedBefore } from './isNegatedBefore';
import { isTimePositionFigure } from './isTimePositionFigure';
import { longestFirst } from './longestFirst';
import { readBarPositionBeat } from './readBarPositionBeat';
import { readChordMeter } from './readChordMeter';

/**
 * The root a lowercase letter before a quality word stands for ("in a minor", "d minor"). It names a root
 * the clause states but no pitch class resolves, so it matches no value of a call and only counts the mention.
 */
const UNRESOLVED_ROOT = -1;

/**
 * `prefix` is the masked text from the start of the clause's sentence up to the clause; `start` and
 * `end` are the clause's span in the prompt.
 */
export type ChordClause = { text: string; masked: string; prefix: string; start: number; end: number };

const LEADING_INTENT = new RegExp(
    String.raw`^[\s,]*(?:(?:and|then)\s+)?(?:(?:${CHORD_VERBS})\s+(?:an?\s+)?)?chords?\b`,
    'iu'
);
const LEADING_VERB = new RegExp(String.raw`^[\s,]*(?:(?:and|then)\s+)?(?:${CHORD_VERBS})(?=\s)`, 'iu');
const LEADING_ONE = /^\s+(one)\s+/iu;
const QUALITY_BEFORE_ROOT = /^(?:\s+chords?)?\s+(?:on|in)\s+$/iu;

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

function readDigitSuffixedChords(text: string, names: readonly (readonly string[])[]) {
    const roots = longestFirst(names.flat()).map(escapeRegExp).join('|');
    const pattern = new RegExp(
        `(?<![${LETTER_OR_ACCIDENTAL}])(${roots})(${DIGIT_ONLY_QUALITIES})(?![${LETTER_OR_ACCIDENTAL}])`,
        'gu'
    );
    return Array.from(text.matchAll(pattern)).flatMap((match) => {
        const rootText = match[1];
        const qualityText = match[2];
        if (rootText === undefined || qualityText === undefined) {
            return [];
        }
        const pitchClass = names.findIndex((spellings) => spellings.includes(rootText));
        if (pitchClass < 0) {
            return [];
        }
        const rootEnd = match.index + rootText.length;
        return [
            {
                root: { pitchClass, span: { start: match.index, end: rootEnd } },
                quality: { quality: qualityText, span: { start: rootEnd, end: rootEnd + qualityText.length } },
            },
        ];
    });
}

function stripLeadingChordIntent(
    raw: string,
    names: readonly (readonly string[])[],
    phrases: Readonly<Record<string, readonly string[]>>
): string {
    if (LEADING_INTENT.test(raw)) {
        return raw.replace(LEADING_INTENT, (intent) => ' '.repeat(intent.length));
    }
    const verbMatch = LEADING_VERB.exec(raw);
    if (verbMatch === null) {
        return raw;
    }
    const withoutVerb = ' '.repeat(verbMatch[0].length) + raw.slice(verbMatch[0].length);
    const oneMatch = LEADING_ONE.exec(withoutVerb.slice(verbMatch[0].length));
    if (oneMatch === null) {
        return withoutVerb;
    }
    const afterOne = withoutVerb.slice(verbMatch[0].length + oneMatch[0].length);
    const roots = longestFirst(names.flat()).map(escapeRegExp).join('|');
    const qualities = longestFirst(Object.values(phrases).flat())
        .map((phrase) =>
            phrase
                .split(' ')
                .map(escapeRegExp)
                .join(String.raw`\s+`)
        )
        .join('|');
    const startsWithRoot = new RegExp(`^(?:${roots})(?![${LETTER_OR_ACCIDENTAL}])`, 'u').test(afterOne);
    const startsWithQuality = new RegExp(`^(?:${qualities})(?![${LETTER_OR_DIGIT}])`, 'iu').test(afterOne);
    if (!startsWithRoot && !startsWithQuality) {
        return withoutVerb;
    }
    return ' '.repeat(verbMatch[0].length + oneMatch[0].length) + afterOne;
}

/** Whether only whitespace, nothing, or one hyphen lies between the end of a root and the start of the quality span. */
function isDirectlyAfterRoot(text: string, quality: Span, roots: readonly { span: Span }[]): boolean {
    return roots.some(({ span }) => {
        if (span.end > quality.start) {
            return false;
        }
        const between = text.slice(span.end, quality.start);
        return between.trim().length === 0 || between === '-' || between === '‐';
    });
}

/** Whether a quality-first phrase ("minor chord on D", "major chord in C") opens directly onto a real root. */
function isDirectlyBeforeRoot(text: string, quality: Span, roots: readonly { span: Span }[]): boolean {
    return roots.some(
        ({ span }) => quality.end <= span.start && QUALITY_BEFORE_ROOT.test(text.slice(quality.end, span.start))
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
    const withoutIntent = stripLeadingChordIntent(clause.masked, names, phrases);
    const text = withoutIntent.replace(CHORD_TRACK_TARGET, (target) => ' '.repeat(target.length));
    const digitSuffixed = readDigitSuffixedChords(text, names);
    const roots = readRoots(text, names);
    const allRoots = [...roots, ...digitSuffixed.map((entry) => entry.root)];
    const lowercaseRoots = readLowercaseRoots(text, allRoots);
    // A quality counts only straight after a root (or directly before a real root via on/in).
    const qualities = [
        ...readQualities(text, phrases).filter(
            (quality) =>
                isDirectlyAfterRoot(text, quality.span, [...allRoots, ...lowercaseRoots]) ||
                isDirectlyBeforeRoot(text, quality.span, allRoots)
        ),
        ...digitSuffixed.map((entry) => entry.quality),
    ];
    const remaining = blankRanges(
        text,
        [...allRoots, ...qualities].map((part) => part.span),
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
        roots: [...allRoots.map((root) => root.pitchClass), ...lowercaseRoots.map(() => UNRESOLVED_ROOT)],
        qualities: qualities.map((quality) => quality.quality),
        namesBassNote: BASS_PHRASE.test(text),
        length: readLength(remaining, text, beat, context),
    };
}
