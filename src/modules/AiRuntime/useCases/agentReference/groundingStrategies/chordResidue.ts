import { blankRanges } from '../blankRanges';

import { type Span, SENTENCE_END, WORD } from './chordReaderParts';
import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { getRetractionCues } from './getRetractionCues';
import { hasBareRootPosition } from './hasBareRootPosition';
import { hasChordVocabulary } from './hasChordVocabulary';
import { hasMaskedQuotation } from './hasMaskedQuotation';
import { hasUnreadMark } from './hasUnreadMark';
import { isOwnedByOtherCommand, type PlannedCallSummary } from './isOwnedByOtherCommand';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { readChordSegmentSeparators } from './readChordSegmentSeparators';
import { type ChordSegmentPair, splitChordSegmentPairs } from './splitChordSegmentPairs';

export const CHORD_OUTSIDE_REASON = 'The request mentions a chord outside the part read for this call';
export const CHORD_WITHDRAWN_REASON = 'The request withdraws or negates the chord';
export const CHORD_LIST_REASON = 'The chord list does not pair exactly with the positions it names';

const REFERRING_WORD = /\b(?:it|them|those|that|this)\b/iu;
const CHANGE_VERB =
    /\b(?:make|turn|change|set|move|shift|transpose|raise|lower|extend|shorten|lengthen|double|swap|replace)\b/iu;
/** Quote marks and the project-name mask: what a masked quotation or name leaves of a segment. */
const MASKED_TEXT = /["'“”‘’□]/u;
export const CLAUSE_COORDINATOR = /\s*[,，]\s*(?:(?:and then|then|and)\s+)?|\s+(?:and then|then|and)\s+/giu;

/**
 * Whether a quotation of the prompt reaches into a chord span, whatever the quote holds: a project name, an id
 * or free text. Only paired quote marks count; an apostrophe inside or at the end of a word is no quotation.
 * Both the project-masked text and the raw prompt are paired, because the clause reader blanks the quotes it
 * pairs on the raw prompt, while a project name holding a quote character hides that character from the masked
 * text, so the two pairings can differ. A quotation either one finds counts. The texts have equal length, so
 * their offsets match.
 */
function quotesInto(masked: string, raw: string, spans: readonly Span[]): boolean {
    const quotes = [...findQuotedLabelSpans(masked), ...findQuotedLabelSpans(raw)];
    return spans.some((span) => quotes.some((quote) => quote.start < span.end && quote.end > span.start));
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
 * A segment outside the chord is owned when it holds at least one word and is politeness alone with no
 * quotation, a leading "let's" before the first chord, or when a call the batch holds owns the whole of it.
 * A segment with no word that only a masked quotation or name left is unowned, since the quoted text may say
 * anything.
 */
function isOwnedSegment(
    pair: ChordSegmentPair,
    plannedActionNames: readonly string[],
    plannedCalls: readonly PlannedCallSummary[],
    isBeforeFirstChord: boolean
): boolean {
    const { masked: segment, raw: rawSegment } = pair;
    const words = (segment.match(WORD) ?? []).map((word) => word.toLowerCase());
    if (words.length === 0) {
        return !MASKED_TEXT.test(segment) && !hasUnreadMark(segment);
    }
    if (isBeforeFirstChord && /^let['’]s$/iu.test(segment)) {
        return (
            !hasUnreadMark(segment) && !hasMaskedQuotation(segment) && !segment.includes(PROJECT_REFERENCE_MASK_GLYPH)
        );
    }
    if (words.every((word) => POLITE_WORDS.has(word)) || isClosingCourtesy(words)) {
        // A masked project name here may be a chord root the masking hid ("Also G"), so it never counts as filler.
        return (
            !hasUnreadMark(segment) && !hasMaskedQuotation(segment) && !segment.includes(PROJECT_REFERENCE_MASK_GLYPH)
        );
    }
    // The command's own mark check runs there, where a percent sign is judged as the unit of a figure.
    return isOwnedByOtherCommand(segment, plannedActionNames, rawSegment, plannedCalls);
}

/**
 * The separators (trimmed, lowercased) that only list or sequence the parts of a request: nothing, sentence
 * ends, commas, semicolons, colons, brackets, dashes and an ampersand, each alone or before one of the plain
 * joining words "and", "then", "and then", "also", "plus" and "as well as", or one of those words alone. The set
 * is closed because every other joiner ("or", "but", "unless", "instead of", "except", "so", "while", "after",
 * "before", "with", "for", and the marks "/" and "|", which read as "or") makes a part conditional on, an
 * alternative to or an exception of its neighbour, and a chord beside it would be added unconditionally.
 */
const NEUTRAL_SEPARATOR = /^[\s.;!?。；,，:()[\]{}\-–—&]*(?:(?:and then|then|and|also|plus|as well as)[\s,，]*)?$/u;

/**
 * Why the prompt outside the read chord spans is not owned, or null when it is. A retraction names the
 * withdrawal. With chord spans read, every segment outside them (quotations and project names masked)
 * must be politeness or the words of a command the batch holds a call for; anything else may correct,
 * move or add a chord and refuses. With no chord span the prompt is only refused when it still talks of
 * chords. `masked` is the prompt after `maskChordPrompt`; the spans index into it. `raw` is the prompt as
 * written, of the same length.
 */
export function readChordTalkOutside(
    masked: string,
    raw: string,
    spans: readonly Span[],
    planned: { actionNames: readonly string[]; calls?: readonly PlannedCallSummary[] }
): string | null {
    const rest = blankRanges(masked, spans, ' ');
    if (getRetractionCues(rest.toLowerCase()).length > 0) {
        return CHORD_WITHDRAWN_REASON;
    }
    if (quotesInto(masked, raw, spans)) {
        return CHORD_OUTSIDE_REASON;
    }
    if (spans.length === 0) {
        const talksOfChords = hasChordVocabulary(rest) || hasBareRootPosition(rest) || changesWhatWasAdded(rest);
        return talksOfChords ? CHORD_OUTSIDE_REASON : null;
    }
    if (!readChordSegmentSeparators(rest).every((separator) => NEUTRAL_SEPARATOR.test(separator))) {
        return CHORD_OUTSIDE_REASON;
    }
    const restRaw = blankRanges(raw, spans, ' ');
    const firstChordStart = Math.min(...spans.map((span) => span.start));
    const plannedCalls = planned.calls ?? [];
    return splitChordSegmentPairs(rest, restRaw).every((pair) =>
        isOwnedSegment(pair, planned.actionNames, plannedCalls, pair.start < firstChordStart)
    )
        ? null
        : CHORD_OUTSIDE_REASON;
}
