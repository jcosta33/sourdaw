import { type getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { REFERENCE_PLACEHOLDER } from './groundingStrategies/findReferencedIntentPhrase';
import { getClauseIntentVocabulary } from './groundingStrategies/getClauseIntentVocabulary';
import { getIntentPhraseIndex } from './groundingStrategies/getIntentPhraseIndex';
import { getStatedDecibelLevelForms } from './groundingStrategies/getStatedDecibelLevelForms';
import { isNegatedIntent } from './groundingStrategies/isNegatedIntent';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { resolveClauseActionIntent } from './groundingStrategies/resolveClauseActionIntent';
import { ORDINAL_WORDS } from './positionWords';

type GroundingCatalog = ReturnType<typeof getExecutableAppActionGroundingCatalog>;
type GroundingCatalogEntry = GroundingCatalog[number];

const GAP_SEPARATOR = '[^\\p{L}\\p{N}□]+';
const MASKED_REFERENCE_TARGET =
    '(?:(?:the|a|an|my|your|our)\\s+)?(?:(?:audio|midi|bus|folder)\\s+)?(?:tracks?|clips?|channels?|buses|bus)?\\s*(?:clip)?□+';
const NUMERIC_TRACK_NUMBER_LIST =
    '#?\\d+(?:\\.\\d+)?(?:(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or)\\s+)#?\\d+(?:\\.\\d+)?)*';
const NUMERIC_TRACK_HASH_LIST = '#\\d+(?:(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or)\\s+)#\\d+)*';
const NUMERIC_TRACK_TARGET = `(?:the\\s+)?(?:tracks?\\s+${NUMERIC_TRACK_NUMBER_LIST}|(?:\\d+(?:st|nd|rd|th)|${ORDINAL_WORDS.join('|')}|last|final)\\s+(?:(?:audio|midi|bus|folder)\\s+)?tracks?|${NUMERIC_TRACK_HASH_LIST})`;
const SELECTION_TARGET =
    '(?:this|that|the\\s+(?:selected|current))(?:\\s+(?:audio|midi|bus|folder))?\\s+(?:track|clip|channel|bus)|it|them|this\\s+one|that\\s+one';
const SINGLE_NEGATED_TARGET = `(?:${MASKED_REFERENCE_TARGET}|${NUMERIC_TRACK_TARGET}|${SELECTION_TARGET})`;
const TARGET_LIST_JOINER = `["'”’]?(?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or)\\s+)["'“‘]?`;
const NEGATED_TARGET_GAP = `(?:${SINGLE_NEGATED_TARGET})(?:${TARGET_LIST_JOINER}${SINGLE_NEGATED_TARGET})*`;

const NEGATION_CUE_NORMALIZED_PATTERN = /\b(?:do not|don t|dont|never|not)\b/u;
const ASCII_WORD_PATTERN = /^[a-z0-9]+$/u;
const COMPILED_PATTERN_CAPACITY = 2048;
const compiledPatterns = new Map<string, RegExp>();

function getCompiledPattern(source: string): RegExp {
    const cached = compiledPatterns.get(source);
    if (cached) {
        return cached;
    }
    const pattern = new RegExp(source, 'iu');
    while (compiledPatterns.size >= COMPILED_PATTERN_CAPACITY) {
        const oldest = compiledPatterns.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        compiledPatterns.delete(oldest);
    }
    compiledPatterns.set(source, pattern);
    return pattern;
}

function hasRequiredAsciiWords(words: readonly string[], clauseTokens: ReadonlySet<string>): boolean {
    return words.every((word) => !ASCII_WORD_PATTERN.test(word) || clauseTokens.has(word));
}

function getMatchNormalizedIndex(clauseMasked: string, start: number): number {
    const normalizedPrefix = normalizePromptText(clauseMasked.slice(0, start));
    return normalizedPrefix.length === 0 ? 0 : normalizedPrefix.length + 1;
}

function matchesNegatedGappedPhrase(clauseMasked: string, phrase: string, clauseTokens: ReadonlySet<string>): boolean {
    const words = normalizePromptText(phrase).split(' ').filter(Boolean);
    if (words.length < 2 || !hasRequiredAsciiWords(words, clauseTokens)) {
        return false;
    }
    return words.slice(1).some((_, index) => {
        const head = words
            .slice(0, index + 1)
            .map(escapeRegExp)
            .join('\\s+');
        const tail = words
            .slice(index + 1)
            .map(escapeRegExp)
            .join('\\s+');
        const pattern = getCompiledPattern(
            `(?<![\\p{L}\\p{N}])${head}${GAP_SEPARATOR}${NEGATED_TARGET_GAP}${GAP_SEPARATOR}${tail}(?![\\p{L}\\p{N}])`
        );
        const match = pattern.exec(clauseMasked);
        return (
            match !== null && isNegatedIntent(clauseMasked, phrase, getMatchNormalizedIndex(clauseMasked, match.index))
        );
    });
}

function matchesNegatedReferencedPhrase(
    clauseMasked: string,
    phrase: string,
    clauseTokens: ReadonlySet<string>
): boolean {
    const parts = phrase.split(' ').filter(Boolean);
    if (!parts.includes(REFERENCE_PLACEHOLDER)) {
        return false;
    }
    const literalWords = parts
        .filter((part) => part !== REFERENCE_PLACEHOLDER)
        .flatMap((part) => normalizePromptText(part).split(' ').filter(Boolean));
    if (!hasRequiredAsciiWords(literalWords, clauseTokens)) {
        return false;
    }
    const body = parts
        .map((word) => (word === REFERENCE_PLACEHOLDER ? NEGATED_TARGET_GAP : escapeRegExp(word)))
        .join(GAP_SEPARATOR);
    const pattern = getCompiledPattern(`(?<![\\p{L}\\p{N}□])${body}(?![\\p{L}\\p{N}□])`);
    const match = pattern.exec(clauseMasked);
    return match !== null && isNegatedIntent(clauseMasked, phrase, getMatchNormalizedIndex(clauseMasked, match.index));
}

function matchesNegatedEntry(
    clauseMasked: string,
    entry: GroundingCatalogEntry,
    statedLevelForms: ReadonlySet<string>,
    clauseTokens: ReadonlySet<string>
): boolean {
    const contiguousText = clauseMasked.replaceAll('□', 'x');
    const vocabulary = getClauseIntentVocabulary(entry, statedLevelForms, undefined);
    const hasPhraseMatch = vocabulary.phrases.some((phrase) => {
        const contiguousIndex = getIntentPhraseIndex(contiguousText, phrase);
        return (
            (contiguousIndex >= 0 && isNegatedIntent(contiguousText, phrase, contiguousIndex)) ||
            matchesNegatedGappedPhrase(clauseMasked, phrase, clauseTokens)
        );
    });
    return (
        hasPhraseMatch ||
        vocabulary.referencedPhrases.some((phrase) =>
            matchesNegatedReferencedPhrase(clauseMasked, phrase, clauseTokens)
        )
    );
}

/**
 * The action types negated inside a masked clause that states no positive action intent of its own,
 * matching both contiguous intent phrases and phrases split across one target reference.
 */
export function getNegatedClauseActionTypes(clauseMasked: string, catalog: GroundingCatalog): string[] {
    const normalizedClause = normalizePromptText(clauseMasked);
    if (!NEGATION_CUE_NORMALIZED_PATTERN.test(normalizedClause)) {
        return [];
    }
    if (resolveClauseActionIntent(clauseMasked, catalog) !== null) {
        return [];
    }
    const clauseTokens = new Set(normalizedClause.split(' ').filter(Boolean));
    const statedLevelForms = getStatedDecibelLevelForms(clauseMasked);
    return catalog
        .filter((entry) => matchesNegatedEntry(clauseMasked, entry, statedLevelForms, clauseTokens))
        .map((entry) => entry.actionType);
}
