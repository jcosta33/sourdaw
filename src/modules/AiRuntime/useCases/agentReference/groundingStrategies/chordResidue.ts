import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { type ProjectContext } from '../../../models/ProjectContext';

import { getChordVocabulary, longestFirst, SENTENCE_END, STRAY_QUANTITY } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { getRetractionCues } from './getRetractionCues';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { isNegatedIntent } from './isNegatedIntent';
import { maskProjectReferences } from './maskProjectReferences';
import { maskQuotedLabels } from './maskQuotedLabels';

export type Span = { start: number; end: number };

export const CHORD_OUTSIDE_REASON = 'The request mentions a chord outside the part read for this call';
export const CHORD_WITHDRAWN_REASON = 'The request withdraws or negates the chord';
export const CHORD_LIST_REASON = 'The chord list does not pair exactly with the positions it names';

/**
 * The only words a chord clause may keep once its intent, roots, qualities, positions and lengths are
 * read. An allow-list: any other word may change what the clause asks for ("remove", "not", "twice",
 * "another", "until"), so a clause holding one is not read at all.
 */
const FILLER_WORDS = new Set([
    'add',
    'insert',
    'place',
    'a',
    'an',
    'the',
    'at',
    'on',
    'chord',
    'chords',
    'and',
    'then',
    'for',
    'lasting',
    'long',
    'please',
    'could',
    'can',
    'would',
    'you',
    'kindly',
]);

const WORD = /[\p{L}\p{N}]+/gu;
const NOTE_BOUNDARY = String.raw`\p{L}\p{N}#♯♭`;
const CHORD_WORD = /\bchords?\b/iu;
/** A word right before a chord request that declines, withholds or replaces it. */
const LOCAL_NEGATION = /\b(?:no|cannot|can['’]t|won['’]t|shouldn['’]t|stop|avoid|without|instead)\b/iu;
const REFERRING_WORD = /\b(?:it|them|those|that|this)\b/iu;
/** A word that points back at something already said, so the segment may change what was added. */
const POINTING_WORD = /\b(?:it|them|those|that|this|one)\b/iu;
const CHANGE_VERB =
    /\b(?:make|turn|change|set|move|shift|transpose|raise|lower|extend|shorten|lengthen|double|swap|replace)\b/iu;
/** What a bare root spelling may carry directly after it to name a chord: Dm, G7, Am7, Cmaj7, Gsus4. */
const CHORD_SUFFIX = String.raw`(?:(?:maj|min|dim|aug|sus|add|m)\d*|\d+)`;
const CLAUSE_COORDINATOR = /\s*,\s*(?:(?:and then|then|and)\s+)?|\s+(?:and then|then|and)\s+/giu;
const SEGMENT_SEPARATOR = new RegExp(`${SENTENCE_END.source}|${CLAUSE_COORDINATOR.source}`, 'giu');

/** The prompt as the chord readers see the text around a chord: quotations and project names masked. */
export function maskChordPrompt(prompt: string, context: ProjectContext): string {
    return maskQuotedLabels(maskProjectReferences(prompt, context));
}

/**
 * Where a chord part of a prompt ends when a coordinator hands over to another action's own command
 * ("and mute track B"): the start of that coordinator, or `end` when none does.
 */
export function findCommandBoundary(projectMasked: string, start: number, end: number): number {
    const catalog = getExecutableAppActionGroundingCatalog();
    const body = projectMasked.slice(start, end);
    const boundary = Array.from(body.matchAll(CLAUSE_COORDINATOR)).find((separator) =>
        isExplicitCommandClause(body.slice(separator.index + separator[0].length), catalog)
    );
    return boundary === undefined ? end : start + boundary.index;
}

/** Whether the text holds a word that is neither filler nor a quantity the length reader already judges. */
export function hasUnreadWords(text: string): boolean {
    return (text.match(WORD) ?? []).some((word) => !FILLER_WORDS.has(word.toLowerCase()) && !STRAY_QUANTITY.test(word));
}

/** Whether the words before a chord request negate, decline or withhold it. */
export function isNegatedBefore(prefix: string): boolean {
    return LOCAL_NEGATION.test(prefix) || isNegatedIntent(`${prefix} add chord`, 'add chord');
}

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
