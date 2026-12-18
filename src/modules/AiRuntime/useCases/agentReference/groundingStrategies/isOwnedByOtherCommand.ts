import { hasChordVocabulary } from './hasChordVocabulary';
import { hasUnlabelledQuotation } from './hasUnlabelledQuotation';
import { hasUnreadSymbol } from './hasUnreadSymbol';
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

/** A figure: a number, optionally followed by a unit of the vocabulary ("100", "6db", "50%"). */
const FIGURE = /^\p{N}+(?:db|%|percent|hz|khz|ms|bpm)?$/u;

/**
 * A chord shorthand in either case: a root letter and an accidental, a digit or a worded suffix ("am7",
 * "Cmaj7", "g7", "f#", "dm"). A bare letter ("B") is no shorthand, since it may be a name.
 */
const CHORD_SHORTHAND = /^[a-g](?:[#♯♭]\d*|\d+|(?:maj|min|dim|aug|sus|add|m)\d*)$/iu;

/** Whether the token is a word of the chord vocabulary, so it is never dropped as a name. */
function isChordWord(token: string): boolean {
    return CHORD_SHORTHAND.test(token) || hasChordVocabulary(token);
}

/** A masked project reference, as the tokens carry it. */
const MASKED_TOKEN = /^□/u;

/** Words that stand between a name slot and the name: "mute the Drums". */
const NAME_ARTICLES: ReadonlySet<string> = new Set(['the', 'a', 'an']);

/**
 * The tokens of the text, lower-cased, in order. A token that mixes letters and digits ("Am7") stays one,
 * and a masked project reference, quoted or not, is a token of its own, never split away.
 */
function readTokens(text: string): string[] {
    return (text.toLowerCase().match(/□+|[\p{L}\p{N}%]+/gu) ?? []).filter((token) => token.length > 0);
}

/**
 * Where the opening phrase ends among the tokens: the position of its last matched word, the words of the
 * phrase read in order from the first token ("turn □ down" ends at "down").
 */
function findPhraseEnd(tokens: readonly string[], phraseTokens: readonly string[]): number {
    let matched = 0;
    let end = 0;
    for (const [position, token] of tokens.entries()) {
        if (matched < phraseTokens.length && token === phraseTokens[matched]) {
            end = position;
            matched += 1;
        }
    }
    return end;
}

/**
 * Whether the masked reference at the position stands in a name slot. Inside the matched opening phrase's own
 * span (between its first and last matched word, as in "turn □ down") or directly after the phrase's last
 * word, past articles ("mute the Drums"), it is the command's name. Past that point it counts only directly
 * after a kind noun ("marker B"), past articles; "named", "called" and "titled" names are removed before the
 * tokens are read. Anywhere else it may be a chord root that the masking hid ("mute Drums D"), so it is unread.
 */
function isInNameSlot(tokens: readonly string[], position: number, phraseEnd: number): boolean {
    if (position < phraseEnd) {
        return true;
    }
    let governorPosition = position - 1;
    while (governorPosition >= 0 && NAME_ARTICLES.has(tokens[governorPosition] ?? '')) {
        governorPosition -= 1;
    }
    const governor = tokens[governorPosition];
    return governor !== undefined && (governorPosition === phraseEnd || NAMED_KIND_NOUNS.has(governor));
}

/** The words of the text: its tokens without the figures, which state no word. */
function readWords(text: string): string[] {
    return readTokens(text).filter((token) => !FIGURE.test(token));
}

/**
 * The words of the tokens with each unquoted name dropped: the one token a kind noun directly governs
 * ("marker B"), read in the original order before any figure is removed, so a figure between the noun and a
 * word ("track 3 chord") never lets that word pass as a name. A word of the chord vocabulary is never a name.
 */
function withoutNameWords(tokens: readonly string[], phraseEnd: number): string[] {
    return tokens
        .filter((token, position) => {
            if (MASKED_TOKEN.test(token)) {
                return !isInNameSlot(tokens, position, phraseEnd);
            }
            const governor = tokens[position - 1];
            const isName =
                governor !== undefined &&
                NAMED_KIND_NOUNS.has(governor) &&
                !OWNED_ARGUMENT_WORDS.has(token) &&
                !isChordWord(token);
            return !isName;
        })
        .filter((token) => !FIGURE.test(token));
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
    const phraseTokens = readWords(phrase);
    const phraseWords = new Set(phraseTokens);
    const tokens = readTokens(withoutNames(text.slice(index)));
    const words = withoutNameWords(tokens, findPhraseEnd(tokens, phraseTokens));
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
    return (
        opening !== null && !hasUnlabelledQuotation(segment) && !hasUnreadSymbol(segment) && hasOnlyOwnedWords(opening)
    );
}
