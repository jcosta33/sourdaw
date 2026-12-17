import { blankRanges } from '../blankRanges';

import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { isBlankedQuotedLabel } from './isBlankedQuotedLabel';
import { isRepetitionPhrase } from './isRepetitionPhrase';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readUnreadFigures } from './readUnreadFigures';
import { readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';
import { ENDS_AFTER_TIME_PREPOSITION_AND_PUNCTUATION } from './timePositionPrepositions';

/** Whether a quoted label's content states a time or a figure, read alone as the request's text is. */
function statesTimeOrFigure(content: string): boolean {
    const text = content.normalize('NFKC');
    const phrases = [...readFigureTimePhrases(text), ...readWordedTimePhrases(text)];
    return phrases.length > 0 || readUnreadFigures(blankRanges(text, phrases)).length > 0;
}

/**
 * Whether a quoted label is a stated time: its whole content is a repetition ("twice"), wherever it stands, or it
 * stands after a time preposition and its content states a time or a figure. Only a determiner or punctuation may
 * stand between the preposition and the opening quote (`at the "bar 9"`, `at - "bar 9"`, `at ("bar 9")`).
 */
function isQuotedTime(objectMasked: string, span: { start: number; end: number }): boolean {
    const content = objectMasked.slice(span.start + 1, span.end - 1);
    return (
        isRepetitionPhrase(content) ||
        (ENDS_AFTER_TIME_PREPOSITION_AND_PUNCTUATION.test(objectMasked.slice(0, span.start)) &&
            statesTimeOrFigure(content))
    );
}

/**
 * Each quoted label that remains once project object names are masked and that states a time, quoted as the
 * request wrote it, quotation marks included. Any other quoted label stays masked, so a quoted string a command
 * takes as its own name or label stays that command's.
 */
export function readQuotedTimePhrases(prompt: string, objectMasked: string): RequestTimePhrase[] {
    const timeLabels = findQuotedLabelSpans(objectMasked).filter(
        (span) => isBlankedQuotedLabel(objectMasked.slice(span.start, span.end)) && isQuotedTime(objectMasked, span)
    );
    return timeLabels.map((span): RequestTimePhrase => ({
        kind: 'quoted-time',
        ...span,
        text: prompt.slice(span.start, span.end),
    }));
}
