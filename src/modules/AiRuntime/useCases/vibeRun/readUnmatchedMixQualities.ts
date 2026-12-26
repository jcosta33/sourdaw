import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';

import { type PerceptualConstraintReading } from '../../models/PerceptualConstraint';
import { type ProjectContext, type ProjectContextProductionBrief } from '../../models/ProjectContext';
import { escapeRegExp } from '../../transformers/escapeRegExp';
import { scanPromptQuotedText } from '../../transformers/promptParser/promptQuotedText';
import { readExplicitProtections } from '../agentReference/readExplicitProtections';
import { maskProjectObjectNames } from '../maskProjectObjectNames';
import { maskTrackReferences } from '../maskTrackReferences';
import { COMPARED_QUALITY_WORDS } from '../readComparedQualityWords';

import { withBriefRoleContext } from './withBriefRoleContext';

type MixRecipeCatalog = ReturnType<typeof getMixRecipeCatalog>;

const CATALOG_PLACEHOLDER = '\uE000';
const CLAUSE_SEPARATOR = /[.;,!?\n&:()—–]|\s\/\s|\b(?:and|then|but|so|while|with|or|plus)\b/u;
const SENTENCE_BOUNDARY = /[.;!?\n—–]+/u;
const CHUNK_BOUNDARY = /,|\b(?:and|or|but|however|instead(?!\s+of\b))\b/giu;
const CONTRAST_SEPARATOR = /^(?:but|however|instead)$/iu;

const MODIFIER_NEGATION_HEAD = /^(?:not|without|instead\s+of|rather\s+than)(?![\p{L}\p{N}])/iu;
const NEGATION_OR_KEEP_HEAD =
    /^(?:don't|do\s+not|didn't|doesn't|won't|shouldn't|wouldn't|never|avoid|without|no\s+more|neither|nor|not|keep|keeping|leave|leaving|preserve|preserving|retain|retaining|instead\s+of|rather\s+than)(?![\p{L}\p{N}])/iu;
const INLINE_NEGATION_OR_KEEP =
    /(?<![\p{L}\p{N}])(?:don't|do\s+not|didn't|doesn't|won't|shouldn't|wouldn't|never|avoid|without|no\s+more|neither|nor|not|keep|keeping|leave|leaving|preserve|preserving|retain|retaining|instead\s+of|rather\s+than)(?![\p{L}\p{N}])/giu;
const FRESH_IMPERATIVE_HEAD =
    /^(?:make|turn|give|set|add|boost|bring|raise|lift|push|pull|cut|drop|lower|reduce)(?![\p{L}\p{N}])/iu;

const LESS_TERM = /(?<![\p{L}\p{N}])less\s+\p{L}+(?:-\p{L}+)*(?![\p{L}\p{N}])/giu;
const MIX_SUBJECT = String.raw`(?:(?:(?:the|this|my|our|your|that)\s+)?(?:(?:whole|entire)\s+)?(?:mix|song|project|record)|it|this|everything)`;
const MAKE_SLOT_OPENER = new RegExp(String.raw`(?<![\p{L}\p{N}])make\s+${MIX_SUBJECT}\s+(?:(?:sound|feel)\s+)?`, 'giu');
const DEGREE_PHRASE =
    /^(?:a\s+little\s+bit|a\s+bit|a\s+little|a\s+lot|slightly|somewhat|much|even|really|very|way|far|just|also|still|pretty|super)(?![\p{L}\p{N}])\s+/iu;
const MORE_PLACEHOLDER = /^more\s+\uE000/iu;
const SLOT_SEPARATOR = /^(?:\s*,\s*(?:(?:and|or|also|plus)\s+)?|\s+(?:and|or|also|plus)\s+|\s*&\s*)/iu;
const MORE_WORD = /^more\s+(\p{L}{2,}(?:-\p{L}{2,})*)(?![\p{L}\p{N}-])/iu;
const LEADING_WORD = /^(\p{L}+)(?![\p{L}\p{N}-])/u;
const COMPARATIVE_WORD = /^(\p{L}{2,}er)(?![\p{L}\p{N}])/iu;
const WORD_TOKEN = /\p{L}+/gu;
const WORD_CHAR = /[\p{L}\p{N}]/u;

