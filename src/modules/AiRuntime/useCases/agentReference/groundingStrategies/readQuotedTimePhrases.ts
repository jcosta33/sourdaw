import { blankRanges } from '../blankRanges';

import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { isBlankedQuotedLabel } from './isBlankedQuotedLabel';
import { isRepetitionPhrase } from './isRepetitionPhrase';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readUnreadFigures } from './readUnreadFigures';
import { readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';

/**
 * The words that put what follows in a time position: "at bar 9", "for 2 bars", "until the end". "to", "in" and
 * "on" are left out on purpose, as are "named" and "called": they introduce names and targets ("rename it to
 * "Intro bar 1"", "in "Verse 2""), so a quoted label after one is a name its own command takes, never a time.
 */
export const TIME_POSITION_PREPOSITIONS = [
    'at',
    'for',
    'from',
    'until',
    'till',
    'through',
    'thru',
    'after',
    'before',
    'during',
    'since',
    'by',
    'within',
    'over',
    'around',
] as const;

const AFTER_TIME_PREPOSITION = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${TIME_POSITION_PREPOSITIONS.join('|')})\s*$`,
    'iu'
);

/** Whether a quoted label's content states a time or a figure, read alone as the request's text is. */
function statesTimeOrFigure(content: string): boolean {
    const text = content.normalize('NFKC');
    const phrases = [...readFigureTimePhrases(text), ...readWordedTimePhrases(text)];
    return phrases.length > 0 || readUnreadFigures(blankRanges(text, phrases)).length > 0;
}

/**
 * Whether a quoted label is a stated time: its whole content is a repetition ("twice"), wherever it stands, or it
 * stands right after a time preposition and its content states a time or a figure.
 */
function isQuotedTime(objectMasked: string, span: { start: number; end: number }): boolean {
    const content = objectMasked.slice(span.start + 1, span.end - 1);
    return (
        isRepetitionPhrase(content) ||
        (AFTER_TIME_PREPOSITION.test(objectMasked.slice(0, span.start)) && statesTimeOrFigure(content))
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
