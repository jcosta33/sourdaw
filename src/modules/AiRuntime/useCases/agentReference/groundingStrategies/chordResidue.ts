import { SENTENCE_END } from './chordReaderParts';
import { getRetractionCues } from './getRetractionCues';
import { hasBareRootPosition } from './hasBareRootPosition';
import { hasChordVocabulary } from './hasChordVocabulary';
import { resolvesToPlannedCommand } from './resolvesToPlannedCommand';
import { splitChordSegments } from './splitChordSegments';

export type Span = { start: number; end: number };

export const CHORD_OUTSIDE_REASON = 'The request mentions a chord outside the part read for this call';
export const CHORD_WITHDRAWN_REASON = 'The request withdraws or negates the chord';
export const CHORD_LIST_REASON = 'The chord list does not pair exactly with the positions it names';

export const WORD = /[\p{L}\p{N}]+/gu;
const REFERRING_WORD = /\b(?:it|them|those|that|this)\b/iu;
/** A word that points back at something already said, or counts or orders what was added. */
const POINTING_WORD =
    /\b(?:it|them|those|that|this|one|first|second|last|previous|next|another|both|each|every|same|other)\b/iu;
const CHANGE_VERB =
    /\b(?:make|turn|change|set|move|shift|transpose|raise|lower|extend|shorten|lengthen|double|swap|replace)\b/iu;
/** Quote marks and the project-name mask: what a masked quotation or name leaves of a segment. */
const MASKED_TEXT = /["'“”‘’□]/u;
/** A quotation whose words were masked: its quote marks around nothing but blanks. */
const MASKED_QUOTATION = /["“‘']\s+["”’']/u;

/** A segment that is nothing but a masked quotation, whose hidden words may say anything. */
function isQuotationAlone(segment: string): boolean {
    return segment.match(WORD) === null && MASKED_QUOTATION.test(segment);
}
export const CLAUSE_COORDINATOR = /\s*,\s*(?:(?:and then|then|and)\s+)?|\s+(?:and then|then|and)\s+/giu;

function blank(text: string, spans: readonly Span[]): string {
    return spans.reduce(
        (result, span) => result.slice(0, span.start) + ' '.repeat(span.end - span.start) + result.slice(span.end),
        text
    );
}

function changesWhatWasAdded(text: string): boolean {
    return text
        .split(new RegExp(SENTENCE_END, 'gu'))
        .some((sentence) => REFERRING_WORD.test(sentence) && CHANGE_VERB.test(sentence));
}

/** Politeness and sequencing words that may stand beside a chord request and ask for nothing. */
const POLITE_WORDS = new Set([
    'please',
    'could',
    'can',
    'would',
    'will',
    'you',
    'i',
    'need',
    'to',
    'kindly',
    'now',
    'then',
    'also',
    'next',
    'first',
    'and',
    'ok',
    'okay',
]);

/** Closed list of closing courtesies. None carries a verb or a referring word, so none can change a chord. */
const CLOSING_COURTESY = /\b(?:thanks|thank you|cheers|sounds good|great|perfect|please)\b/giu;

function isClosingCourtesy(words: readonly string[]): boolean {
    const remainder = words.join(' ').replaceAll(CLOSING_COURTESY, ' ');
    return words.length > 0 && remainder.trim().length === 0;
}

/**
 * Another command owns a segment only when the batch holds a call of the very action the segment
 * resolves to, and the segment talks neither of chords nor of something already added ("the first").
 */
function isOwnedCommand(segment: string, plannedActionNames: readonly string[]): boolean {
    return (
        resolvesToPlannedCommand(segment, plannedActionNames) &&
        !hasChordVocabulary(segment) &&
        !POINTING_WORD.test(segment)
    );
}

/**
 * A segment outside the chord is owned when it holds at least one word and is politeness alone, or when
 * a call the batch holds owns it. A segment with no word that only a masked quotation or name left is
 * unowned, since the quoted text may say anything.
 */
function isOwnedSegment(segment: string, plannedActionNames: readonly string[]): boolean {
    const words = (segment.match(WORD) ?? []).map((word) => word.toLowerCase());
    if (words.length === 0) {
        return !MASKED_TEXT.test(segment);
    }
    if (words.every((word) => POLITE_WORDS.has(word)) || isClosingCourtesy(words)) {
        return true;
    }
    return isOwnedCommand(segment, plannedActionNames);
}

/**
 * Why the prompt outside the read chord spans is not owned, or null when it is. A retraction names the
 * withdrawal. With chord spans read, every segment outside them (quotations and project names masked)
 * must be politeness or the words of a command the batch holds a call for; anything else may correct,
 * move or add a chord and refuses. With no chord span the prompt is only refused when it still talks of
 * chords. `masked` is the prompt after `maskChordPrompt`; the spans index into it.
 */
export function readChordTalkOutside(
    masked: string,
    spans: readonly Span[],
    plannedActionNames: readonly string[]
): string | null {
    const rest = blank(masked, spans);
    if (getRetractionCues(rest.toLowerCase()).length > 0) {
        return CHORD_WITHDRAWN_REASON;
    }
    if (spans.some((span) => splitChordSegments(masked.slice(span.start, span.end)).some(isQuotationAlone))) {
        return CHORD_OUTSIDE_REASON;
    }
    if (spans.length === 0) {
        const talksOfChords = hasChordVocabulary(rest) || hasBareRootPosition(rest) || changesWhatWasAdded(rest);
        return talksOfChords ? CHORD_OUTSIDE_REASON : null;
    }
    return splitChordSegments(rest).every((segment) => isOwnedSegment(segment, plannedActionNames))
        ? null
        : CHORD_OUTSIDE_REASON;
}
