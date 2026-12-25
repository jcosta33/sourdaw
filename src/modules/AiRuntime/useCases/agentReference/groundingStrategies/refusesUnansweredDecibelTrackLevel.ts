import { type ProjectContext } from '../../../models/ProjectContext';
import { OBJECTIVE_METRIC_LABELS } from '../../objectiveMetricProjection';
import { CONTROL_WORDS, KIND_NOUNS, LEVEL_CONTROL_WORDS, TRACK_KIND_NOUNS } from '../protectionObjectForms';
import { protectionSlots } from '../readProtectionSlots';

import { classifyPromptDecibelFigures } from './classifyPromptDecibelFigures';
import { escapeRegExp } from './escapeRegExp';
import { findPromptNumbers } from './findPromptNumbers';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { DEVICE_CONTROL_WORDS } from './levelClauseWords';
import { LEVEL_DESTINATION_NOUNS } from './levelDestinationNouns';
import { namesLevelOutsideActionFader } from './namesLevelOutsideActionFader';
import { type PromptClause } from './promptScope';
import { CAUSE_OPENER_WORDS } from './reasonOpenerWords';
import { splitPhraseWords } from './splitPhraseWords';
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
const LEADING_CAUSE_OPENER_PATTERN = /^\s*(?:because|since|as)\b/iu;
const FREQUENCY_UNIT_PATTERN = /\b(?:k?hz)\b/iu;
const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

