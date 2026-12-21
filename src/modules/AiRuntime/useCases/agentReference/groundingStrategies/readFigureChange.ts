import {
    ABSOLUTE_CONNECTORS,
    ARTICLES,
    LOUDER_RANGE_VERBS,
    LOUDER_SCOPE_PHRASES,
    LOUDER_SUFFIXES,
    QUIETER_RANGE_VERBS,
    QUIETER_SCOPE_PHRASES,
    QUIETER_SUFFIXES,
    REACH_HEDGE_WORDS,
    RELATIVE_CONNECTORS,
    SOURCE_CONNECTORS,
    type PromptNumber,
} from './levelFigureWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { normalizePromptText } from './normalizePromptText';

/**
 * How the words around a figure read it.
 *
 * `source` is the starting state ("from 80%"), `absolute` where the level lands ("to 60%"),
 * `change` how far it moves (signed, or `null` when no word says which way), and `none` a
 * figure the words say nothing about.
 */
export type FigureChange =
    { reading: 'source' } | { reading: 'absolute' } | { reading: 'change'; sign: -1 | 1 | null } | { reading: 'none' };

function namesPhrase(normalizedScope: string, phrase: string): boolean {
    return ` ${normalizedScope} `.includes(` ${phrase} `);
}

/**
 * The normalized words before the figure, read only after the last masked project reference.
 * A connector before that reference belongs to it: in "send □□ to □□ 4 dB lower" the "to"
 * precedes the reference, and in "send □□ to the □□ about 4 dB" it belongs to "to the Reverb"
 * rather than landing the figure. Normalizing the reference away would hand it to the figure.
 */
function getPrecedingWords(maskedScope: string, number: PromptNumber): string[] {
    const precedingText = maskedScope.slice(0, number.index);
    const lastReference = precedingText.lastIndexOf(PROJECT_REFERENCE_MASK_GLYPH);
    const phrase = lastReference === -1 ? precedingText : precedingText.slice(lastReference + 1);
    return normalizePromptText(phrase).split(' ');
}

/**
 * The word the figure follows, with any article between them dropped: "to the
 * -6 dB" states the same connector "to -6 dB" does.
 */
function getPrecedingWord(maskedScope: string, number: PromptNumber): string {
    const words = getPrecedingWords(maskedScope, number);
    while (words.length > 0 && ARTICLES.has(words[words.length - 1] ?? '')) {
        words.pop();
    }
    return words[words.length - 1] ?? '';
}

/**
 * Whether an absolute connector reaches the figure across only hedge words: "to about 3 dB",
 * "at roughly -6 dB". The closed hedge vocabulary is the one the percent reader shares, so a
 * figure behind "by about 3 dB" or "up roughly 3 dB" keeps its change reading.
 */
function hasHedgedAbsoluteConnector(maskedScope: string, number: PromptNumber): boolean {
    const words = getPrecedingWords(maskedScope, number);
    let index = words.length - 1;
    if (!REACH_HEDGE_WORDS.has(words[index] ?? '')) {
        return false;
    }
    while (index >= 0 && REACH_HEDGE_WORDS.has(words[index] ?? '')) {
        index -= 1;
    }
    return ABSOLUTE_CONNECTORS.has(words[index] ?? '');
}

function getFollowingWord(maskedScope: string, unitEnd: number): string {
    return normalizePromptText(maskedScope.slice(unitEnd)).split(' ')[0] ?? '';
}

/**
 * Which way the action itself moves the level, or `null` when its words say
 * neither or both: "raise Vocals and cut the reverb send" names both
 * directions, and neither figure in it is signed by the scope alone.
 */
function getScopeSign(normalizedScope: string): number | null {
    const lowers = [...QUIETER_SCOPE_PHRASES, ...QUIETER_RANGE_VERBS].some((phrase) =>
        namesPhrase(normalizedScope, phrase)
    );
    const raises = [...LOUDER_SCOPE_PHRASES, ...LOUDER_RANGE_VERBS].some((phrase) =>
        namesPhrase(normalizedScope, phrase)
    );
    if (lowers === raises) {
        return null;
    }
    return lowers ? -1 : 1;
}

function getRelativeSign(
    precedingWord: string,
    followingWord: string,
    raw: string,
    scopeSign: number | null
): -1 | 1 | null {
    if (precedingWord === 'down' || QUIETER_SUFFIXES.has(followingWord) || raw.startsWith('-')) {
        return -1;
    }
    if (precedingWord === 'up' || LOUDER_SUFFIXES.has(followingWord) || raw.startsWith('+')) {
        return 1;
    }
    if (scopeSign === null) {
        return null;
    }
    return scopeSign < 0 ? -1 : 1;
}

/**
 * The one reading of "where the level lands" against "how far it moves", shared by decibel and
 * percent figures. The unit is not read here: the caller says where it ends.
 *
 * A figure behind a source connector or an absolute connector is never a change. Otherwise it
 * is one when a relative connector precedes it, a quieter or louder word follows its unit, it
 * leads with `+`, or it is unsigned under a scope verb that moves the level.
 */
export function readFigureChange(maskedScope: string, number: PromptNumber, unitEnd: number): FigureChange {
    const precedingWord = getPrecedingWord(maskedScope, number);
    if (SOURCE_CONNECTORS.has(precedingWord)) {
        return { reading: 'source' };
    }
    if (ABSOLUTE_CONNECTORS.has(precedingWord) || hasHedgedAbsoluteConnector(maskedScope, number)) {
        return { reading: 'absolute' };
    }
    const followingWord = getFollowingWord(maskedScope, unitEnd);
    const scopeSign = getScopeSign(normalizePromptText(maskedScope));
    const statesChange =
        RELATIVE_CONNECTORS.has(precedingWord) ||
        QUIETER_SUFFIXES.has(followingWord) ||
        LOUDER_SUFFIXES.has(followingWord) ||
        number.raw.startsWith('+') ||
        // "raise Vocals 2 dB" states a change as plainly as "raise Vocals by
        // 2 dB": the verb carries the distance reading and the direction.
        (!number.raw.startsWith('-') && scopeSign !== null);
    if (!statesChange) {
        return { reading: 'none' };
    }
    return { reading: 'change', sign: getRelativeSign(precedingWord, followingWord, number.raw, scopeSign) };
}