// "volume" and "level" name fader controls rather than qualities lacking a recipe.
const CONTROL_WORDS = new Set(['volume', 'level']);

const WATCHED_COMPARED_WORDS = new Set(
    Object.values(COMPARED_QUALITY_WORDS)
        .flat()
        .map((word) => word.toLowerCase())
        .filter((word) => !CONTROL_WORDS.has(word))
);

const NON_QUALITY_MORE_WORDS = new Set([
    'a',
    'about',
    'after',
    'again',
    'all',
    'also',
    'although',
    'an',
    'and',
    'any',
    'around',
    'as',
    'at',
    'audio',
    'back',
    'because',
    'before',
    'between',
    'bit',
    'both',
    'but',
    'by',
    'down',
    'during',
    'each',
    'even',
    'every',
    'far',
    'feel',
    'few',
    'for',
    'from',
    'he',
    'her',
    'here',
    'his',
    'if',
    'in',
    'into',
    'it',
    'its',
    'just',
    'less',
    'like',
    'little',
    'lot',
    'many',
    'me',
    'mix',
    'more',
    'most',
    'much',
    'music',
    'my',
    'no',
    'not',
    'now',
    'of',
    'off',
    'on',
    'only',
    'onto',
    'or',
    'other',
    'our',
    'out',
    'over',
    'please',
    'pretty',
    'project',
    'really',
    'record',
    'she',
    'since',
    'slightly',
    'so',
    'some',
    'somewhat',
    'song',
    'sound',
    'still',
    'such',
    'super',
    'than',
    'thank',
    'thanks',
    'that',
    'the',
    'their',
    'them',
    'then',
    'there',
    'these',
    'they',
    'this',
    'those',
    'though',
    'through',
    'time',
    'to',
    'too',
    'track',
    'tracks',
    'under',
    'unless',
    'until',
    'up',
    'us',
    'very',
    'way',
    'we',
    'well',
    'when',
    'where',
    'while',
    'with',
    'within',
    'without',
    'you',
    'your',
]);

const NON_QUALITY_COMPARATIVES = new Set([
    'after',
    'alter',
    'another',
    'better',
    'border',
    'brother',
    'buffer',
    'center',
    'character',
    'consider',
    'corner',
    'counter',
    'cover',
    'deliver',
    'divider',
    'drier',
    'drummer',
    'earlier',
    'either',
    'engineer',
    'enter',
    'ever',
    'fader',
    'father',
    'filter',
    'finger',
    'folder',
    'footer',
    'forever',
    'header',
    'higher',
    'however',
    'later',
    'layer',
    'limiter',
    'listener',
    'lower',
    'marker',
    'master',
    'matter',
    'member',
    'meter',
    'mother',
    'neither',
    'never',
    'number',
    'offer',
    'order',
    'other',
    'over',
    'owner',
    'paper',
    'parameter',
    'performer',
    'player',
    'prefer',
    'producer',
    'rather',
    'recover',
    'refer',
    'remember',
    'render',
    'singer',
    'sister',
    'speaker',
    'summer',
    'together',
    'transfer',
    'trigger',
    'under',
    'user',
    'water',
    'wetter',
    'whether',
    'winter',
    'worse',
]);

type FoundQuality = { readonly word: string; readonly offset: number };

function blankPreservingPolarity(text: string, start: number, end: number): string {
    const safeStart = Math.max(0, start);
    const safeEnd = Math.min(text.length, end);
    if (safeEnd <= safeStart) {
        return text;
    }
    const slice = text.slice(safeStart, safeEnd).replaceAll('\u2019', "'");
    const head = NEGATION_OR_KEEP_HEAD.exec(slice)?.[0] ?? '';
    return text.slice(0, safeStart) + head + ' '.repeat(safeEnd - safeStart - head.length) + text.slice(safeEnd);
}

function blankConstraintClauses(
    masked: string,
    prompt: string,
    perceptualConstraints: PerceptualConstraintReading | undefined
): string {
    if (perceptualConstraints === undefined) {
        return masked;
    }
    let next = masked;
    for (const { clause } of [...perceptualConstraints.constraints, ...perceptualConstraints.unsupported]) {
        if (clause.length === 0) {
            continue;
        }
        const start = prompt.indexOf(clause);
        if (start >= 0) {
            next = blankPreservingPolarity(next, start, start + clause.length);
        }
    }
    return next;
}

