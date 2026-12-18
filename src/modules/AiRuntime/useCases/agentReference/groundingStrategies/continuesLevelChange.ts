import { type ProjectContext } from '../../../models/ProjectContext';
import { LEVEL_CONTROL_WORDS } from '../protectionObjectForms';

import { LEVEL_DIRECTION_WORDS, LOUDER_SCOPE_PHRASES, QUIETER_SCOPE_PHRASES } from './classifyPromptDecibelFigures';
import { escapeRegExp } from './escapeRegExp';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isLevelContinuationClause } from './isLevelContinuationClause';
import { RELATIVE_LEVEL_VERBS } from './levelClauseWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * Whether the clause continues a level the scope before it states in percent onto another track:
 * "Drums to 60%" after "set Vocals volume to 75%", or "60% on Drums" after "set the volume to 75% on
 * Vocals". The reference must be a track's whole name, so a
 * device's level ("Reverb to 30%") is never read as another track's fader.
 */
function isPercentLevelContinuationClause(
    clause: PromptClause,
    previousScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    if (previousScope === undefined || !/\d\s*%/u.test(previousScope.masked)) {
        return false;
    }
    const percent = String.raw`(?:\d+(?:\.\d+)?|\.\d+)\s*%`;
    const article = String.raw`(?:(?:the|a|an)\s+)?`;
    const trackFirst = new RegExp(
        String.raw`^(\s*${article})(${PROJECT_REFERENCE_MASK_GLYPH}+)\s+(?:at|to)\s+${percent}\s*$`,
        'iu'
    ).exec(clause.masked);
    const figureFirst = new RegExp(
        String.raw`^(\s*${percent}\s+on\s+${article})(${PROJECT_REFERENCE_MASK_GLYPH}+)\s*$`,
        'iu'
    ).exec(clause.masked);
    const continuation = trackFirst ?? figureFirst;
    const [, lead, reference] = continuation ?? [];
    if (continuation === null || lead === undefined || reference === undefined) {
        return false;
    }
    const start = continuation.index + lead.length;
    const end = start + reference.length;
    const continuedSpan = getNamedReferenceSpans(clause.text, context.tracks).find(
        (span) => span.start === start && span.end === end
    );
    return continuedSpan !== undefined && statesAbsolutePercentLevel(previousScope, percent, context);
}

/** The head clause of a scope: its text before the first continuation clause, less the separator before it. */
function readHeadClause(scope: ActionPromptScope): { masked: string; text: string } {
    const headEnd = scope.continuationStarts?.[0] ?? scope.masked.length;
    const trailingSeparator = /[\s,;]*(?:\band\s*)?$/iu;
    return {
        masked: scope.masked.slice(0, headEnd).replace(trailingSeparator, ''),
        text: scope.text.slice(0, headEnd).replace(trailingSeparator, ''),
    };
}

const LEVEL_NOUNS: ReadonlySet<string> = new Set(LEVEL_CONTROL_WORDS);
const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;

/** Every word and phrase that makes a head's figure a distance or a direction rather than a level. */
const RELATIVE_MARKER_PATTERN = new RegExp(
    `${WORD_START}(?:${[
        ...LEVEL_DIRECTION_WORDS,
        ...QUIETER_SCOPE_PHRASES,
        ...LOUDER_SCOPE_PHRASES,
        ...RELATIVE_LEVEL_VERBS,
    ]
        .map((phrase) => escapeRegExp(phrase).replaceAll(' ', String.raw`\s+`))
        .join('|')})${WORD_END}`,
    'iu'
);

/**
 * Whether the scope's head clause sets a level outright: one percent figure that follows "to", "at" or a
 * level noun ("set Vocals volume to 75%", "make Vocals volume 75%", "set the volume to 75% on Vocals"),
 * with no direction word or phrase anywhere ("by", "up", "down", "more", "lower", "turn down"). A head
 * such as "lower the volume by 5% on Vocals" states a distance or a direction, so no other track can
 * continue it. A figure-first head's reference after "on" must be one track's whole name; a track-first
 * head must name at least one track whole.
 */
function statesAbsolutePercentLevel(scope: ActionPromptScope, percent: string, context: ProjectContext): boolean {
    const head = readHeadClause(scope);
    if (RELATIVE_MARKER_PATTERN.test(head.masked)) {
        return false;
    }
    const figures = [...head.masked.matchAll(new RegExp(percent, 'gu'))];
    const [figure] = figures;
    if (figures.length !== 1 || figure === undefined) {
        return false;
    }
    if (!followsLevelWord(head.masked, figure.index)) {
        return false;
    }
    const spans = getNamedReferenceSpans(head.text, context.tracks);
    const figureFirst = new RegExp(
        String.raw`${percent}\s+on\s+(?:(?:the|a|an)\s+)?(${PROJECT_REFERENCE_MASK_GLYPH}+)\s*$`,
        'iu'
    ).exec(head.masked);
    const [, reference] = figureFirst ?? [];
    if (reference !== undefined) {
        const end = head.masked.trimEnd().length;
        return isWholeTrack(spans, end - reference.length, end);
    }
    return namesTrackBeforeFigure(head.masked, percent, figure.index, spans);
}

/**
 * Whether the figure follows "to" or "at", or follows a level noun in a head that opens with "set" or
 * "make" ("make Vocals volume 75%"). After any other verb a figure on a level noun states an amount
 * to move it by ("change the volume 5%").
 */
function followsLevelWord(masked: string, figureIndex: number): boolean {
    const wordBefore = /(\S+)\s*$/u.exec(masked.slice(0, figureIndex))?.[1]?.toLowerCase();
    if (wordBefore === 'to' || wordBefore === 'at') {
        return true;
    }
    if (wordBefore === undefined || !LEVEL_NOUNS.has(wordBefore)) {
        return false;
    }
    const verb = /^\s*(?:(?:please|can\s+you|could\s+you)\s+)*(\S+)/iu.exec(masked)?.[1]?.toLowerCase();
    return verb === 'set' || verb === 'make';
}

/**
 * Whether a track-first head ends at its figure with a track named whole before it. A word after the
 * figure ("of Drums", "like Drums") makes the figure relative to another track.
 */
function namesTrackBeforeFigure(
    masked: string,
    percent: string,
    figureIndex: number,
    spans: readonly { start: number; end: number }[]
): boolean {
    if (!new RegExp(String.raw`${percent}\s*$`, 'u').test(masked)) {
        return false;
    }
    return [...masked.matchAll(new RegExp(`${PROJECT_REFERENCE_MASK_GLYPH}+`, 'gu'))].some(
        (run) => run.index + run[0].length <= figureIndex && isWholeTrack(spans, run.index, run.index + run[0].length)
    );
}

function isWholeTrack(spans: readonly { start: number; end: number }[], start: number, end: number): boolean {
    return spans.some((span) => span.start === start && span.end === end);
}

/**
 * Whether the clause continues the level change before it in decibels or in percent onto another track.
 * A percent continuation reads only the scope directly before it, so the caller passes no
 * `percentScope` when a skipped clause between them levelled another fader.
 */
export function continuesLevelChange(
    clause: PromptClause,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[],
    percentScope: ActionPromptScope | undefined,
    context: ProjectContext
): boolean {
    return (
        isLevelContinuationClause(clause.masked, decibelLevelForms) ||
        isPercentLevelContinuationClause(clause, percentScope, context)
    );
}
