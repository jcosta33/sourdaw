import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { findQuotedLabelSpans } from './findQuotedLabelSpans';
import { isBlankedQuotedLabel } from './isBlankedQuotedLabel';
import { maskObjectNames } from './maskObjectNames';
import { readCompatibilityForm } from './readCompatibilityForm';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readPlaceTimePhrases } from './readPlaceTimePhrases';
import { readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase } from './requestTimePhrase';
import { ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION } from './timePositionPrepositions';

type Span = { start: number; end: number };

type FindQuotedPlacesInput = {
    prompt: string;
    context: ProjectContext;
    existingPhrases: readonly RequestTimePhrase[];
    unmaskedNames: readonly string[];
    rangeModifiers: string;
};

const LEADING_ARTICLE = /^(?:the|a|an)\s+/iu;
const LEADING_BLANKED_ARTICLE = /^\s*(?:the|a|an)\s+/iu;

function findObjectNameSpans(text: string, names: readonly string[]): Span[] {
    const found: Span[] = [];
    for (const name of names) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        for (const match of text.matchAll(pattern)) {
            const span = { start: match.index, end: match.index + match[0].length };
            if (!found.some((existing) => span.start < existing.end && existing.start < span.end)) {
                found.push(span);
            }
        }
    }
    return found;
}

function coversWholeText(text: string, spans: readonly Span[]): boolean {
    return spans.length > 0 && !/[\p{L}\p{N}]/u.test(blankRanges(text, spans, ' '));
}

function isQuotedContentTimeOrPlace(
    contentText: string,
    maskedInner: string,
    placeNames: readonly string[],
    leadingRangeModifier: RegExp
): boolean {
    const stripped = contentText.replace(LEADING_ARTICLE, '');
    const strippedForCount = stripped.replace(leadingRangeModifier, '');
    if (
        coversWholeText(stripped, [...readFigureTimePhrases(stripped), ...readWordedTimePhrases(stripped)]) ||
        coversWholeText(strippedForCount, [
            ...readFigureTimePhrases(strippedForCount),
            ...readWordedTimePhrases(strippedForCount),
        ])
    ) {
        return true;
    }
    const anchored = `in ${contentText}`;
    const anchoredPhrases = readWordedTimePhrases(anchored);
    if (anchoredPhrases.length > 0 && !/[\p{L}\p{N}]/u.test(blankRanges(anchored, anchoredPhrases, ' ').slice(3))) {
        return true;
    }
    const places = readPlaceTimePhrases(maskedInner, contentText, placeNames);
    return (
        places.length > 0 &&
        !/[\p{L}\p{N}]/u.test(blankRanges(contentText, places, ' ').replace(LEADING_BLANKED_ARTICLE, ''))
    );
}

/**
 * Finds quoted timeline places/times appearing after `in`, `on`, or `to` that the base
 * `readQuotedTimePhrases` leaves unread (such as `in "the Chorus"` or `in "the end"`),
 * masking unmasked device/lane/layer names inside the quoted content first.
 */
export function findQuotedPlacesAfterNameIntroducers({
    prompt,
    context,
    existingPhrases,
    unmaskedNames,
    rangeModifiers,
}: FindQuotedPlacesInput): RequestTimePhrase[] {
    const leadingRangeModifier = new RegExp(`^(?:${rangeModifiers})\\s+`, 'iu');
    const objectNamesMasked = maskObjectNames(prompt, context, []);
    const placeNamesMasked = maskObjectNames(prompt, { ...context, sections: [], markers: [] }, []);
    const rawPlaces: Array<{ name: string }> = [];
    if (context.sections !== undefined) {
        rawPlaces.push(...context.sections);
    }
    if (context.markers !== undefined) {
        rawPlaces.push(...context.markers);
    }
    const placeNames = rawPlaces.map((place) => place.name.normalize('NFKC'));
    const found: RequestTimePhrase[] = [];
    for (const span of findQuotedLabelSpans(objectNamesMasked)) {
        if (
            !isBlankedQuotedLabel(objectNamesMasked.slice(span.start, span.end)) ||
            existingPhrases.some((phrase) => phrase.start === span.start && phrase.end === span.end) ||
            !ENDS_AFTER_NAME_INTRODUCER_AND_PUNCTUATION.test(objectNamesMasked.slice(0, span.start))
        ) {
            continue;
        }
        const inner = prompt.slice(span.start + 1, span.end - 1);
        const compatibility = readCompatibilityForm(inner);
        const contentText = compatibility.write(inner);
        const objectSpans = findObjectNameSpans(contentText, unmaskedNames);
        const maskedInner = blankRanges(
            compatibility.write(placeNamesMasked.slice(span.start + 1, span.end - 1)),
            objectSpans
        );
        if (isQuotedContentTimeOrPlace(contentText, maskedInner, placeNames, leadingRangeModifier)) {
            found.push({
                kind: 'quoted-time',
                start: span.start,
                end: span.end,
                text: prompt.slice(span.start, span.end),
            });
        }
    }
    return found;
}
