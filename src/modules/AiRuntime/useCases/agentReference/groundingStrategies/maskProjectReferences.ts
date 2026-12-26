import { type ProjectContext } from '../../../models/ProjectContext';

import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { normalizePromptText } from './normalizePromptText';

/** The glyph a masked project reference is written in, one per character; the constraint readers read it from here. */
export const PROJECT_REFERENCE_MASK_GLYPH = '□';
export const BUS_KIND_SUFFIX = String.raw`(?=[\p{Zs}\t]+bus(?![\p{L}\p{N}]))`;

/**
 * A project reference as the masking writes it: a clip name keeps its `clip` prefix, and one of exactly
 * four characters is written as `clip` alone.
 */
export const MASKED_REFERENCE_PATTERN = new RegExp(
    `clip${PROJECT_REFERENCE_MASK_GLYPH}*|${PROJECT_REFERENCE_MASK_GLYPH}+`,
    'gu'
);

export const reservedVcaGroupReferenceWords: ReadonlySet<string> = new Set(['group', 'vca', 'vca group']);

function getProjectReferenceTexts(context: ProjectContext): string[] {
    const references = context.tracks.flatMap((track) => {
        let trackReferences = [track.id, track.name];
        if (track.kind === 'vca') {
            trackReferences = trackReferences.filter(
                (reference) => !reservedVcaGroupReferenceWords.has(normalizePromptText(reference))
            );
        }
        return [
            ...trackReferences,
            ...track.devices.flatMap((device) => [
                device.id,
                device.type,
                ...(device.parameters ?? []).flatMap((parameter) => [parameter.id, parameter.name]),
            ]),
            ...track.clips.flatMap((clip) => [clip.id, clip.name]),
        ];
    });
    return [...new Set(references)]
        .filter((reference) => reference.length > 0)
        .sort((left, right) => right.length - left.length);
}

const reservedClipReferenceWords: ReadonlySet<string> = new Set([
    'track',
    'clip',
    'device',
    'bus',
    'master',
    'output',
    'send',
    'parameter',
    'remove',
    'delete',
    'rename',
    'duplicate',
    'copy',
    'trim',
    'start',
    'end',
    'nudge',
    'gain',
    'volume',
]);

function getSemanticClipReferenceTexts(context: ProjectContext): string[] {
    const clipReferences = context.tracks.flatMap((track) => track.clips.flatMap((clip) => [clip.id, clip.name]));
    return [...new Set(clipReferences)]
        .filter((reference) => reference.length >= 'clip'.length)
        .filter((reference) => !reservedClipReferenceWords.has(normalizePromptText(reference)))
        .sort((left, right) => right.length - left.length);
}

type PromptRange = {
    end: number;
    start: number;
};

type PromptMatch = PromptRange & {
    value: string;
};

type ProjectReferenceMaskSpan = PromptRange & {
    replacement: string;
};

type CountedDuration = PromptRange & {
    numberEnd: number;
};

const countedDurationPattern = /(?<![\p{L}\p{N}])(\d+(?:\.\d+)?)[-\s]*(?:beats?|bars?|measures?)(?![\p{L}\p{N}])/giu;
const entityVocabulary = '(?:clips?|tracks?|devices?|buses|bus|masters?|outputs?|sends?|parameters?|sections?)';
// Singular only: a plural suffix ("the Verse clips") leaves the reference reading as a clip, as it always has.
const explicitEntitySuffixPattern = /^\s+(?:clip|track|device|bus|master|output|send|parameter)\b/iu;
const followingEntityWordPattern = new RegExp(`^\\s+${entityVocabulary}(?![\\p{L}\\p{N}])`, 'iu');
const indefiniteArticlePattern = /(?<![\p{L}\p{N}])(?:a|an|another)\s+$/iu;
const precedingEntityWordPattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${entityVocabulary}|the)\\s+$`, 'iu');
const openingQuotes = new Set(['"', "'", '\u201C', '\u2018']);
const closingQuotes = new Set(['"', "'", '\u201D', '\u2019']);

function overlaps(left: PromptRange, right: PromptRange): boolean {
    return left.start < right.end && right.start < left.end;
}

function findReferenceMatches(prompt: string, references: readonly string[]): PromptMatch[] {
    return references.flatMap((reference) => findMatches(prompt, escapeRegExp(reference)));
}

function findMatches(prompt: string, source: string): PromptMatch[] {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])`, 'giu');
    return Array.from(prompt.matchAll(pattern), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
        value: match[0],
    }));
}

/** An explicit bus kind noun lets a compound display name use its prose hyphenation. */
function findQualifiedBusMatches(prompt: string, context: ProjectContext): PromptMatch[] {
    return context.tracks.flatMap((track) => {
        const parts = track.name.split(/[\p{Pd}\p{Zs}\t]+/u);
        if (track.kind !== 'bus' || parts.length < 2 || parts.some((part) => part.length === 0)) {
            return [];
        }
        const compound = parts.map(escapeRegExp).join(String.raw`[\p{Pd}\p{Zs}\t]+`);
        return findMatches(prompt, compound + BUS_KIND_SUFFIX);
    });
}

