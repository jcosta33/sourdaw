import { TRACK_KIND_NOUNS } from '../protectionObjectForms';

import { REFERENCE_PLACEHOLDER } from './findReferencedIntentPhrase';
import { hasChordVocabulary } from './hasChordVocabulary';
import {
    NAMED_KIND_NOUNS,
    OWNED_ARGUMENT_WORDS,
    OWNED_OPENER_WORDS,
    UNIT_WORDS,
    WORDS_AFTER_ROOT,
} from './ownedArgumentVocabulary';
import { type PlannedCommandOpening } from './readPlannedCommandOpening';

/** A figure: a number, optionally followed by a unit of the vocabulary ("100", "6db", "50%"). */
const FIGURE = /^\p{N}+(?:db|%|percent|hz|khz|ms|bpm)?$/u;

const CHORD_QUALITY = '(?:maj|min|dim|aug|sus|add|m)';
/** One suffix part: a quality with its digits ("m7", "sus4"), a flat degree ("b5"), digits ("7") or a bare quality. */
const CHORD_SUFFIX_PART = `(?:(?:${CHORD_QUALITY}|b)?\\d+|${CHORD_QUALITY})`;

/**
 * A chord shorthand in either case: a root letter, an optional accidental (# b ♯ ♭) and suffix parts ("am7",
 * "Cmaj7", "g7", "Bbm7", "G7sus4", "Dm7b5", "f#", "dm"). A bare letter ("B") or a letter with a bare ASCII
 * flat ("Db") is no shorthand, since it may be a name or a unit.
 */
const CHORD_SHORTHAND = new RegExp(`^[a-g](?:[#♯♭]\\d*|[#♯♭b]?(?:${CHORD_SUFFIX_PART})+)$`, 'iu');

/** A masked project reference, as the tokens carry it. */
const MASKED_TOKEN = /^□/u;

/** Words that stand between a name slot and the name: "mute the Drums". */
const NAME_ARTICLES: ReadonlySet<string> = new Set(['the', 'a', 'an']);

/** The exact spelling of the D flat chord root, which no decibel unit is written as ("dB", "db", "DB"). */
const D_FLAT_SPELLING = 'Db';

/**
 * The one kind noun whose name stays unmasked: marker names are not project references, so a single bare
 * token after it is the name. The names of a track, a bus or a clip are masked, so after those only a masked
 * token counts as a name and any bare word is read as the words it is.
 */
const BARE_NAME_KIND_NOUN = 'marker';

type PhraseMatchInfo = {
    end: number;
    slotPrefixIndices: ReadonlySet<number>;
};

type KeptWord = {
    token: string;
    introducesNameSlot: boolean;
    inReferencePrefix: boolean;
};

/** Whether the token is a word of the chord vocabulary, so it is never dropped as a name. */
function isChordWord(token: string): boolean {
    return CHORD_SHORTHAND.test(token) || hasChordVocabulary(token);
}

/** A token lower-cased, except the D flat spelling, which reads as a chord root and never as the unit "db". */
function readToken(token: string): string {
    return token === D_FLAT_SPELLING ? 'd♭' : token.toLowerCase();
}

/**
 * The tokens of the text, lower-cased, in order. A token that mixes letters and digits ("Am7") stays one,
 * and a masked project reference, quoted or not, is a token of its own, never split away.
 */
function readTokens(text: string): string[] {
    return (text.match(/□+|[\p{L}\p{N}%]+/gu) ?? []).map(readToken);
}

/** The tokens of an intent phrase, preserving `{reference}` placeholders intact. */
function readPhraseTokens(phrase: string): string[] {
    return (phrase.match(/\{reference\}|□+|[\p{L}\p{N}%]+/gu) ?? []).map((token) =>
        token === REFERENCE_PLACEHOLDER ? token : readToken(token)
    );
}

/**
 * Where the opening phrase ends among the tokens: the position of its last matched word, the words of the
 * phrase read in order from the first token ("turn □ down" ends at "down"). A `{reference}` placeholder
 * matches one masked token, optionally preceded by "the" and a track kind noun.
 */
