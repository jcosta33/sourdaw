import { type ProjectContext } from '../../../models/ProjectContext';
import { LEVEL_CONTROL_WORDS } from '../protectionObjectForms';

import { LEVEL_DIRECTION_WORDS, LOUDER_SCOPE_PHRASES, QUIETER_SCOPE_PHRASES } from './classifyPromptDecibelFigures';
import { escapeRegExp } from './escapeRegExp';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { isGenericDeviceIntent } from './isGenericDeviceIntent';
import { isLevelContinuationClause } from './isLevelContinuationClause';
import { EFFECT_LEVEL_QUALIFIER_WORDS, LEVEL_CARRIER_VERBS, LEVEL_NOUN_PREPOSITIONS } from './levelClauseWords';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { type ActionPromptScope, type PromptClause } from './promptScope';

/**
 * The prepositions that hand a figure-first level to its track; "75% of Vocals" may be a proportion, so
 * "of" is left out.
 */
const FIGURE_OWNER_PREPOSITIONS = Array.from(LEVEL_NOUN_PREPOSITIONS)
    .filter((word) => word !== 'of')
    .join('|');
/** What stands between a figure-first level's figure and its track reference, shared by the head and each continuation. */
const FIGURE_OWNER_LEAD = String.raw`\s+(?:${FIGURE_OWNER_PREPOSITIONS})\s+(?:(?:the|a|an)\s+)?`;
/** What may follow the track reference of a figure-first level: the kind noun "track", and nothing else. */
const TRACK_KIND_SUFFIX = String.raw`(?:\s+track)?\s*$`;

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
        String.raw`^(\s*${percent}${FIGURE_OWNER_LEAD})(${PROJECT_REFERENCE_MASK_GLYPH}+)${TRACK_KIND_SUFFIX}`,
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

const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
const TO_OR_AT_TAIL = /\s+(?:to|at)\s*$/iu;
const LEVEL_NOUN_TAIL = new RegExp(`${WORD_START}(?:${LEVEL_CONTROL_WORDS.map(escapeRegExp).join('|')})$`, 'iu');
const THE_TAIL = new RegExp(`${WORD_START}the\\s+$`, 'iu');
const TRACK_RUN_TAIL = new RegExp(`(${PROJECT_REFERENCE_MASK_GLYPH}+)$`, 'u');
/** A track run that owns the level noun after it: "Vocals volume", "Vocals' volume", "Vocals’s volume". */
const TRACK_OWNER_TAIL = new RegExp(`(${PROJECT_REFERENCE_MASK_GLYPH}+)(?:['’]s?)?$`, 'u');
const TRACK_KIND_TAIL = new RegExp(`(${PROJECT_REFERENCE_MASK_GLYPH}+)\\s+track$`, 'iu');
const OWNER_PREPOSITION_TAIL = /^(.*\S)\s+(?:of|on)$/iu;
const TRAILING_ARTICLE = /\s+(?:the|a|an)$/iu;

type ReferenceSpan = { start: number; end: number };

/** Whether the text ends with a reference run that is one track's whole name. */
function endsWithWholeTrack(text: string, spans: readonly ReferenceSpan[], tail: RegExp): boolean {
    const run = tail.exec(text);
    const [, reference] = run ?? [];
    return run !== null && reference !== undefined && isWholeTrack(spans, run.index, run.index + reference.length);
}

/**
 * Whether the text ends with a level noun that is the track fader's own: "the volume", "Vocals volume" or
 * "the Vocals track volume", "set volume". A verb that opens the head alone may stand before it ("set volume
 * on Vocals"). Any other word before the noun ("input gain", "trim gain", "monitor volume") names a
 * different control.
 */
function endsWithTrackLevelNoun(text: string, spans: readonly ReferenceSpan[]): boolean {
    const noun = LEVEL_NOUN_TAIL.exec(text);
    if (noun === null) {
        return false;
    }
    const lead = text.slice(0, noun.index);
    const leadWithoutSpace = lead.trimEnd();
    return (
        THE_TAIL.test(lead) ||
        isHeadVerbOrNothing(leadWithoutSpace) ||
        endsWithWholeTrack(leadWithoutSpace, spans, TRACK_OWNER_TAIL) ||
        endsWithWholeTrack(leadWithoutSpace, spans, TRACK_KIND_TAIL)
    );
}

/** Whether the text is empty or one verb that sets a value, as the head's opening word ("set", "change", "make"). */
function isHeadVerbOrNothing(text: string): boolean {
    const word = text.trim();
    return word === '' || (!/\s/u.test(word) && (isGenericDeviceIntent(word) || LEVEL_CARRIER_VERBS.includes(word)));
}

