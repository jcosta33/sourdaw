import { blankRanges } from '../blankRanges';

import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { isBlankedQuotedLabel } from './isBlankedQuotedLabel';
import { isRepetitionPhrase } from './isRepetitionPhrase';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readPlaceTimePhrases } from './readPlaceTimePhrases';
import { readUnreadFigures } from './readUnreadFigures';
import { readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';
import {
    ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION,
    ENDS_AFTER_TIME_PREPOSITION_AND_PUNCTUATION,
} from './timePositionPrepositions';

/**
 * What the quoted-time reader needs besides the request: the project's section and marker names and the request
 * with object names masked but its places left to read, which a quoted place is read from, and whether a quoted
 * label after "to", "on" or "in" may be a time because no called command takes a name or label.
 */
export type QuotedTimeReading = {
    placeMasked: string;
    placeNames: readonly string[];
    afterNameIntroducers: boolean;
};

/**
 * Whether a quoted label in a time position states a time or a figure, read as if the time preposition led its
 * content, so a word that is a figure only there ("first", "one") reads as one: `at the "first"`.
 */
function statesTimeOrFigure(content: string): boolean {
    const text = `at ${content.normalize('NFKC')}`;
    const phrases = [...readFigureTimePhrases(text), ...readWordedTimePhrases(text)];
    return phrases.length > 0 || readUnreadFigures(blankRanges(text, phrases)).length > 0;
}

/**
 * Whether a quoted label's content names a place on the timeline with no figure: a section or marker the project
 * names ("the Chorus"), or a position anchor ("the end", "the playhead"), which the anchor lexicon reads with the
 * word that makes it a time, so the content is read as if the time preposition led it.
 */
function statesPlace(content: string, placeMasked: string, placeNames: readonly string[]): boolean {
    const text = content.normalize('NFKC');
    return (
        readPlaceTimePhrases(placeMasked.normalize('NFKC'), text, placeNames).length > 0 ||
        readWordedTimePhrases(`at ${text}`).length > 0
    );
}

/** Whether a quoted label's whole content is a time phrase or a named place, with nothing of a name left over. */
function isWhollyTimeOrPlace(
    content: string,
    rawContent: string,
    placeMasked: string,
    placeNames: readonly string[]
): boolean {
    const text = content.normalize('NFKC');
    const phrases = [...readFigureTimePhrases(text), ...readWordedTimePhrases(text)];
    const spans = [...phrases, ...readUnreadFigures(blankRanges(text, phrases))];
    if (spans.length > 0 && !/[\p{L}\p{N}]/u.test(blankRanges(text, spans, ' '))) {
        return true;
    }
    const normalizedRaw = rawContent.normalize('NFKC');
    const places = readPlaceTimePhrases(placeMasked.normalize('NFKC'), normalizedRaw, placeNames);
    return places.length > 0 && !/[\p{L}\p{N}]/u.test(blankRanges(normalizedRaw, places, ' '));
}

/**
 * Whether a quoted label is a stated time: its whole content is a repetition ("twice"), wherever it stands; it
 * stands after a time preposition and its content states a time, a figure or a place; or it stands after "to",
 * "on" or "in", no called command takes a name or label, and its whole content is a time phrase or named place.
 * Only a determiner, a hedge or punctuation may stand between the preposition and the opening quote (`at the "bar 9"`,
 * `at - "bar 9"`, `at about "bar 9"`).
 */
function isQuotedTime(
    prompt: string,
    objectMasked: string,
    span: { start: number; end: number },
    reading: QuotedTimeReading
): boolean {
    const content = objectMasked.slice(span.start + 1, span.end - 1);
    const before = objectMasked.slice(0, span.start);
    if (isRepetitionPhrase(content)) {
        return true;
    }
    const placeContent = reading.placeMasked.slice(span.start + 1, span.end - 1);
    const rawContent = prompt.slice(span.start + 1, span.end - 1);
    if (ENDS_AFTER_TIME_PREPOSITION_AND_PUNCTUATION.test(before)) {
        return statesTimeOrFigure(content) || statesPlace(rawContent, placeContent, reading.placeNames);
    }
    return (
        reading.afterNameIntroducers &&
        ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION.test(before) &&
        isWhollyTimeOrPlace(content, rawContent, placeContent, reading.placeNames)
    );
}

/**
 * Each quoted label that remains once project object names are masked and that states a time, quoted as the
 * request wrote it, quotation marks included. Any other quoted label stays masked, so a quoted string a command
 * takes as its own name or label stays that command's.
 */
export function readQuotedTimePhrases(
    prompt: string,
    objectMasked: string,
    reading: QuotedTimeReading
): RequestTimePhrase[] {
    const timeLabels = findQuotedLabelSpans(objectMasked).filter(
        (span) =>
            isBlankedQuotedLabel(objectMasked.slice(span.start, span.end)) &&
            isQuotedTime(prompt, objectMasked, span, reading)
    );
    return timeLabels.map((span): RequestTimePhrase => ({
        kind: 'quoted-time',
        ...span,
        text: prompt.slice(span.start, span.end),
    }));
}
