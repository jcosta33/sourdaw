import { getExecutableAppActionGroundingRules } from '#/modules/Command/useCases';

/** Spelled numbers the chord readers resolve, and the only ones: any other number word is a stray quantity. */
export const NUMBER_WORDS: Readonly<Record<string, number>> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
};

/** A sentence ends at a stop, semicolon, question or exclamation mark or a line break, but not before a digit. */
export const SENTENCE_END = /[.;!?\n](?!\d)/u;

/** Any figure or quantity word a reader that consumed its own figures must find none of in what is left. */
export const STRAY_QUANTITY = new RegExp(
    String.raw`\d|\b(?:${Object.keys(NUMBER_WORDS).join('|')}|beats?|bars?|seconds?|secs?|ms|minutes?|half|quarter|measures?|bpm)\b`,
    'iu'
);

/** Longest first, so an alternation prefers "major 7" over "major". */
export function longestFirst(values: readonly string[]): string[] {
    return [...values].toSorted((left, right) => right.length - left.length);
}

/** The root and quality vocabulary the `addChordEvent` descriptor publishes, the one source both readers match. */
export function getChordVocabulary() {
    const rules = getExecutableAppActionGroundingRules('addChordEvent')?.valueRules ?? [];
    const names = rules.find((rule) => rule.kind === 'pitch-class')?.names ?? [];
    const phrases = rules.find((rule) => rule.kind === 'chord-quality')?.phrases ?? {};
    return { names, phrases };
}