/**
 * Whether the figure follows a "to" or "at" that directly follows the track fader's level noun
 * ("the volume to 75%", "Vocals volume to 75%") or a track named whole ("Vocals to 75%"). A track run
 * after "of" or "on" counts only when what holds that preposition is itself the fader's level noun
 * ("the volume of Vocals to"), so "the volume knob on Vocals to" refuses. A word such as "increase",
 * "ceiling" or "close", or a figure, before "to" or "at" makes the figure something other than a level.
 */
function followsLevelNounOrTrackBeforeToOrAt(
    masked: string,
    figureIndex: number,
    spans: readonly ReferenceSpan[]
): boolean {
    const before = masked.slice(0, figureIndex);
    const tail = TO_OR_AT_TAIL.exec(before);
    if (tail === null) {
        return false;
    }
    const lead = before.slice(0, tail.index);
    if (endsWithTrackLevelNoun(lead, spans)) {
        return true;
    }
    const isRun = endsWithWholeTrack(lead, spans, TRACK_RUN_TAIL);
    const isKindRun = !isRun && endsWithWholeTrack(lead, spans, TRACK_KIND_TAIL);
    const run = (isRun ? TRACK_RUN_TAIL : TRACK_KIND_TAIL).exec(lead);
    if (run === null || (!isRun && !isKindRun)) {
        return false;
    }
    const owner = lead.slice(0, run.index).trimEnd().replace(TRAILING_ARTICLE, '');
    const [, holder] = OWNER_PREPOSITION_TAIL.exec(owner) ?? [];
    if (holder === undefined) {
        // "set the Vocals track to 75%" names the track, not its fader: a track kind noun needs a level noun's holder.
        return isRun;
    }
    return endsWithTrackLevelNoun(holder, spans);
}

/**
 * Every word and phrase that makes a head's figure a distance, a direction or an effect's level rather
 * than a track fader's level.
 */
const RELATIVE_MARKER_PATTERN = new RegExp(
    `${WORD_START}(?:${[
        ...LEVEL_DIRECTION_WORDS,
        ...QUIETER_SCOPE_PHRASES,
        ...LOUDER_SCOPE_PHRASES,
        ...EFFECT_LEVEL_QUALIFIER_WORDS,
    ]
        .map((phrase) => escapeRegExp(phrase).replaceAll(' ', String.raw`\s+`))
        .join('|')})${WORD_END}`,
    'iu'
);

/**
 * Whether the scope's head clause sets a level outright: one percent figure that follows "to" or "at"
 * ("set Vocals volume to 75%", "set the volume to 75% on Vocals"), with no direction word or phrase anywhere ("by", "up", "down", "more", "lower", "turn down"). A head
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
    const spans = getNamedReferenceSpans(head.text, context.tracks);
    // Only "to" or "at" after a level noun or a track states a level outright: a figure after anything
    // else may be an amount to move by.
    if (!followsLevelNounOrTrackBeforeToOrAt(head.masked, figure.index, spans)) {
        return false;
    }
    const figureFirst = new RegExp(
        String.raw`${percent}${FIGURE_OWNER_LEAD}(${PROJECT_REFERENCE_MASK_GLYPH}+)${TRACK_KIND_SUFFIX}`,
        'iu'
    ).exec(head.masked);
    const [, reference] = figureFirst ?? [];
    if (figureFirst !== null && reference !== undefined) {
        const start = figureFirst.index + figureFirst[0].lastIndexOf(reference);
        return isWholeTrack(spans, start, start + reference.length);
    }
    return namesTrackBeforeFigure(head.masked, percent, figure.index, spans);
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
 * Whether the scope's head states its percent figure before any track reference ("set the volume to 75% on
 * Vocals"). No figure binds to a track there until a later clause names one, so a decibel continuation
 * merged into it would leave every call reading the whole scope and could take another track's figure.
 */
function headStatesFigureFirstPercent(scope: ActionPromptScope): boolean {
    const head = readHeadClause(scope).masked;
    const figure = /\d\s*%/u.exec(head);
    return figure !== null && !head.slice(0, figure.index).includes(PROJECT_REFERENCE_MASK_GLYPH);
}

/**
 * Whether the clause continues the level change before it in decibels or in percent onto another track.
 * A percent continuation reads only the scope directly before it, so the caller passes no
 * `percentScope` when a skipped clause between them levelled another fader. A decibel continuation does
 * not merge into a figure-first percent head, which leaves the clause unread so the list is withdrawn;
 * that check reads `previousScope`, the scope the clause would merge into, skipped clause or not.
 */
export function continuesLevelChange(
    clause: PromptClause,
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[],
    scopes: { percentScope: ActionPromptScope | undefined; previousScope: ActionPromptScope | undefined },
    context: ProjectContext
): boolean {
    const { percentScope, previousScope } = scopes;
    const continuesInDecibels =
        isLevelContinuationClause(clause.masked, decibelLevelForms) &&
        (previousScope === undefined || !headStatesFigureFirstPercent(previousScope));
    return continuesInDecibels || isPercentLevelContinuationClause(clause, percentScope, context);
}