function blankProtectionClauses(masked: string, prompt: string, context: ProjectContext): string {
    let next = masked;
    for (const range of readExplicitProtections(prompt, context).resolvedTrackClauses) {
        next = blankPreservingPolarity(next, range.start, range.end);
    }
    return next;
}

function maskPrompt(
    prompt: string,
    context: ProjectContext,
    perceptualConstraints: PerceptualConstraintReading | undefined
): string {
    const cleaned = prompt.replaceAll(CATALOG_PLACEHOLDER, ' ');
    const quoted = scanPromptQuotedText(cleaned);
    const tracked = quoted.complete ? maskTrackReferences(quoted.maskedText, context, ' ') : cleaned;
    const named = maskProjectObjectNames(tracked, context, CLAUSE_SEPARATOR);
    const withoutConstraints = blankConstraintClauses(named, cleaned, perceptualConstraints);
    return blankProtectionClauses(withoutConstraints, cleaned, context);
}

function splitSentenceChunks(sentence: string): Array<{ text: string; separator: string }> {
    const chunks: Array<{ text: string; separator: string }> = [];
    let cursor = 0;
    let separator = '';
    for (const match of sentence.matchAll(CHUNK_BOUNDARY)) {
        chunks.push({ text: sentence.slice(cursor, match.index), separator });
        separator = match[0];
        cursor = match.index + match[0].length;
    }
    chunks.push({ text: sentence.slice(cursor), separator });
    return chunks;
}

function collectPositiveSegments(masked: string): string[] {
    const normalized = masked.replaceAll('\u2019', "'");
    const segments: string[] = [];
    for (const sentence of normalized.split(SENTENCE_BOUNDARY)) {
        collectSentenceSegments(sentence, segments);
    }
    return segments;
}

function formatLeadingSeparator(rawSeparator: string, trimmedSeparator: string): string {
    if (rawSeparator.length === 0) {
        return '';
    }
    return trimmedSeparator === ',' ? ', ' : ` ${trimmedSeparator} `;
}

type Polarity = 'positive' | 'modifier-negative' | 'negative';

function canResumeAfterCommaAnd(polarity: Polarity, sep: string, hasCommaBeforeSep: boolean): boolean {
    return polarity === 'modifier-negative' && sep.toLowerCase() === 'and' && hasCommaBeforeSep;
}

function appendSegmentChunk(current: string, chunkText: string, joiner: string): string {
    return current.length === 0 ? chunkText : joiner + chunkText;
}

function advancePolarityForChunk(input: {
    state: { polarity: Polarity; current: string };
    trimmed: string;
    sep: string;
    isContrast: boolean;
    hasCommaBeforeSep: boolean;
}): { proceed: boolean; resumedFromModifier: boolean; flushFirst: boolean } {
    const { state, trimmed, sep, isContrast, hasCommaBeforeSep } = input;
    if (NEGATION_OR_KEEP_HEAD.test(trimmed)) {
        state.polarity =
            state.polarity !== 'negative' && MODIFIER_NEGATION_HEAD.test(trimmed) ? 'modifier-negative' : 'negative';
        return { proceed: false, resumedFromModifier: false, flushFirst: false };
    }
    const resumedFromModifier = canResumeAfterCommaAnd(state.polarity, sep, hasCommaBeforeSep);
    if (resumedFromModifier) {
        state.polarity = 'positive';
    }
    if (state.polarity !== 'positive') {
        if (sep.toLowerCase() === 'or' || !FRESH_IMPERATIVE_HEAD.test(trimmed)) {
            return { proceed: false, resumedFromModifier: false, flushFirst: false };
        }
        state.polarity = 'positive';
        return { proceed: true, resumedFromModifier: false, flushFirst: true };
    }
    return { proceed: true, resumedFromModifier, flushFirst: isContrast && FRESH_IMPERATIVE_HEAD.test(trimmed) };
}

