import { getValueMismatchReason } from './getValueMismatchReason';
import { normalizePromptText } from './normalizePromptText';

type ChordQualityRule = { argument: string; phrases: Readonly<Record<string, readonly string[]>> };

type PhraseOccurrence = { quality: string; start: number; end: number };

function findPhraseOccurrences(words: readonly string[], quality: string, phrase: string): PhraseOccurrence[] {
    const phraseWords = normalizePromptText(phrase).split(' ');
    const occurrences: PhraseOccurrence[] = [];
    for (let start = 0; start + phraseWords.length <= words.length; start += 1) {
        if (phraseWords.every((word, offset) => words[start + offset] === word)) {
            occurrences.push({ quality, start, end: start + phraseWords.length });
        }
    }
    return occurrences;
}

function isEnclosedByLongerOccurrence(occurrence: PhraseOccurrence, all: readonly PhraseOccurrence[]): boolean {
    return all.some(
        (other) =>
            other.start <= occurrence.start &&
            other.end >= occurrence.end &&
            other.end - other.start > occurrence.end - occurrence.start
    );
}

/** The qualities the request names; "minor 7" names minor seventh, never also minor. */
function readNamedQualities(scopeText: string, phrases: ChordQualityRule['phrases']): ReadonlySet<string> {
    const words = normalizePromptText(scopeText).split(' ');
    const occurrences = Object.entries(phrases).flatMap(([quality, qualityPhrases]) =>
        qualityPhrases.flatMap((phrase) => findPhraseOccurrences(words, quality, phrase))
    );
    return new Set(
        occurrences
            .filter((occurrence) => !isEnclosedByLongerOccurrence(occurrence, occurrences))
            .map((occurrence) => occurrence.quality)
    );
}

/** A quality the request did not name, or names differently, is not the user's: the call is refused. */
export function validateChordQualityValue(
    valueRule: ChordQualityRule,
    assertedValue: unknown,
    scopeText: string
): string | null {
    const mentioned = readNamedQualities(scopeText, valueRule.phrases);
    if (typeof assertedValue !== 'string' || !mentioned.has(assertedValue)) {
        return getValueMismatchReason(valueRule.argument);
    }
    return null;
}
