import { escapeRegExp } from './escapeRegExp';
import { type ClauseSpan } from './readStatedQuantities';

/** The spellings of each root pitch class and the phrases of each quality, as the chord rules declare them. */
export type ChordVocabulary = {
    names: readonly (readonly string[])[];
    phrases: Readonly<Record<string, readonly string[]>>;
};

export type NamedChordRoot = { pitchClass: number; span: ClauseSpan };
export type NamedChordQuality = { quality: string; span: ClauseSpan };

const LETTER_OR_ACCIDENTAL = String.raw`\p{L}\p{N}#♯♭`;
const LETTER_OR_DIGIT = String.raw`\p{L}\p{N}`;
const NOTE_SPELLING_MAX_LENGTH = 2;
const ARTICLE_LETTER = 'A';

/** A note letter with its accidental is matched in exactly its case, so "dB" never reads as D flat. */
function getRootPattern(spelling: string): RegExp {
    const flags = spelling.length <= NOTE_SPELLING_MAX_LENGTH ? 'gu' : 'giu';
    return new RegExp(`(?<![${LETTER_OR_ACCIDENTAL}])${escapeRegExp(spelling)}(?![${LETTER_OR_ACCIDENTAL}])`, flags);
}

function getQualityPattern(phrase: string): RegExp {
    const words = phrase.split(' ').map(escapeRegExp).join(`[^${LETTER_OR_DIGIT}]+`);
    return new RegExp(`(?<![${LETTER_OR_DIGIT}])${words}(?![${LETTER_OR_DIGIT}])`, 'giu');
}

function findSpans(text: string, pattern: RegExp): ClauseSpan[] {
    return Array.from(text.matchAll(pattern), (match) => ({ start: match.index, end: match.index + match[0].length }));
}

/** "D flat" names D flat and never also D; "minor 7" names a minor seventh and never also minor. */
function isEnclosedByLonger(span: ClauseSpan, all: readonly { span: ClauseSpan }[]): boolean {
    return all.some(
        (other) =>
            other.span.start <= span.start &&
            other.span.end >= span.end &&
            other.span.end - other.span.start > span.end - span.start
    );
}

/** An "A" opening the clause is its article. */
function isOpeningArticle(text: string, spelling: string, span: ClauseSpan): boolean {
    return spelling === ARTICLE_LETTER && text.slice(0, span.start).trim() === '';
}

function readNamedRoots(text: string, names: ChordVocabulary['names']): NamedChordRoot[] {
    const roots = names.flatMap((spellings, pitchClass) =>
        spellings.flatMap((spelling) =>
            findSpans(text, getRootPattern(spelling))
                .filter((span) => !isOpeningArticle(text, spelling, span))
                .map((span) => ({ pitchClass, span }))
        )
    );
    return roots.filter((root) => !isEnclosedByLonger(root.span, roots));
}

function readNamedQualities(text: string, phrases: ChordVocabulary['phrases']): NamedChordQuality[] {
    const qualities = Object.entries(phrases).flatMap(([quality, qualityPhrases]) =>
        qualityPhrases.flatMap((phrase) =>
            findSpans(text, getQualityPattern(phrase)).map((span) => ({ quality, span }))
        )
    );
    return qualities.filter((quality) => !isEnclosedByLonger(quality.span, qualities));
}

/** Every chord root and every chord quality the clause names, each where it names it. */
export function readNamedChordParts(
    text: string,
    vocabulary: ChordVocabulary
): { roots: NamedChordRoot[]; qualities: NamedChordQuality[] } {
    return { roots: readNamedRoots(text, vocabulary.names), qualities: readNamedQualities(text, vocabulary.phrases) };
}