const LEVEL_CONTROL_WORD_SET: ReadonlySet<string> = new Set(LEVEL_CONTROL_WORDS);
const METRIC_NAME_WORDS = splitPhraseWords(Object.values(OBJECTIVE_METRIC_LABELS)).filter(
    (word) => !LEVEL_CONTROL_WORD_SET.has(word)
);
const NON_LEVEL_CONTROL_WORDS = Array.from(CONTROL_WORDS).filter((word) => !LEVEL_CONTROL_WORD_SET.has(word));
const NON_TRACK_KIND_NOUNS = Array.from(KIND_NOUNS).filter((word) => !TRACK_KIND_NOUNS.has(word));
const NON_FADER_WORDS: ReadonlySet<string> = new Set([
    ...DEVICE_CONTROL_WORDS,
    ...NON_LEVEL_CONTROL_WORDS,
    ...METRIC_NAME_WORDS,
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

function readClauseHeadRange(maskedClause: string): { start: number; end: number } {
    const leadingWhitespace = maskedClause.length - maskedClause.trimStart().length;
    const trimmed = maskedClause.trim();
    const causeIndex = findTrailingCauseIndex(trimmed);
    const length = causeIndex >= 0 ? causeIndex : trimmed.length;
    return { start: leadingWhitespace, end: leadingWhitespace + length };
}

function readScopeHeadText(scope: ClauseSpan): string {
    const range = readClauseHeadRange(scope.masked);
    return scope.text.slice(0, range.end);
}

function containsNonFaderWord(text: string): boolean {
    const matches = text.toLocaleLowerCase().match(WORD_PATTERN);
    if (matches === null) {
        return false;
    }
    return matches.some((word) => withSingularForm(word).some((form) => NON_FADER_WORDS.has(form)));
}

function hasNonFaderListHeader(maskedClause: string): boolean {
    const colonIndex = maskedClause.indexOf(':');
    if (colonIndex < 0) {
        return false;
    }
    return containsNonFaderWord(maskedClause.slice(0, colonIndex));
}

function gapBetween(prompt: string, left: ClauseSpan, right: ClauseSpan): string {
    return left.end <= right.start ? prompt.slice(left.end, right.start) : prompt.slice(right.end, left.start);
}

function continuesCauseAcrossAnd(prompt: string, previous: ClauseSpan, current: ClauseSpan): boolean {
    const gap = prompt.slice(previous.end, current.start);
    return !SENTENCE_PERIOD_PATTERN.test(gap) && AND_SEPARATOR_PATTERN.test(gap);
}

function continuesNonFaderList(prompt: string, previous: ClauseSpan, current: ClauseSpan): boolean {
    const gap = prompt.slice(previous.end, current.start);
    return !NON_FADER_LIST_BOUNDARY_PATTERN.test(gap);
}

function stepPassState(prompt: string, clause: ClauseSpan, state: ScanState): boolean {
    const previous = state.previousClause;
    const staysInCause = previous !== null && state.inCauseClause && continuesCauseAcrossAnd(prompt, previous, clause);
    const staysInNonFaderList =
        previous !== null && state.inNonFaderList && continuesNonFaderList(prompt, previous, clause);
    state.previousClause = clause;
    state.inCauseClause = staysInCause;
    state.inNonFaderList = staysInNonFaderList;
    return staysInCause || staysInNonFaderList;
}

function isProtectedClause(maskedClause: string): boolean {
    return protectionSlots.startRanges(maskedClause).length > 0 || protectionSlots.read(maskedClause).length > 0;
}

function clauseHasUnansweredDecibelTrack(
    clause: ClauseSpan,
    context: ProjectContext,
    nonMasterTracks: ProjectContext['tracks'],
    answeredTrackIds: ReadonlySet<string>
): boolean {
    if (namesLevelOutsideActionFader('setTrackGain', clause, context) || isProtectedClause(clause.masked)) {
        return false;
    }
    const headRange = readClauseHeadRange(clause.masked);
    const clauseHead = clause.masked.slice(headRange.start, headRange.end);
    if (classifyPromptDecibelFigures(clauseHead, findPromptNumbers(clauseHead)).length === 0) {
        return false;
    }
    if (FREQUENCY_UNIT_PATTERN.test(clauseHead) || containsNonFaderWord(clauseHead)) {
        return false;
    }
    const clauseHeadText = clause.text.slice(headRange.start, headRange.end);
    return getNamedReferenceSpans(clauseHeadText, nonMasterTracks).some((span) => !answeredTrackIds.has(span.id));
}

function scanClausePass(input: {
    answeredTrackIds: ReadonlySet<string>;
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    nonMasterTracks: ProjectContext['tracks'];
    prompt: string;
    scope: ClauseSpan;
    scopeIsBulk: boolean;
    state: ScanState;
}): boolean {
    const { answeredTrackIds, clauses, context, nonMasterTracks, prompt, scope, scopeIsBulk, state } = input;
    for (const clause of clauses) {
        if (scopeIsBulk && SENTENCE_PERIOD_PATTERN.test(gapBetween(prompt, scope, clause))) {
            state.previousClause = clause;
            state.inCauseClause = false;
            state.inNonFaderList = false;
            continue;
        }
        if (stepPassState(prompt, clause, state)) {
            continue;
        }
        if (LEADING_CAUSE_OPENER_PATTERN.test(clause.masked)) {
            state.inCauseClause = true;
            continue;
        }
        if (hasNonFaderListHeader(clause.masked)) {
            state.inNonFaderList = true;
            continue;
        }
        if (clauseHasUnansweredDecibelTrack(clause, context, nonMasterTracks, answeredTrackIds)) {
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
    const scopeTrackIds = new Set(
        getNamedReferenceSpans(readScopeHeadText(scope), context.tracks).map((span) => span.id)
    );
    const scopeIsBulk = scopeTrackIds.size === 0;
    const preScopeClauses = clauses.filter((clause) => clause.end <= scope.start);
    const preState: ScanState = { inCauseClause: false, inNonFaderList: false, previousClause: null };
    if (
        scanClausePass({
            answeredTrackIds,
            clauses: preScopeClauses,
            context,
            nonMasterTracks,
            prompt,
            scope,
            scopeIsBulk,
            state: preState,
        })
    ) {
        return true;
    }
    const postScopeClauses = clauses.filter((clause) => clause.start >= scope.end);
    const postState: ScanState = {
        inCauseClause: hasTrailingCause(scope.masked),
        inNonFaderList: hasNonFaderListHeader(scope.masked),
        previousClause: scope,
    };
    return scanClausePass({
        answeredTrackIds,
        clauses: postScopeClauses,
        context,
        nonMasterTracks,
        prompt,
        scope,
        scopeIsBulk,
        state: postState,
    });
}
