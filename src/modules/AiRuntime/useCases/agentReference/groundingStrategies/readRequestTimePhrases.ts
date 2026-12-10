import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { maskObjectNames } from './maskObjectNames';
import { maskQuotedLabels } from './maskQuotedLabels';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readPlaceTimePhrases } from './readPlaceTimePhrases';
import { readUnreadFigures } from './readUnreadFigures';
import { readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase, type TimePhraseSpan } from './requestTimePhrase';

/** What stands between a count of bars and the section it counts back from: "4 bars before the Chorus". */
const BEFORE_SECTION = /^\s+before\s+(?:the\s+)?$/iu;

const BAR_COUNT_END = /\b(?:bars?|measures?)$/iu;

/**
 * The request with every object name and quoted label blanked, every time phrase it states, and every figure or
 * number word no time phrase reads.
 */
export type RequestTimePhraseReading = {
    masked: string;
    phrases: readonly RequestTimePhrase[];
    figures: readonly RequestTimePhrase[];
};

function readPlaceNames({ sections = [], markers = [] }: ProjectContext): string[] {
    return [...sections.map((section) => section.name), ...markers.map((marker) => marker.name)];
}

function countsBarsBefore(text: string, count: TimePhraseSpan, section: TimePhraseSpan): boolean {
    const countsBars =
        count.kind === 'bar-count' ||
        (count.kind === 'unresolved-time' && BAR_COUNT_END.test(text.slice(count.start, count.end)));
    return countsBars && section.kind === 'section' && BEFORE_SECTION.test(text.slice(count.end, section.start));
}

/** "The last 4 bars before the Chorus" is one place, read with the section it counts back from. */
function joinBarsBeforeSections(text: string, phrases: readonly TimePhraseSpan[]): TimePhraseSpan[] {
    const joined: TimePhraseSpan[] = [];
    for (const phrase of phrases) {
        const previous = joined.at(-1);
        if (previous !== undefined && countsBarsBefore(text, previous, phrase)) {
            joined[joined.length - 1] = { kind: 'section', start: previous.start, end: phrase.end };
            continue;
        }
        joined.push(phrase);
    }
    return joined;
}

function withText(prompt: string, span: TimePhraseSpan): RequestTimePhrase {
    return { ...span, text: prompt.slice(span.start, span.end) };
}

/**
 * Every time phrase the whole request states, in text order, and every figure or number word left once they are
 * read. Object names and quoted labels are blanked first, so "the Drum Beat clip" states no time and "the Take 2
 * track" no figure; a section or marker is read by its name and then blanked, so "Bar 9 Drop" states no bar.
 */
export function readRequestTimePhrases(prompt: string, context: ProjectContext): RequestTimePhraseReading {
    const masked = maskQuotedLabels(maskObjectNames(prompt, context, []));
    const places = readPlaceTimePhrases(masked, maskQuotedLabels(prompt), readPlaceNames(context));
    const placeless = blankRanges(masked, places);
    const spans = [...places, ...readFigureTimePhrases(placeless), ...readWordedTimePhrases(placeless)].toSorted(
        (left, right) => left.start - right.start
    );
    const phrases = joinBarsBeforeSections(placeless, spans).map((span) => withText(prompt, span));
    const figures = readUnreadFigures(blankRanges(placeless, spans)).map((span) => withText(prompt, span));
    return { masked, phrases, figures };
}
