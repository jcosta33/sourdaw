import { type TimePhraseSpan } from './requestTimePhrase';

/** The number words a count of times is spelled with, as a pattern source. */
const REPETITION_NUMBER_WORDS =
    'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|dozen';

/** A repetition: "once", "twice", "thrice", or a figure or number word before "times" ("3 times", "four times"). */
const REPETITION_PHRASE = new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:once|twice|thrice|(?:\p{Nd}+(?:[.,]\p{Nd}+)?|${REPETITION_NUMBER_WORDS})\s+times)(?![\p{L}\p{N}])`,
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