function findCountedDurations(prompt: string): CountedDuration[] {
    return [...prompt.matchAll(countedDurationPattern)].flatMap((match) => {
        const start = match.index;
        const number = match[1];
        if (start === undefined || !number) {
            return [];
        }
        return [{ start, end: start + match[0].length, numberEnd: start + number.length }];
    });
}

function isFollowedByEntityWord(prompt: string, end: number): boolean {
    return explicitEntitySuffixPattern.test(prompt.slice(end));
}

function startsBefore(match: PromptRange, duration: CountedDuration): boolean {
    return match.start < duration.start;
}

function isPrecededByEntityWord(prompt: string, match: PromptRange): boolean {
    return precedingEntityWordPattern.test(prompt.slice(0, match.start));
}

function isQuoted(prompt: string, match: PromptRange): boolean {
    return openingQuotes.has(prompt.charAt(match.start - 1)) && closingQuotes.has(prompt.charAt(match.end));
}

function coversDurationNumber(match: PromptRange, duration: CountedDuration): boolean {
    return match.start <= duration.start && match.end >= duration.numberEnd;
}

function isIntroducedByIndefiniteArticle(prompt: string, match: PromptRange): boolean {
    return indefiniteArticlePattern.test(prompt.slice(0, match.start));
}

function isClaimedByFollowingEntityWord(prompt: string, match: PromptRange): boolean {
    return followingEntityWordPattern.test(prompt.slice(match.end)) && !isIntroducedByIndefiniteArticle(prompt, match);
}

function namesObject(prompt: string, match: PromptRange, duration: CountedDuration): boolean {
    return (
        startsBefore(match, duration) ||
        isPrecededByEntityWord(prompt, match) ||
        isQuoted(prompt, match) ||
        isClaimedByFollowingEntityWord(prompt, match)
    );
}

/**
 * A counted duration the request states ("4 beat", "2-bar", "8--beats") stays unmasked unless a
 * reference match covering its number is marked as naming an object: it starts before the number
 * ("Take 2" in "mute Take 2 Beat"), follows an entity word or "the", or is quoted.
 */
function findProtectedCountedDurations(prompt: string, referenceMatches: readonly PromptMatch[]): PromptRange[] {
    return findCountedDurations(prompt).filter(
        (duration) =>
            !referenceMatches.some(
                (match) => coversDurationNumber(match, duration) && namesObject(prompt, match, duration)
            )
    );
}

type ProjectReferenceMaskState = {
    protectedRanges: PromptRange[];
    spans: ProjectReferenceMaskSpan[];
};

/**
 * A reference match that runs into a protected duration is skipped and protects its whole range, so
 * no later (shorter) match nested inside it masks a fragment of it.
 */
function collectProjectReferenceMaskSpans(
    matches: readonly PromptMatch[],
    state: ProjectReferenceMaskState,
    getReplacement: (match: string, end: number) => string
): void {
    for (const match of matches) {
        if (state.protectedRanges.some((range) => overlaps(range, match))) {
            state.protectedRanges.push(match);
            continue;
        }
        if (state.spans.some((span) => overlaps(span, match))) {
            continue;
        }
        state.spans.push({ start: match.start, end: match.end, replacement: getReplacement(match.value, match.end) });
    }
}

export function maskProjectReferences(
    prompt: string,
    context: ProjectContext,
    options?: { includeQualifiedBusNames: boolean }
): string {
    const semanticMatches = findReferenceMatches(prompt, getSemanticClipReferenceTexts(context));
    const projectMatches = findReferenceMatches(prompt, getProjectReferenceTexts(context));
    if (options?.includeQualifiedBusNames) {
        projectMatches.push(...findQualifiedBusMatches(prompt, context));
        projectMatches.sort((left, right) => right.value.length - left.value.length);
    }
    const state: ProjectReferenceMaskState = {
        protectedRanges: findProtectedCountedDurations(prompt, [...semanticMatches, ...projectMatches]),
        spans: [],
    };
    collectProjectReferenceMaskSpans(semanticMatches, state, (match, end) => {
        if (isFollowedByEntityWord(prompt, end)) {
            return PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length);
        }
        return `clip${PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length - 'clip'.length)}`;
    });
    collectProjectReferenceMaskSpans(projectMatches, state, (match) =>
        PROJECT_REFERENCE_MASK_GLYPH.repeat(match.length)
    );

    let maskedPrompt = '';
    let cursor = 0;
    for (const span of state.spans.toSorted((left, right) => left.start - right.start)) {
        maskedPrompt += prompt.slice(cursor, span.start);
        maskedPrompt += span.replacement;
        cursor = span.end;
    }
    return maskedPrompt + prompt.slice(cursor);
}
