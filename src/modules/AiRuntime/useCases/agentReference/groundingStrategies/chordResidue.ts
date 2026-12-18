import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getChordVocabulary, SENTENCE_END } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { getRetractionCues } from './getRetractionCues';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { longestFirst } from './longestFirst';

export type Span = { start: number; end: number };

export const CHORD_OUTSIDE_REASON = 'The request mentions a chord outside the part read for this call';
export const CHORD_WITHDRAWN_REASON = 'The request withdraws or negates the chord';
export const CHORD_LIST_REASON = 'The chord list does not pair exactly with the positions it names';

export const WORD = /[\p{L}\p{N}]+/gu;
const NOTE_BOUNDARY = String.raw`\p{L}\p{N}#♯♭`;
const CHORD_WORD = /\bchords?\b/iu;
const REFERRING_WORD = /\b(?:it|them|those|that|this)\b/iu;
/** A word that points back at something already said, so the segment may change what was added. */
const POINTING_WORD = /\b(?:it|them|those|that|this|one)\b/iu;
const CHANGE_VERB =
    /\b(?:make|turn|change|set|move|shift|transpose|raise|lower|extend|shorten|lengthen|double|swap|replace)\b/iu;
/** What a bare root spelling may carry directly after it to name a chord: Dm, G7, Am7, Cmaj7, Gsus4. */
const CHORD_SUFFIX = String.raw`(?:(?:maj|min|dim|aug|sus|add|m)\d*|\d+)`;
export const CLAUSE_COORDINATOR = /\s*,\s*(?:(?:and then|then|and)\s+)?|\s+(?:and then|then|and)\s+/giu;
const SEGMENT_SEPARATOR = new RegExp(`${SENTENCE_END.source}|${CLAUSE_COORDINATOR.source}`, 'giu');

function blank(text: string, spans: readonly Span[]): string {
    return spans.reduce(
        (result, span) => result.slice(0, span.start) + ' '.repeat(span.end - span.start) + result.slice(span.end),
        text
    );
}

function getVocabularyPatterns() {
    const { names, phrases } = getChordVocabulary();
    const roots = longestFirst(names.flat()).map(escapeRegExp).join('|');
    const qualities = longestFirst(Object.values(phrases).flat())
        .map((phrase) =>
            phrase
                .split(' ')
                .map(escapeRegExp)
                .join(String.raw`\s+`)
        )
        .join('|');
    return {
        /** A root spelling in exactly its case, standing alone as a word. */
        bareRoot: new RegExp(`(?<![${NOTE_BOUNDARY}])(?:${roots})(?![${NOTE_BOUNDARY}])`, 'gu'),
        /** A root spelling in exactly its case that a chord suffix closes: Dm, G7, Cmaj7. */
        suffixedRoot: new RegExp(`(?<![${NOTE_BOUNDARY}])(?:${roots})${CHORD_SUFFIX}(?![\\p{L}\\p{N}])`, 'u'),
        quality: new RegExp(`(?<![\\p{L}\\p{N}])(?:${qualities})(?![\\p{L}\\p{N}])`, 'iu'),
        afterRoot: new RegExp(`^\\s+(?:(?:${qualities})(?![\\p{L}\\p{N}])|chords?\\b)`, 'iu'),
        afterRootPosition: /^\s+(?:at|on)\s+(?:beats?|bars?)\s+\d/iu,
    };
}

/** A root-shaped token: a suffixed root, or a bare root that a quality or the word chord follows. */
function hasRootToken(text: string): boolean {
    const patterns = getVocabularyPatterns();
    return (
        patterns.suffixedRoot.test(text) ||
        Array.from(text.matchAll(patterns.bareRoot)).some((root) =>
            patterns.afterRoot.test(text.slice(root.index + root[0].length))
        )
    );
}

/** A bare root at a position ("G at beat 4") in a segment that opens no command of its own. */
function hasBareRootPosition(text: string): boolean {
    const catalog = getExecutableAppActionGroundingCatalog();
    const patterns = getVocabularyPatterns();
    return text
        .split(SEGMENT_SEPARATOR)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0 && !isExplicitCommandClause(segment, catalog))
        .some((segment) =>
            Array.from(segment.matchAll(patterns.bareRoot)).some((root) =>
                patterns.afterRootPosition.test(segment.slice(root.index + root[0].length))
            )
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

function hasChordVocabulary(text: string): boolean {
    return CHORD_WORD.test(text) || getVocabularyPatterns().quality.test(text) || hasRootToken(text);
}

/**
 * A segment outside the chord is owned when it is politeness alone, or when it opens another command of
 * the catalog and holds neither chord vocabulary nor a word that points back at something ("it", "that").
 */
function isOwnedSegment(segment: string): boolean {
    const words = (segment.match(WORD) ?? []).map((word) => word.toLowerCase());
    if (words.every((word) => POLITE_WORDS.has(word)) || isClosingCourtesy(words)) {
        return true;
    }
    return (
        isExplicitCommandClause(segment, getExecutableAppActionGroundingCatalog()) &&
        !hasChordVocabulary(segment) &&
        !POINTING_WORD.test(segment)
    );
}

/**
 * Why the prompt outside the read chord spans is not owned, or null when it is. A retraction names the
 * withdrawal. With chord spans read, every segment outside them (quotations and project names masked)
 * must be politeness or another command that talks neither of chords nor of "it"; anything else may
 * correct, move or add a chord and refuses. With no chord span the prompt is only refused when it still
 * talks of chords. `masked` is the prompt after `maskChordPrompt`; the spans index into it.
 */
export function readChordTalkOutside(masked: string, spans: readonly Span[]): string | null {
    const rest = blank(masked, spans);
    if (getRetractionCues(rest.toLowerCase()).length > 0) {
        return CHORD_WITHDRAWN_REASON;
    }
    if (spans.length === 0) {
        const talksOfChords = hasChordVocabulary(rest) || hasBareRootPosition(rest) || changesWhatWasAdded(rest);
        return talksOfChords ? CHORD_OUTSIDE_REASON : null;
    }
    const segments = rest
        .split(SEGMENT_SEPARATOR)
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
    return segments.every(isOwnedSegment) ? null : CHORD_OUTSIDE_REASON;
}