function applyChunkText(state: { polarity: Polarity; current: string }, trimmed: string, joiner: string): void {
    const inlineMatch = findFirstInlineSplit(trimmed);
    if (inlineMatch === null) {
        state.current += appendSegmentChunk(state.current, trimmed, joiner);
        return;
    }
    const before = trimmed.slice(0, inlineMatch.index);
    if (before.trim().length > 0) {
        state.current += appendSegmentChunk(state.current, before, joiner);
    }
    state.polarity = inlineMatch.isModifier ? 'modifier-negative' : 'negative';
}

function collectSentenceSegments(sentence: string, segments: string[]): void {
    const state: { polarity: Polarity; current: string } = { polarity: 'positive', current: '' };
    let sawCommaBeforeSep = false;
    function flush(): void {
        if (state.current.trim().length > 0) {
            segments.push(state.current);
        }
        state.current = '';
    }
    for (const chunk of splitSentenceChunks(sentence)) {
        const trimmed = chunk.text.trimStart();
        const sep = chunk.separator.trim();
        const isContrast = CONTRAST_SEPARATOR.test(sep);
        if (isContrast) {
            state.polarity = 'positive';
        }
        if (trimmed.length === 0) {
            sawCommaBeforeSep = sep === ',';
            continue;
        }
        const hasCommaBeforeSep = sawCommaBeforeSep;
        sawCommaBeforeSep = false;
        const transition = advancePolarityForChunk({ state, trimmed, sep, isContrast, hasCommaBeforeSep });
        if (!transition.proceed) {
            continue;
        }
        if (transition.flushFirst) {
            flush();
        }
        const joiner =
            isContrast || transition.resumedFromModifier ? ', ' : formatLeadingSeparator(chunk.separator, sep);
        applyChunkText(state, trimmed, joiner);
    }
    flush();
}

function findFirstInlineSplit(text: string): { index: number; isModifier: boolean } | null {
    INLINE_NEGATION_OR_KEEP.lastIndex = 0;
    const match = INLINE_NEGATION_OR_KEEP.exec(text);
    if (match === null) {
        return null;
    }
    return { index: match.index, isModifier: MODIFIER_NEGATION_HEAD.test(match[0]) };
}