function findPhraseMatch(tokens: readonly string[], phraseTokens: readonly string[]): PhraseMatchInfo {
    const slotPrefixIndices = new Set<number>();
    let matched = 0;
    let end = 0;
    let position = 0;
    while (position < tokens.length && matched < phraseTokens.length) {
        const expected = phraseTokens[matched];
        const token = tokens[position] ?? '';
        if (expected === REFERENCE_PLACEHOLDER) {
            const skipped: number[] = [];
            let cursor = position;
            if (tokens[cursor] === 'the') {
                skipped.push(cursor);
                cursor += 1;
            }
            const candidateKind = tokens[cursor];
            if (candidateKind !== undefined && TRACK_KIND_NOUNS.has(candidateKind)) {
                skipped.push(cursor);
                cursor += 1;
            }
            const masked = tokens[cursor];
            if (masked !== undefined && MASKED_TOKEN.test(masked)) {
                for (const skippedIndex of skipped) {
                    slotPrefixIndices.add(skippedIndex);
                }
                end = cursor;
                matched += 1;
                position = cursor + 1;
                continue;
            }
            position += 1;
            continue;
        }
        if (token === expected) {
            end = position;
            matched += 1;
        }
        position += 1;
    }
    return { end, slotPrefixIndices };
}

/**
 * Whether the masked reference at the position stands in a name slot. Inside the matched opening phrase's own
 * span (between its first and last matched word, as in "turn □ down") or directly after the phrase's last
 * word, past articles ("mute the Drums"), it is the command's name. Past that point it counts only directly
 * after a kind noun ("marker B"), past articles. Anywhere else it may be a chord root that the masking hid ("mute Drums D"), so it is unread.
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

/** Whether the token at the position is a figure, so a unit word right after it folds into that figure. */
function isFigureAt(tokens: readonly string[], position: number): boolean {
    const token = tokens[position];
    return token !== undefined && FIGURE.test(token);
}

/** The words of the text: its tokens without the figures, which state no word. */
function readWords(text: string): string[] {
    return readTokens(text).filter((token) => !FIGURE.test(token));
}

/**
 * The words of the tokens with each unquoted name dropped: the one token a marker directly governs
 * ("marker B"), read in the original order before any figure is removed, so a figure between the noun and a
 * word ("marker 3 chord") never lets that word pass as a name. A word of the chord vocabulary is never a name.
 * The name of a track, a bus or a clip is dropped only as a masked token.
 */
function withoutNameWords(
    tokens: readonly string[],
    phraseEnd: number,
    slotPrefixIndices: ReadonlySet<number>
): KeptWord[] {
    const kept: KeptWord[] = [];
    for (const [position, token] of tokens.entries()) {
        if (UNIT_WORDS.has(token) && isFigureAt(tokens, position - 1)) {
            continue;
        }
        if (MASKED_TOKEN.test(token)) {
            if (isInNameSlot(tokens, position, phraseEnd)) {
                continue;
            }
        } else {
            const governor = tokens[position - 1];
            const isName = governor === BARE_NAME_KIND_NOUN && !OWNED_ARGUMENT_WORDS.has(token) && !isChordWord(token);
            if (isName) {
                continue;
            }
        }
        if (FIGURE.test(token)) {
            continue;
        }
        const next = tokens[position + 1];
        const introducesNameSlot =
            next !== undefined && MASKED_TOKEN.test(next) && isInNameSlot(tokens, position + 1, phraseEnd);
        kept.push({ token, introducesNameSlot, inReferencePrefix: slotPrefixIndices.has(position) });
    }
    return kept;
}

/**
 * Whether an article stands as one: it directly introduces a masked name slot ("mute a Drums"), or a word
 * follows "a" or "an" that is no preposition a chord root takes. A segment-final "a" with no name slot
 * has nothing to introduce, so it may be a root ("set tempo to 100 A").
 */
function isArticleAt(words: readonly KeptWord[], index: number): boolean {
    const current = words[index];
    if (current === undefined || (current.token !== 'a' && current.token !== 'an')) {
        return true;
    }
    if (current.introducesNameSlot) {
        return true;
    }
    const next = words[index + 1];
    return next !== undefined && !WORDS_AFTER_ROOT.has(next.token);
}

/**
 * Whether every word of the segment is the command's own: the courtesy before its phrase, the words of
 * the phrase, and the closed argument vocabulary after it.
 */
export function hasOnlyOwnedWords({ text, phrase, index }: PlannedCommandOpening): boolean {
    const before = readWords(text.slice(0, index));
    if (!before.every((word) => OWNED_OPENER_WORDS.has(word))) {
        return false;
    }
    const phraseTokens = readPhraseTokens(phrase);
    const phraseWords = new Set(phraseTokens.filter((token) => token !== REFERENCE_PLACEHOLDER));
    const tokens = readTokens(text.slice(index));
    const phraseMatch = findPhraseMatch(tokens, phraseTokens);
    const words = withoutNameWords(tokens, phraseMatch.end, phraseMatch.slotPrefixIndices);
    return words.every(
        (word, position) =>
            (word.inReferencePrefix || OWNED_ARGUMENT_WORDS.has(word.token) || phraseWords.has(word.token)) &&
            isArticleAt(words, position)
    );
}
