import { type TimePhraseSpan } from './requestTimePhrase';

/** The number words a count of times is spelled with, as a pattern source. */
const REPETITION_NUMBER_WORDS =
    'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen';

/**
 * "once" as a count, as a pattern source: never the conjunction a subject pronoun follows ("once you can", "once
 * we're done"), which states no repetition.
 */
export const ONCE_AS_COUNT = String.raw`once(?!\s+(?:you|we|i|they|he|she)(?![\p{L}\p{N}]))`;

/**
 * The quantities that count "times" besides a figure or number word: "a few times", "a couple times", "a handful
 * of times", "several times".
 */
const REPETITION_QUANTITIES = String.raw`a\s+few|a\s+couple(?:\s+of)?|a\s+handful\s+of|several|multiple|many`;

/**
 * A repetition, each a whole phrase of whole words: "once", "twice", "thrice", "repeatedly", a quantity, figure or
 * number word, "more" allowed after it, before "times" ("3 times", "four times", "a few times", "3 more times"),
 * a single count before "time" ("one time", "one more time", "1 more time", "a single time"), and a figure
 * written against "x" ("2x", "x2"). A digit inside a longer word ("4x4") is no repetition.
 */
const REPETITION_PHRASE = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${ONCE_AS_COUNT}|twice|thrice|repeatedly|(?:${REPETITION_QUANTITIES}|\p{Nd}+(?:[.,]\p{Nd}+)?|${REPETITION_NUMBER_WORDS})(?:\s+more)?\s+times|(?:one|1|a\s+single)(?:\s+more)?\s+time|\p{Nd}+x|x\p{Nd}+)(?![\p{L}\p{N}])`,
    'giu'
);

/** Each repetition the text states: no command declares a repetition, so none consumes one. */
export function readRepetitionPhrases(text: string): TimePhraseSpan[] {
    return Array.from(text.matchAll(REPETITION_PHRASE), (match): TimePhraseSpan => ({
        kind: 'repetition',
        start: match.index,
        end: match.index + match[0].length,
    }));
}