function buildCatalogTermPattern(catalog: MixRecipeCatalog): RegExp | null {
    const terms = catalog.descriptors.flatMap((descriptor) => catalog.descriptorTerms[descriptor]);
    if (terms.length === 0) {
        return null;
    }
    const longestFirst = [...new Set(terms)].toSorted((left, right) => right.length - left.length);
    const body = longestFirst.map((term) =>
        term
            .split(/[\s-]+/u)
            .map(escapeRegExp)
            .join(String.raw`[\s-]+`)
    );
    return new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${body.join('|')})(?![\p{L}\p{N}])`, 'giu');
}

function collapseCoveredQualities(segment: string, catalogPattern: RegExp | null): string {
    const withCatalog = catalogPattern === null ? segment : segment.replaceAll(catalogPattern, CATALOG_PLACEHOLDER);
    return withCatalog.replaceAll(LESS_TERM, CATALOG_PLACEHOLDER);
}

function collectComparedQualities(segment: string, baseOffset: number, found: FoundQuality[]): void {
    for (const match of segment.matchAll(WORD_TOKEN)) {
        const start = match.index;
        const word = match[0];
        const end = start + word.length;
        const prev = start > 0 ? (segment[start - 1] ?? '') : '';
        const next = end < segment.length ? (segment[end] ?? '') : '';
        if (WORD_CHAR.test(prev) || WORD_CHAR.test(next)) {
            continue;
        }
        const lower = word.toLowerCase();
        if (WATCHED_COMPARED_WORDS.has(lower)) {
            found.push({ word: lower, offset: baseOffset + start });
        }
    }
}

function skipDegreePhrases(segment: string, start: number): number {
    let cursor = start;
    while (cursor < segment.length) {
        while (cursor < segment.length && /\s/u.test(segment[cursor] ?? '')) {
            cursor += 1;
        }
        const match = DEGREE_PHRASE.exec(segment.slice(cursor));
        if (match === null) {
            break;
        }
        cursor += match[0].length;
    }
    return cursor;
}

function parseMoreSlot(rest: string, cursor: number, baseOffset: number, found: FoundQuality[]): number | null {
    const morePlaceholder = MORE_PLACEHOLDER.exec(rest);
    if (morePlaceholder !== null) {
        return cursor + morePlaceholder[0].length;
    }
    const moreMatch = MORE_WORD.exec(rest);
    if (moreMatch === null) {
        return null;
    }
    const candidate = moreMatch[1] ?? '';
    const lower = candidate.toLowerCase();
    if (!NON_QUALITY_MORE_WORDS.has(lower) && !CONTROL_WORDS.has(lower)) {
        found.push({ word: lower, offset: baseOffset + cursor + moreMatch[0].length - candidate.length });
    }
    return cursor + moreMatch[0].length;
}

function parseWordSlot(rest: string, cursor: number, baseOffset: number, found: FoundQuality[]): number | null {
    const leadingWord = LEADING_WORD.exec(rest);
    const leadingLower = leadingWord?.[1]?.toLowerCase();
    if (leadingLower !== undefined && WATCHED_COMPARED_WORDS.has(leadingLower)) {
        return cursor + (leadingWord?.[0].length ?? 0);
    }
    const compMatch = COMPARATIVE_WORD.exec(rest);
    if (compMatch === null) {
        return null;
    }
    const candidate = compMatch[1] ?? '';
    const lower = candidate.toLowerCase();
    if (!NON_QUALITY_COMPARATIVES.has(lower) && !CONTROL_WORDS.has(lower)) {
        found.push({ word: lower, offset: baseOffset + cursor });
    }
    return cursor + compMatch[0].length;
}

function parseMakeSlot(rest: string, cursor: number, baseOffset: number, found: FoundQuality[]): number | null {
    if (rest.startsWith(CATALOG_PLACEHOLDER)) {
        return cursor + CATALOG_PLACEHOLDER.length;
    }
    return parseMoreSlot(rest, cursor, baseOffset, found) ?? parseWordSlot(rest, cursor, baseOffset, found);
}

function collectMakeSlotQualities(segment: string, baseOffset: number, found: FoundQuality[]): void {
    for (const opener of segment.matchAll(MAKE_SLOT_OPENER)) {
        let cursor = opener.index + opener[0].length;
        while (cursor < segment.length) {
            cursor = skipDegreePhrases(segment, cursor);
            const nextCursor = parseMakeSlot(segment.slice(cursor), cursor, baseOffset, found);
            if (nextCursor === null) {
                break;
            }
            cursor = nextCursor;
            const sepMatch = SLOT_SEPARATOR.exec(segment.slice(cursor));
            if (sepMatch === null) {
                break;
            }
            cursor += sepMatch[0].length;
        }
    }
}

/**
 * Quality words a whole-mix request asks for that no recipe in the catalog covers (for example
 * "louder" or "cleaner"), in order of appearance, lowercased and deduplicated. Track/object names,
 * quotations (when quotes are balanced), constraint clauses, protection clauses, negated or kept
 * conjuncts, and `less <word>` reductions are excluded.
 */
export function readUnmatchedMixQualities(input: {
    prompt: string;
    context: ProjectContext;
    brief?: ProjectContextProductionBrief;
    perceptualConstraints?: PerceptualConstraintReading;
}): string[] {
    const roleContext = input.brief === undefined ? input.context : withBriefRoleContext(input.context, input.brief);
    const catalog = getMixRecipeCatalog();
    const catalogPattern = buildCatalogTermPattern(catalog);
    const masked = maskPrompt(input.prompt, roleContext, input.perceptualConstraints);
    const found: FoundQuality[] = [];
    let baseOffset = 0;
    for (const rawSegment of collectPositiveSegments(masked)) {
        const segment = collapseCoveredQualities(rawSegment, catalogPattern);
        collectComparedQualities(segment, baseOffset, found);
        collectMakeSlotQualities(segment, baseOffset, found);
        baseOffset += segment.length + 1;
    }
    found.sort((left, right) => left.offset - right.offset);
    const unique: string[] = [];
    for (const entry of found) {
        if (!unique.includes(entry.word)) {
            unique.push(entry.word);
        }
    }
    return unique;
}
