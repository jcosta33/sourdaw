import { type ProjectContext } from '../../../models/ProjectContext';
import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { OBJECTIVE_METRIC_LABELS } from '../../objectiveMetricProjection';
import { CONTROL_WORDS, KIND_NOUNS, LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';
import { protectionSlots, type Range } from '../readProtectionSlots';

import { DECIBEL_UNIT_PATTERN } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { DEVICE_CONTROL_WORDS, EFFECT_LEVEL_QUALIFIER_WORDS } from './levelClauseWords';
import { LEVEL_DESTINATION_NOUNS } from './levelDestinationNouns';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { namesLevelOutsideActionFader } from './namesLevelOutsideActionFader';
import { normalizePromptText } from './normalizePromptText';
import { type PromptClause } from './promptScope';
import { readFigureChange } from './readFigureChange';
import { CAUSE_OPENER_WORDS } from './reasonOpenerWords';
import { withSingularForm } from './withSingularForm';

type ClauseSpan = PromptClause & {
    end: number;
    start: number;
};

type ScanState = {
    inCauseClause: boolean;
    inNonFaderList: boolean;
    previousClause: ClauseSpan | null;
};

const SENTENCE_PERIOD_PATTERN = /(?<!\bapprox)\.(?!\d)/u;
const NON_FADER_LIST_BOUNDARY_PATTERN = /[;\n]|(?<!\bapprox)\.(?!\d)|\bthen\b/iu;
const AND_SEPARATOR_PATTERN = /^\s*and\s*$/iu;
const CAUSE_OPENER_PATTERN = new RegExp(`\\s+(?:${CAUSE_OPENER_WORDS.map(escapeRegExp).join('|')})\\b`, 'iu');
const LEADING_CAUSE_OPENER_PATTERN = new RegExp(`^\\s*(?:${CAUSE_OPENER_WORDS.map(escapeRegExp).join('|')})\\b`, 'iu');
const HISTORICAL_LIST_HEADER_PATTERN = /^\s*before\s+this\s*$/iu;
const FREQUENCY_UNIT_PATTERN = /\b(?:k?hz)\b/iu;
const IMPERATIVE_LEVEL_VERBS =
    'set|turn|lower|raise|cut|boost|bring|pull|push|drop|lift|bump|reduce|increase|decrease|adjust|put|move|dip|duck|attenuate|nudge';
const LEADING_IMPERATIVE_PATTERN = new RegExp(
    `^\\s*(?:(?:now|please|then|also|just)\\s+)*(?:${IMPERATIVE_LEVEL_VERBS})\\b`,
    'iu'
);
const TARGET_PREFIX = '(?:(?:down|up|the|my|our|your|this|that|track|channel|bus)\\s+)*';
const TARGET_NOUN_PREFIX = '(?:(?:the|my|our|your|this|that|track|channel|bus)\\s+)*';
const LEVEL_NOUN_TARGET = `(?:(?:volume|gain|fader|level)\\s+(?:on|of|for)\\s+${TARGET_NOUN_PREFIX})`;
const VALUE_FIRST_TARGET = `(?:[+-]?\\d+(?:\\.\\d+)?\\s*d\\s?b\\s+(?:on|to|from|for)\\s+${TARGET_NOUN_PREFIX})`;
const MID_CLAUSE_IMPERATIVE_TARGET_PATTERN = new RegExp(
    `\\b(?:${IMPERATIVE_LEVEL_VERBS})\\s+${TARGET_PREFIX}(?:${LEVEL_NOUN_TARGET}|${VALUE_FIRST_TARGET})?${PROJECT_REFERENCE_MASK_GLYPH}`,
    'giu'
);
const PASSIVE_OR_DETERMINER_BEFORE_PATTERN =
    /\b(?:is|was|were|be|been|being|got|get|has|have|had|sits|stays|a|an|the)\s+$/iu;
const EMBEDDED_WHILE_ACTION_PATTERN =
    /\bwhile\s+(?:adjusting|turning|setting|lowering|raising|cutting|boosting|bringing|pulling|pushing|dropping|lifting|bumping|reducing|increasing|decreasing|putting|moving|dipping|ducking|attenuating|nudging)\b/iu;
const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

const LEVEL_CONTROL_WORD_SET: ReadonlySet<string> = new Set(LEVEL_CONTROL_WORDS);
const SINGLE_WORD_METRIC_NOUNS = ['peak', 'loudness', 'crest', 'lufs', 'rms', 'dbtp'] as const;
const OBJECTIVE_METRIC_PHRASES = Array.from(
    new Set(
        Object.values(OBJECTIVE_METRIC_LABELS).flatMap((label) => {
            const phrase = normalizePromptText(label);
            const corePhrase = phrase.replace(/^(?:estimated|maximum)\s+/u, '');
            return [phrase, corePhrase].filter((entry) => entry.includes(' '));
        })
    )
);
const NON_LEVEL_CONTROL_WORDS = Array.from(CONTROL_WORDS).filter((word) => !LEVEL_CONTROL_WORD_SET.has(word));
const NON_TRACK_KIND_NOUNS = Array.from(KIND_NOUNS).filter((word) => !TRACK_KIND_NOUNS.has(word));
const NON_FADER_WORDS: ReadonlySet<string> = new Set([
    ...DEVICE_CONTROL_WORDS,
    ...EFFECT_LEVEL_QUALIFIER_WORDS,
    ...NON_LEVEL_CONTROL_WORDS,
    ...SINGLE_WORD_METRIC_NOUNS,
    ...LEVEL_DESTINATION_NOUNS,
    ...NON_TRACK_KIND_NOUNS,
]);

function findTrailingCauseIndex(trimmedClause: string): number {
    const opener = CAUSE_OPENER_PATTERN.exec(trimmedClause);
    if (!opener || opener.index === 0) {
        return -1;
    }
    return findPromptNumbers(trimmedClause.slice(0, opener.index)).length > 0 ? opener.index : -1;
}

function hasTrailingCause(maskedClause: string): boolean {
    return findTrailingCauseIndex(maskedClause.trim()) >= 0;
}

function readClauseHeadRange(maskedClause: string): Range {
    const leadingWhitespace = maskedClause.length - maskedClause.trimStart().length;
    const trimmed = maskedClause.trim();
    const causeIndex = findTrailingCauseIndex(trimmed);
    const length = causeIndex >= 0 ? causeIndex : trimmed.length;
    return { start: leadingWhitespace, end: leadingWhitespace + length };
}

function maskTrackSpans(clause: ClauseSpan, tracks: ProjectContext['tracks']): string {
    const spans = getNamedReferenceSpans(clause.text, tracks).toSorted((left, right) => left.start - right.start);
    if (spans.length === 0) {
        return clause.masked;
    }
    let result = '';
    let cursor = 0;
    for (const span of spans) {
        if (span.start < cursor) {
            continue;
        }
        result += clause.masked.slice(cursor, span.start);
        result += PROJECT_REFERENCE_MASK_GLYPH.repeat(span.end - span.start);
        cursor = span.end;
    }
    return result + clause.masked.slice(cursor);
}

function startsWithImperativeAction(glyphText: string): boolean {
    return protectionSlots.startsInstruction(glyphText) || LEADING_IMPERATIVE_PATTERN.test(glyphText);
}

function findFirstMidClauseImperativeIndex(glyphText: string, fromIndex: number): number {
    const slice = glyphText.slice(fromIndex);
    for (const match of slice.matchAll(MID_CLAUSE_IMPERATIVE_TARGET_PATTERN)) {
        const absoluteIndex = fromIndex + match.index;
        if (!PASSIVE_OR_DETERMINER_BEFORE_PATTERN.test(glyphText.slice(0, absoluteIndex))) {
            return absoluteIndex;
        }
    }
    return -1;
}

function containsNonFaderWord(glyphText: string): boolean {
    const sanitizedText = glyphText.replaceAll(/\bwhile\s+setting\b/giu, ' ');
    const normalized = normalizePromptText(sanitizedText);
    if (OBJECTIVE_METRIC_PHRASES.some((phrase) => ` ${normalized} `.includes(` ${phrase} `))) {
        return true;
    }
    const matches = sanitizedText.toLocaleLowerCase().match(WORD_PATTERN);
    if (matches === null) {
        return false;
    }
    return matches.some((word) => withSingularForm(word).some((form) => NON_FADER_WORDS.has(form)));
}

function hasNonFaderListHeader(glyphClause: string): boolean {
    const colonIndex = glyphClause.indexOf(':');
    if (colonIndex < 0) {
        return false;
    }
    if (startsWithImperativeAction(glyphClause.slice(colonIndex + 1))) {
        return false;
    }
    const header = glyphClause.slice(0, colonIndex);
    return HISTORICAL_LIST_HEADER_PATTERN.test(header) || containsNonFaderWord(header);
}

function overlapsRange(left: Range, right: Range): boolean {
    return left.start < right.end && left.end > right.start;
}

function truncateProtectedRange(range: Range, glyphClause: string): Range {
    const content = glyphClause.slice(range.start, range.end);
    let end = range.end;
    const whileMatch = EMBEDDED_WHILE_ACTION_PATTERN.exec(content);
    if (whileMatch && whileMatch.index > 0) {
        end = Math.min(end, range.start + whileMatch.index);
    }
    const imperativeIndex = findFirstMidClauseImperativeIndex(glyphClause.slice(0, end), range.start + 1);
    if (imperativeIndex > range.start) {
        end = Math.min(end, imperativeIndex);
    }
    return { start: range.start, end };
}

function readProtectedRanges(maskedClause: string, glyphClause: string): Range[] {
    const rawRanges = protectionSlots.read(maskedClause).map((slot) => slot.clause);
    for (const startRange of protectionSlots.startRanges(maskedClause)) {
        const isCovered = rawRanges.some((range) => startRange.start >= range.start && startRange.end <= range.end);
        if (!isCovered) {
            rawRanges.push({ start: startRange.start, end: maskedClause.length });
        }
    }
    return rawRanges.map((range) => truncateProtectedRange(range, glyphClause));
}

function hasNonSourceDecibelFigure(clauseHead: string): boolean {
    for (const number of findPromptNumbers(clauseHead)) {
        if (number.raw.endsWith('%')) {
            continue;
        }
        const unitMatch = DECIBEL_UNIT_PATTERN.exec(clauseHead.slice(number.end));
        if (!unitMatch) {
            continue;
        }
        const unitEnd = number.end + unitMatch[0].length;
        if (readFigureChange(clauseHead, number, unitEnd).reading !== 'source') {
            return true;
        }
    }
    return false;
}

function continuesCauseAcrossAnd(
    prompt: string,
    previous: ClauseSpan,
    current: ClauseSpan,
    glyphCurrent: string
): boolean {
    const gap = prompt.slice(previous.end, current.start);
    return (
        !SENTENCE_PERIOD_PATTERN.test(gap) &&
        AND_SEPARATOR_PATTERN.test(gap) &&
        !startsWithImperativeAction(glyphCurrent)
    );
}

function continuesNonFaderList(
    prompt: string,
    previous: ClauseSpan,
    current: ClauseSpan,
    glyphCurrent: string
): boolean {
    const gap = prompt.slice(previous.end, current.start);
    return !NON_FADER_LIST_BOUNDARY_PATTERN.test(gap) && !startsWithImperativeAction(glyphCurrent);
}

function stepPassState(prompt: string, clause: ClauseSpan, glyphClause: string, state: ScanState): boolean {
    const previous = state.previousClause;
    const staysInCause =
        previous !== null && state.inCauseClause && continuesCauseAcrossAnd(prompt, previous, clause, glyphClause);
    const staysInNonFaderList =
        previous !== null && state.inNonFaderList && continuesNonFaderList(prompt, previous, clause, glyphClause);
    state.previousClause = clause;
    state.inCauseClause = staysInCause;
    state.inNonFaderList = staysInNonFaderList;
    return staysInCause || staysInNonFaderList;
}

function readEvaluatedStart(glyphClause: string): number {
    const colonIndex = glyphClause.indexOf(':');
    if (colonIndex >= 0 && startsWithImperativeAction(glyphClause.slice(colonIndex + 1))) {
        return colonIndex + 1;
    }
    return 0;
}

function clauseHasUnansweredDecibelTrack(input: {
    answeredTrackIds: ReadonlySet<string>;
    glyphClause: string;
    clause: ClauseSpan;
    context: ProjectContext;
    nonMasterTracks: ProjectContext['tracks'];
}): boolean {
    const { answeredTrackIds, glyphClause, clause, context, nonMasterTracks } = input;
    if (namesLevelOutsideActionFader('setTrackGain', clause, context)) {
        return false;
    }
    const evaluatedStart = readEvaluatedStart(glyphClause);
    const localHeadRange = readClauseHeadRange(clause.masked.slice(evaluatedStart));
    const headRange: Range = {
        start: evaluatedStart + localHeadRange.start,
        end: evaluatedStart + localHeadRange.end,
    };
    const clauseHead = clause.masked.slice(headRange.start, headRange.end);
    const glyphHead = glyphClause.slice(headRange.start, headRange.end);
    if (
        !hasNonSourceDecibelFigure(clauseHead) ||
        FREQUENCY_UNIT_PATTERN.test(glyphHead) ||
        containsNonFaderWord(glyphHead)
    ) {
        return false;
    }
    const protectedRanges = readProtectedRanges(clause.masked, glyphClause);
    const clauseHeadText = clause.text.slice(headRange.start, headRange.end);
    return getNamedReferenceSpans(clauseHeadText, nonMasterTracks).some((span) => {
        if (answeredTrackIds.has(span.id)) {
            return false;
        }
        const absoluteSpan: Range = { start: headRange.start + span.start, end: headRange.start + span.end };
        return !protectedRanges.some((range) => overlapsRange(absoluteSpan, range));
    });
}

function scanClausePass(input: {
    answeredTrackIds: ReadonlySet<string>;
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    nonMasterTracks: ProjectContext['tracks'];
    prompt: string;
    state: ScanState;
}): boolean {
    const { answeredTrackIds, clauses, context, nonMasterTracks, prompt, state } = input;
    for (const clause of clauses) {
        const glyphClause = maskTrackSpans(clause, nonMasterTracks);
        if (stepPassState(prompt, clause, glyphClause, state)) {
            continue;
        }
        if (LEADING_CAUSE_OPENER_PATTERN.test(clause.masked) && findFirstMidClauseImperativeIndex(glyphClause, 0) < 0) {
            state.inCauseClause = true;
            continue;
        }
        if (hasNonFaderListHeader(glyphClause)) {
            state.inNonFaderList = true;
            continue;
        }
        if (clauseHasUnansweredDecibelTrack({ answeredTrackIds, glyphClause, clause, context, nonMasterTracks })) {
            return true;
        }
        if (hasTrailingCause(clause.masked)) {
            state.inCauseClause = true;
        }
    }
    return false;
}

/**
 * Whether a single-scope `setTrackGain` command-list expansion leaves a non-master track's decibel
 * level clause outside the selected scope unanswered by every call in the batch.
 */
export function refusesUnansweredDecibelTrackLevel(input: {
    actionName: string;
    calls: readonly Readonly<Record<string, unknown>>[];
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    prompt: string;
    scope: ClauseSpan;
    targetRules: readonly { argument: string }[];
}): boolean {
    const { actionName, calls, clauses, context, decibelLevelForms, prompt, scope, targetRules } = input;
    if (actionName !== 'setTrackGain' || decibelLevelForms.length === 0) {
        return false;
    }
    const targetArgument = targetRules[0]?.argument ?? 'trackId';
    const answeredTrackIds = new Set(
        calls.map((call) => call[targetArgument]).filter((value): value is string => typeof value === 'string')
    );
    const nonMasterTracks = context.tracks.filter((track) => track.kind !== 'master');
    const preScopeClauses = clauses.filter((clause) => clause.end <= scope.start);
    const preState: ScanState = { inCauseClause: false, inNonFaderList: false, previousClause: null };
    if (
        scanClausePass({
            answeredTrackIds,
            clauses: preScopeClauses,
            context,
            nonMasterTracks,
            prompt,
            state: preState,
        })
    ) {
        return true;
    }
    const postScopeClauses = clauses.filter((clause) => clause.start >= scope.end);
    const postState: ScanState = {
        inCauseClause: hasTrailingCause(scope.masked),
        inNonFaderList: hasNonFaderListHeader(maskTrackSpans(scope, nonMasterTracks)),
        previousClause: scope,
    };
    return scanClausePass({
        answeredTrackIds,
        clauses: postScopeClauses,
        context,
        nonMasterTracks,
        prompt,
        state: postState,
    });
}
