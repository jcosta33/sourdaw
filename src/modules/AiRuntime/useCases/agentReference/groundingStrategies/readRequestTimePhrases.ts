import { type ProjectContext } from '../../../models/ProjectContext';
import { blankRanges } from '../blankRanges';

import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { maskObjectNames } from './maskObjectNames';
import { maskQuotedLabels } from './maskQuotedLabels';
import { readCompatibilityForm, type CompatibilityForm } from './readCompatibilityForm';
import { readFigureTimePhrases } from './readFigureTimePhrases';
import { readPlaceTimePhrases } from './readPlaceTimePhrases';
import { readQuotedTimePhrases } from './readQuotedTimePhrases';
import { readUnreadFigures } from './readUnreadFigures';
import { readWordedTimePhrases } from './readWordedTimePhrases';
import { type RequestTimePhrase, type TimePhraseSpan } from './requestTimePhrase';

type Span = { start: number; end: number };

/** What stands between a count of bars and the section it counts back from: "4 bars before the Chorus". */
const BEFORE_SECTION = /^\s+before\s+(?:the\s+)?$/iu;

const BAR_COUNT_END = /\b(?:bars?|measures?)$/iu;

/**
 * The request with every object name and quoted label blanked, every time phrase it states, and every figure or
 * number word no time phrase reads.
 */
export type RequestTimePhraseReading = {
    masked: string;
    /**
     * The request as the phrases were read from it, aligned with it: every object name and quoted label blanked
     * and every section and marker the guard reads as a place left to read.
     */
    objectMasked: string;
    phrases: readonly RequestTimePhrase[];
    figures: readonly RequestTimePhrase[];
};

/** How the request is read beyond the project: what the called commands take. */
export type RequestTimePhraseOptions = {
    /**
     * Whether a quoted label after "to", "on" or "in" whose whole content is a time phrase is a stated time, which
     * holds only while no called command takes a name or label argument.
     */
    quotedTimeAfterNameIntroducers?: boolean;
};

function readPlaceNames({ sections = [], markers = [] }: ProjectContext): string[] {
    return [...sections.map((section) => section.name), ...markers.map((marker) => marker.name)].map((name) =>
        name.normalize('NFKC')
    );
}

/** The project as the object masking reads it: its sections and markers are left to be read as places. */
function withoutPlaces(context: ProjectContext): ProjectContext {
    return { ...context, sections: [], markers: [] };
}

/**
 * The names of the objects the project-reference masking leaves for the caller: every device, automation lane and
 * adjustment layer name, whatever words it holds.
 */
function readUnmaskedObjectNames(context: ProjectContext): string[] {
    const deviceNames = context.tracks.flatMap((track) => track.devices.flatMap((device) => device.name ?? []));
    const laneNames = (context.automationLanes ?? []).map((lane) => lane.name);
    const layerNames = (context.adjustmentLayers ?? []).map((layer) => layer.name);
    return [...deviceNames, ...laneNames, ...layerNames]
        .map((name) => name.normalize('NFKC'))
        .filter((name) => name.length > 0)
        .toSorted((left, right) => right.length - left.length);
}

function overlapsAny(spans: readonly Span[], { start, end }: Span): boolean {
    return spans.some((span) => start < span.end && span.start < end);
}

/** Where each of the names stands in the text, longest first, so a shorter name is never read inside a longer. */
function findObjectNames(text: string, names: readonly string[]): Span[] {
    const found: Span[] = [];
    for (const name of names) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'giu');
        for (const match of text.matchAll(pattern)) {
            const span = { start: match.index, end: match.index + match[0].length };
            if (!overlapsAny(found, span)) {
                found.push(span);
            }
        }
    }
    return found;
}

