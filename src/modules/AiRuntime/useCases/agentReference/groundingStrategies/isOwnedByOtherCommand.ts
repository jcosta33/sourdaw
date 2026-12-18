import { hasUnlabelledQuotation } from './hasUnlabelledQuotation';
import {
    NAMED_KIND_NOUNS,
    OWNED_ARGUMENT_WORDS,
    OWNED_OPENER_WORDS,
    WORDS_AFTER_ROOT,
} from './ownedArgumentVocabulary';
import { type PlannedCommandOpening, readPlannedCommandOpening } from './readPlannedCommandOpening';

/** The name a command gives what it creates ("named Chords") is a label, never a chord request. */
function withoutNames(text: string): string {
    return text.replaceAll(/\b(?:named|called|titled)\s+\S+/giu, ' ');
}

/** The words of the text, lower-cased; a token holding a digit is a figure, which states no word. */
function readWords(text: string): string[] {
    return text
        .toLowerCase()
        .split(/[^\p{L}\p{N}%]+/u)
        .filter((token) => token.length > 0 && !/\p{N}/u.test(token));
}

/** The words of the text with each unquoted name dropped: the one word a kind noun directly governs ("marker B"). */
function withoutNameWords(words: readonly string[]): string[] {
    return words.filter((word, position) => {
        const governor = words[position - 1];
        return !(governor !== undefined && NAMED_KIND_NOUNS.has(governor) && !OWNED_ARGUMENT_WORDS.has(word));
    });
}

/** Whether an article stands as one: the word after "a" or "an" is no preposition that a chord root takes. */
function isArticleAt(words: readonly string[], index: number): boolean {
    if (words[index] !== 'a' && words[index] !== 'an') {
        return true;
    }
    const next = words[index + 1];
    return next === undefined || !WORDS_AFTER_ROOT.has(next);
}

/**
 * Whether every word of the segment is the command's own: the courtesy before its phrase, the words of
 * the phrase, and the closed argument vocabulary after it.
 */
function hasOnlyOwnedWords({ text, phrase, index }: PlannedCommandOpening): boolean {
    const before = readWords(text.slice(0, index));
    if (!before.every((word) => OWNED_OPENER_WORDS.has(word))) {
        return false;
    }
    const phraseWords = new Set(readWords(phrase));
    const words = withoutNameWords(readWords(withoutNames(text.slice(index))));
    return words.every(
        (word, position) => (OWNED_ARGUMENT_WORDS.has(word) || phraseWords.has(word)) && isArticleAt(words, position)
    );
}

/**
 * Whether another command owns the whole segment: it resolves to a command other than a chord add, the
 * batch holds a call of that command, no quotation is unlabelled, and every word after the opening words
 * belongs to the closed argument vocabulary. Any other word may carry a chord, so it leaves the segment
 * unowned.
 */
export function isOwnedByOtherCommand(segment: string, plannedActionNames: readonly string[]): boolean {
    const opening = readPlannedCommandOpening(segment, plannedActionNames);
    return opening !== null && !hasUnlabelledQuotation(segment) && hasOnlyOwnedWords(opening);
}
