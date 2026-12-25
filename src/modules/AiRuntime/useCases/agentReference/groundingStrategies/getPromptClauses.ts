import { LEVEL_UNIT_SOURCE, SIGNED_LEVEL_BOUND_SOURCE, WORDED_NUMBER_SOURCE } from './levelWordedNumberPatterns';
import { normalizePromptText } from './normalizePromptText';
import { type PromptClause } from './promptScope';

type PromptClauseSpan = PromptClause & {
    end: number;
    start: number;
};

function isClipFadeValueSeparator({
    maskedPrompt,
    separatorEnd,
    separatorStart,
    start,
}: {
    maskedPrompt: string;
    separatorEnd: number;
    separatorStart: number;
    start: number;
}): boolean {
    const prefix = normalizePromptText(maskedPrompt.slice(start, separatorStart));
    if (!/\bset clip fades?\b/u.test(prefix)) {
        return false;
    }
    const suffix = normalizePromptText(maskedPrompt.slice(separatorEnd));
    return /^(?:fade in|fade out)(?: to| at)? -?\d/u.test(suffix);
}

function isBeatDurationValueSeparator({
    maskedPrompt,
    separatorEnd,
    separatorStart,
    start,
}: {
    maskedPrompt: string;
    separatorEnd: number;
    separatorStart: number;
    start: number;
}): boolean {
    const prefix = normalizePromptText(maskedPrompt.slice(start, separatorStart));
    const suffix = maskedPrompt.slice(separatorEnd).trim();
    return (
        /\bfit\b.*\bclip\b.*\bbeats?\b/u.test(prefix) &&
        /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:\s*\/\s*(?:\d+(?:\.\d+)?|\.\d+))?%?\s+beats?\b/u.test(suffix)
    );
}

const BETWEEN_PREFIX_PATTERN = new RegExp(String.raw`\bbetween\s+${SIGNED_LEVEL_BOUND_SOURCE}$`, 'iu');
const BETWEEN_SUFFIX_PATTERN = new RegExp(String.raw`^${SIGNED_LEVEL_BOUND_SOURCE}(?![\p{L}\p{N}])`, 'iu');
const HUNDRED_AND_SUFFIX_PATTERN = new RegExp(
    String.raw`^${WORDED_NUMBER_SOURCE}\s*${LEVEL_UNIT_SOURCE}(?![\p{L}\p{N}])`,
    'iu'
);

function isBetweenOrHundredAndSeparator({
    maskedPrompt,
    normalizedPrefix,
    normalizedSeparator,
    separatorEnd,
    separatorStart,
    start,
}: {
    maskedPrompt: string;
    normalizedPrefix: string;
    normalizedSeparator: string;
    separatorEnd: number;
    separatorStart: number;
    start: number;
}): boolean {
    if (normalizedSeparator !== 'and') {
        return false;
    }
    const rawSuffix = maskedPrompt.slice(separatorEnd).trimStart();
    if (/\bone hundred$/u.test(normalizedPrefix)) {
        return HUNDRED_AND_SUFFIX_PATTERN.test(rawSuffix);
    }
    const rawPrefix = maskedPrompt.slice(start, separatorStart).trimEnd();
    return BETWEEN_PREFIX_PATTERN.test(rawPrefix) && BETWEEN_SUFFIX_PATTERN.test(rawSuffix);
}

/** The coordinating and sequential words a clause is cut at, as a regular-expression source. */
export const PROMPT_CLAUSE_CONNECTOR_SOURCE = '(?:and then|then|and|but)';

/**
 * Where one request clause ends: a coordinating or sequential connector, a comma, a semicolon, a newline or
 * a sentence period. A connector starts where its whitespace run starts, or right after a newline
 * separator; without that lookbehind every position inside a long whitespace run rescans the whole run,
 * which is quadratic in its length.
 */
export const PROMPT_CLAUSE_SEPARATOR = new RegExp(
    String.raw`(?<![^\S\n])\s+${PROMPT_CLAUSE_CONNECTOR_SOURCE}\s+|[;,\n]+|(?<!\bapprox)\.(?!\d)`,
    'giu'
);

function isKeptClauseSeparator(input: {
    maskedPrompt: string;
    normalizedPrefix: string;
    normalizedSeparator: string;
    normalizedSuffix: string;
    rawSeparator: string;
    separatorEnd: number;
    separatorStart: number;
    start: number;
}): boolean {
    const isValidatedListSeparator = input.normalizedSeparator === 'and' || input.rawSeparator.trim() === ',';
    const isVcaMemberListSeparator =
        isValidatedListSeparator &&
        /^(?:create|add) vca group\b/u.test(input.normalizedPrefix) &&
        /\bfor\b/u.test(input.normalizedPrefix) &&
        !/\b(?:named|called)\b/u.test(input.normalizedPrefix) &&
        /\b(?:named|called)\b/u.test(input.normalizedSuffix);
    return (
        isVcaMemberListSeparator ||
        isBetweenOrHundredAndSeparator(input) ||
        isClipFadeValueSeparator(input) ||
        isBeatDurationValueSeparator(input)
    );
}

export function getPromptClauses(prompt: string, maskedPrompt: string): PromptClauseSpan[] {
    const clauses: PromptClauseSpan[] = [];
    let start = 0;
    for (const match of maskedPrompt.matchAll(PROMPT_CLAUSE_SEPARATOR)) {
        const separatorEnd = match.index + match[0].length;
        const normalizedPrefix = normalizePromptText(maskedPrompt.slice(start, match.index));
        const normalizedSuffix = normalizePromptText(maskedPrompt.slice(separatorEnd));
        const normalizedSeparator = normalizePromptText(match[0]);
        if (
            isKeptClauseSeparator({
                maskedPrompt,
                normalizedPrefix,
                normalizedSeparator,
                normalizedSuffix,
                rawSeparator: match[0],
                separatorEnd,
                separatorStart: match.index,
                start,
            })
        ) {
            continue;
        }
        if (prompt.slice(start, match.index).trim().length > 0) {
            clauses.push({
                end: match.index,
                masked: maskedPrompt.slice(start, match.index),
                start,
                text: prompt.slice(start, match.index),
            });
        }
        start = separatorEnd;
    }
    if (prompt.slice(start).trim().length > 0) {
        clauses.push({ end: prompt.length, masked: maskedPrompt.slice(start), start, text: prompt.slice(start) });
    }
    return clauses;
}