/** Whether a longer object name holds the whole place, which then names the object and no place. */
function isInsideLongerName(place: Span, names: readonly Span[]): boolean {
    return names.some(
        (name) => name.start <= place.start && place.end <= name.end && name.end - name.start > place.end - place.start
    );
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

/**
 * The request, aligned with itself, as its phrases are read: the object names and quoted labels the referenced
 * masking blanked, each place written back as the request writes it ("Verse 2" beside a clip named "Verse"), and
 * every other object name blanked.
 */
function maskObjectsBesidePlaces(
    referenced: string,
    quoted: string,
    places: readonly Span[],
    objectNames: readonly Span[]
): string {
    const withPlaces = places.reduce(
        (text, { start, end }) => `${text.slice(0, start)}${quoted.slice(start, end)}${text.slice(end)}`,
        referenced
    );
    return blankRanges(withPlaces, objectNames);
}

/** A span read in the compatibility form, placed and quoted as the request wrote it. */
function quoteRequest(prompt: string, compatibility: CompatibilityForm, read: TimePhraseSpan): RequestTimePhrase {
    const span = compatibility.toRequestSpan(read);
    return { ...span, text: prompt.slice(span.start, span.end) };
}

/**
 * Every time phrase the whole request states, in text order, and every figure or number word left once they are
 * read. The request is read in its NFKC compatibility form, so "２１" and "⅓" are figures, while each phrase quotes
 * the characters the request wrote. Every project object name and quoted label is blanked first, the longer name
 * winning, so "the Drum Beat clip" states no time, "the Take 2 track" and "the Reverb 2 device" no figure; a
 * quoted label that stands in a time position ("for "2 bars"") or is a repetition is a time phrase of its own,
 * quoted with its quotation marks (`readQuotedTimePhrases`); a
 * section or marker is read by its name, with the ordinal before it, and then blanked, so "Bar 9 Drop" states no
 * bar and "the second Chorus" is one place.
 */
export function readRequestTimePhrases(
    prompt: string,
    context: ProjectContext,
    { quotedTimeAfterNameIntroducers = false }: RequestTimePhraseOptions = {}
): RequestTimePhraseReading {
    const objectNamesMasked = maskObjectNames(prompt, context, []);
    const masked = maskQuotedLabels(objectNamesMasked);
    const compatibility = readCompatibilityForm(prompt);
    const referencedRequest = maskQuotedLabels(maskObjectNames(prompt, withoutPlaces(context), []));
    const referenced = compatibility.write(referencedRequest);
    const quoted = compatibility.write(maskQuotedLabels(prompt));
    const objectNames = findObjectNames(quoted, readUnmaskedObjectNames(context));
    const places = readPlaceTimePhrases(referenced, quoted, readPlaceNames(context)).filter(
        (place) => !isInsideLongerName(place, objectNames)
    );
    const objectMasked = maskObjectsBesidePlaces(
        referencedRequest,
        maskQuotedLabels(prompt),
        places.map((place) => compatibility.toRequestSpan(place)),
        objectNames.filter((name) => !overlapsAny(places, name)).map((name) => compatibility.toRequestSpan(name))
    );
    const placeless = blankRanges(blankRanges(referenced, places), objectNames);
    const spans = [...places, ...readFigureTimePhrases(placeless), ...readWordedTimePhrases(placeless)].toSorted(
        (left, right) => left.start - right.start
    );
    const phrases = [
        ...joinBarsBeforeSections(placeless, spans).map((span) => quoteRequest(prompt, compatibility, span)),
        ...readQuotedTimePhrases(prompt, objectNamesMasked, {
            placeMasked: maskObjectNames(prompt, withoutPlaces(context), []),
            placeNames: readPlaceNames(context),
            afterNameIntroducers: quotedTimeAfterNameIntroducers,
        }),
    ].toSorted((left, right) => left.start - right.start);
    const figures = readUnreadFigures(blankRanges(placeless, spans)).map((span) =>
        quoteRequest(prompt, compatibility, span)
    );
    return { masked, objectMasked, phrases, figures };
}
