import { type ProjectContext } from '../../../models/ProjectContext';

import { getChordVocabulary, longestFirst, SENTENCE_END, STRAY_QUANTITY } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { getRetractionCues } from './getRetractionCues';
import { isNegatedIntent } from './isNegatedIntent';
import { maskProjectReferences } from './maskProjectReferences';
import { maskQuotedLabels } from './maskQuotedLabels';

export type Span = { start: number; end: number };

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
const LOCAL_NEGATION = /\b(?:no|need|cannot|can['’]t|won['’]t|shouldn['’]t|stop|avoid|without|instead)\b/iu;
const PRONOUN = /\b(?:it|them|those)\b/iu;
const CHANGE_VERB =
    /\b(?:make|turn|change|set|move|shift|transpose|raise|lower|extend|shorten|lengthen|double|swap|replace)\b/iu;

/** The prompt as the chord readers see the text around a chord: quotations and project names masked. */
export function maskChordPrompt(prompt: string, context: ProjectContext): string {
    return maskQuotedLabels(maskProjectReferences(prompt, context));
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

/** An exact-case root spelling that a quality, the word chord or a beat or bar position follows. */
function namesChord(text: string): boolean {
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
    const rootPattern = new RegExp(`(?<![${NOTE_BOUNDARY}])(?:${roots})(?![${NOTE_BOUNDARY}])`, 'gu');
    const followedBy = new RegExp(
        String.raw`^\s+(?:(?:${qualities})(?![\p{L}\p{N}])|chords?\b|(?:at|on)\s+(?:beats?|bars?)\s+\d)`,
        'iu'
    );
    return Array.from(text.matchAll(rootPattern)).some((root) =>
        followedBy.test(text.slice(root.index + root[0].length))
    );
}

function changesWhatEarlierSentencesAdded(text: string): boolean {
    return text
        .split(new RegExp(SENTENCE_END, 'gu'))
        .some((sentence) => PRONOUN.test(sentence) && CHANGE_VERB.test(sentence));
}

/**
 * Whether the prompt outside the read chord spans still reads as a chord request: the word chord, a root
 * with its quality, the word chord or a position, a withdrawal, or a later sentence that changes "it".
 * A bare capital letter, the article, a quality word in ordinary speech or a figure counts for nothing, so
 * another command's own words and figures are left to that command's readers. `masked` is the prompt
 * after `maskChordPrompt`, and the spans index into it.
 */
export function hasChordTalkOutside(masked: string, spans: readonly Span[]): boolean {
    const rest = blank(masked, spans);
    if (CHORD_WORD.test(rest) || namesChord(rest) || getRetractionCues(rest.toLowerCase()).length > 0) {
        return true;
    }
    const firstStart = Math.min(...spans.map((span) => span.start));
    const sentenceEnd = SENTENCE_END.exec(masked.slice(firstStart));
    return sentenceEnd !== null && changesWhatEarlierSentencesAdded(rest.slice(firstStart + sentenceEnd.index + 1));
}
