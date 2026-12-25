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

/** A run of letters and digits: what the chord readers count as a word. Global, so never use it with `.test()`. */
export const WORD = /[\p{L}\p{N}]+/gu;

/** A half-open span of a text, as start and end offsets. */
export type Span = { start: number; end: number };

/** A sentence ends at a stop, semicolon, question or exclamation mark or a line break, but not before a digit. */
export const SENTENCE_END = /[.;!?\n。；](?!\d)/u;

/** Any figure or quantity word a reader that consumed its own figures must find none of in what is left. */
export const STRAY_QUANTITY = new RegExp(
    String.raw`\d|\b(?:${Object.keys(NUMBER_WORDS).join('|')}|beats?|bars?|seconds?|secs?|ms|minutes?|half|quarter|measures?|bpm)\b`,
    'iu'
);

/** Verbs that open a chord-add clause. */
export const CHORD_VERBS = 'add|insert|place|put|write';

/** Digit-only chord qualities read when glued directly to a case-sensitive root (e.g. G7, C9, A6). */
export const DIGIT_ONLY_QUALITIES = '6|7|9';

/** Optional target phrase directing a chord onto the chord track, blanked at most once per clause. */
export const CHORD_TRACK_TARGET = /\b(?:to|on)\s+(?:the\s+)?chord\s+track\b/iu;

/** The root and quality vocabulary the `addChordEvent` descriptor publishes, the one source both readers match. */
export function getChordVocabulary() {
    const rules = getExecutableAppActionGroundingRules('addChordEvent')?.valueRules ?? [];
    const names = rules.find((rule) => rule.kind === 'pitch-class')?.names ?? [];
    const phrases = rules.find((rule) => rule.kind === 'chord-quality')?.phrases ?? {};
    return { names, phrases };
}
