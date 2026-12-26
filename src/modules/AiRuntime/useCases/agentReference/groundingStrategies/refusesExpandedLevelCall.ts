import { type ProjectContext } from '../../../models/ProjectContext';
import { escapeRegExp } from '../../../transformers/escapeRegExp';

import { DECIBEL_UNIT_PATTERN, type PromptNumber } from './classifyPromptDecibelFigures';
import { findPromptNumbers } from './findPromptNumbers';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { parsePromptNumberValue } from './parsePromptNumberValue';
import { type PromptClause } from './promptScope';
import { readFigureChange, type FigureChange } from './readFigureChange';
import { CAUSE_OPENER_WORDS } from './reasonOpenerWords';

type ClauseSpan = PromptClause & {
    end: number;
    start: number;
};

type LevelArgument =
    { kind: 'linear'; value: number } | { kind: 'relative-db'; value: number } | { kind: 'absolute-db'; value: number };

type ScanState = {
    inCauseClause: boolean;
    matchedClauseEnd: number | null;
    previousClause: ClauseSpan | null;
};

/** The tolerance the grounding value rules compare a stated figure to a provider's number by. */
const FIGURE_TOLERANCE = 0.000_001;

const LINEAR_LEVEL_KEYS = ['gain', 'level', 'volume', 'value'] as const;
const ABSOLUTE_DB_KEYS = ['gainDb', 'levelDb', 'volumeDb', 'valueDb'] as const;

const SENTENCE_PERIOD_PATTERN = /(?<!\bapprox)\.(?!\d)/u;
const CAUSE_OPENER_PATTERN = new RegExp(`\\s+(?:${CAUSE_OPENER_WORDS.map(escapeRegExp).join('|')})\\b`, 'iu');
const AND_SEPARATOR_PATTERN = /^\s*and\s*$/iu;
const UPWARD_CUE_PATTERN = /\b(?:louder|higher|hotter|up|more|raise|boost|increase|lift|bump)\b/iu;
const DOWNWARD_CUE_PATTERN = /\b(?:lower|quieter|softer|down|less|reduce|cut|decrease|drop|attenuate|dip|duck)\b/iu;
const RELATIVE_LEVEL_CUE_PATTERN =
    /\b(?:louder|quieter|softer|higher|hotter|lower|more|less|up|down|raise|reduce|boost|cut|increase|decrease|turn|bring|pull|push|drop|lift|bump|attenuate|dip|duck|by)\b/iu;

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

function readClauseBeforeCause(maskedClause: string): string {
    const trimmed = maskedClause.trim();
    const causeIndex = findTrailingCauseIndex(trimmed);
    return causeIndex >= 0 ? trimmed.slice(0, causeIndex) : trimmed;
}

function readScopeHeadText(scope: ClauseSpan): string {
    const leadingWhitespace = scope.masked.length - scope.masked.trimStart().length;
    const causeIndex = findTrailingCauseIndex(scope.masked.trim());
    if (causeIndex < 0) {
        return scope.text;
    }
    return scope.text.slice(0, leadingWhitespace + causeIndex);
}

function readAbsolutePercentValue(clauseHead: string, number: PromptNumber): number | null {
    const isPercent = number.raw.endsWith('%') || /^\s*%/u.test(clauseHead.slice(number.end));
    if (!isPercent || /^[+-]/u.test(number.raw)) {
        return null;
    }
    const rawValue = number.raw.endsWith('%') ? number.raw.slice(0, -1) : number.raw;
    return parsePromptNumberValue(rawValue);
}

function readDecibelReading(clauseHead: string, number: PromptNumber): { db: number; change: FigureChange } | null {
    if (number.raw.endsWith('%')) {
        return null;
    }
    const unitMatch = DECIBEL_UNIT_PATTERN.exec(clauseHead.slice(number.end));
    if (!unitMatch) {
        return null;
    }
    const db = parsePromptNumberValue(number.raw);
    if (db === null) {
        return null;
    }
    return { db, change: readFigureChange(clauseHead, number, number.end + unitMatch[0].length) };
}

function matchesLinearGain(gain: number, clauseHead: string, number: PromptNumber): boolean {
    if (RELATIVE_LEVEL_CUE_PATTERN.test(clauseHead)) {
        return false;
    }
    const percent = readAbsolutePercentValue(clauseHead, number);
    return percent !== null && Math.abs(gain - percent / 100) < FIGURE_TOLERANCE;
}

function hasMatchingDeltaDirection(deltaDb: number, clauseHead: string, raw: string, db: number): boolean {
    const hasDownward = DOWNWARD_CUE_PATTERN.test(clauseHead) || db < 0;
    const hasUpward = UPWARD_CUE_PATTERN.test(clauseHead) || raw.startsWith('+');
    return deltaDb < 0 ? hasDownward && !hasUpward : hasUpward && !hasDownward;
}

function matchesDeltaDb(deltaDb: number, clauseHead: string, number: PromptNumber): boolean {
    const parsed = readDecibelReading(clauseHead, number);
    if (parsed === null || parsed.change.reading === 'absolute' || parsed.change.reading === 'source') {
        return false;
    }
    if (deltaDb === 0 || Math.abs(Math.abs(deltaDb) - Math.abs(parsed.db)) >= FIGURE_TOLERANCE) {
        return false;
    }
    return hasMatchingDeltaDirection(deltaDb, clauseHead, number.raw, parsed.db);
}

function matchesGainDb(gainDb: number, clauseHead: string, number: PromptNumber): boolean {
    if (RELATIVE_LEVEL_CUE_PATTERN.test(clauseHead) || number.raw.startsWith('+')) {
        return false;
    }
    const parsed = readDecibelReading(clauseHead, number);
    return parsed !== null && Math.abs(gainDb - parsed.db) < FIGURE_TOLERANCE;
}

function readSingleNumericKey(
    assertedArguments: Readonly<Record<string, unknown>>,
    keys: readonly string[]
): number | null {
    const present = keys.filter((key) => assertedArguments[key] !== undefined);
    const [key] = present;
    if (present.length !== 1 || key === undefined) {
        return null;
    }
    const value = assertedArguments[key];
    return typeof value === 'number' ? value : null;
}

function readLevelArgument(assertedArguments: Readonly<Record<string, unknown>>): LevelArgument | null {
    const definedCount =
        LINEAR_LEVEL_KEYS.filter((key) => assertedArguments[key] !== undefined).length +
        ABSOLUTE_DB_KEYS.filter((key) => assertedArguments[key] !== undefined).length +
        Number(assertedArguments.deltaDb !== undefined);
    if (definedCount !== 1) {
        return null;
    }
    const linear = readSingleNumericKey(assertedArguments, LINEAR_LEVEL_KEYS);
    if (linear !== null) {
        return { kind: 'linear', value: linear };
    }
    const absoluteDb = readSingleNumericKey(assertedArguments, ABSOLUTE_DB_KEYS);
    if (absoluteDb !== null) {
        return { kind: 'absolute-db', value: absoluteDb };
    }
    if (typeof assertedArguments.deltaDb === 'number') {
        return { kind: 'relative-db', value: assertedArguments.deltaDb };
    }
    return null;
}

function matchesSingleFigure(
    assertedArguments: Readonly<Record<string, unknown>>,
    clauseHead: string,
    number: PromptNumber
): boolean {
    const level = readLevelArgument(assertedArguments);
    if (level === null) {
        return false;
    }
    if (level.kind === 'linear') {
        return matchesLinearGain(level.value, clauseHead, number);
    }
    if (level.kind === 'relative-db') {
        return matchesDeltaDb(level.value, clauseHead, number);
    }
    return matchesGainDb(level.value, clauseHead, number);
}

function clauseNamesTrack(clauseText: string, tracks: ProjectContext['tracks'], targetId: string): boolean {
    return getNamedReferenceSpans(clauseText, tracks).some((span) => span.id === targetId);
}

function refusesClauseHead(assertedArguments: Readonly<Record<string, unknown>>, clauseHead: string): boolean {
    const numbers = findPromptNumbers(clauseHead);
    const [firstNumber] = numbers;
    if (firstNumber === undefined) {
        return RELATIVE_LEVEL_CUE_PATTERN.test(clauseHead);
    }
    if (numbers.length !== 1) {
        return true;
    }
    return !matchesSingleFigure(assertedArguments, clauseHead, firstNumber);
}

function getUnscopedTargetIds(
    assertedArguments: Readonly<Record<string, unknown>>,
    targetRules: readonly { argument: string }[],
    knownTrackIds: ReadonlySet<string>,
    scopeTrackIds: ReadonlySet<string>
): string[] {
    const ids = new Set<string>();
    for (const rule of targetRules) {
        const id = assertedArguments[rule.argument];
        if (typeof id === 'string' && knownTrackIds.has(id) && !scopeTrackIds.has(id)) {
            ids.add(id);
        }
    }
    return [...ids];
}

function gapBetween(prompt: string, left: ClauseSpan, right: ClauseSpan): string {
    return left.end <= right.start ? prompt.slice(left.end, right.start) : prompt.slice(right.end, left.start);
}

function continuesCauseAcrossAnd(prompt: string, previous: ClauseSpan, current: ClauseSpan): boolean {
    const gap = prompt.slice(previous.end, current.start);
    return !SENTENCE_PERIOD_PATTERN.test(gap) && AND_SEPARATOR_PATTERN.test(gap);
}

function isAcrossMatchedSentence(prompt: string, matchedClauseEnd: number | null, clauseStart: number): boolean {
    return matchedClauseEnd !== null && SENTENCE_PERIOD_PATTERN.test(prompt.slice(matchedClauseEnd, clauseStart));
}

function stepCauseState(prompt: string, clause: ClauseSpan, state: ScanState): boolean {
    const staysInCause =
        state.previousClause !== null &&
        state.inCauseClause &&
        continuesCauseAcrossAnd(prompt, state.previousClause, clause);
    state.previousClause = clause;
    state.inCauseClause = staysInCause;
    return staysInCause;
}

function evaluateClauseForTarget(input: {
    assertedArguments: Readonly<Record<string, unknown>>;
    clause: ClauseSpan;
    context: ProjectContext;
    prompt: string;
    state: ScanState;
    targetId: string;
    trackMatchedSentence: boolean;
}): boolean {
    const { assertedArguments, clause, context, prompt, state, targetId, trackMatchedSentence } = input;
    if (
        !clauseNamesTrack(clause.text, context.tracks, targetId) ||
        (trackMatchedSentence && isAcrossMatchedSentence(prompt, state.matchedClauseEnd, clause.start))
    ) {
        return false;
    }
    const clauseHead = readClauseBeforeCause(clause.masked);
    if (refusesClauseHead(assertedArguments, clauseHead)) {
        return true;
    }
    if (trackMatchedSentence && findPromptNumbers(clauseHead).length === 1) {
        state.matchedClauseEnd = clause.end;
    }
    return false;
}

function scanClausePass(input: {
    assertedArguments: Readonly<Record<string, unknown>>;
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    prompt: string;
    scope: ClauseSpan;
    scopeIsBulk: boolean;
    state: ScanState;
    targetId: string;
    trackMatchedSentence: boolean;
}): boolean {
    const { assertedArguments, clauses, context, prompt, scope, scopeIsBulk, state, targetId, trackMatchedSentence } =
        input;
    for (const clause of clauses) {
        if (scopeIsBulk && SENTENCE_PERIOD_PATTERN.test(gapBetween(prompt, scope, clause))) {
            state.previousClause = clause;
            state.inCauseClause = false;
            continue;
        }
        if (stepCauseState(prompt, clause, state)) {
            continue;
        }
        if (
            evaluateClauseForTarget({
                assertedArguments,
                clause,
                context,
                prompt,
                state,
                targetId,
                trackMatchedSentence,
            })
        ) {
            return true;
        }
        if (hasTrailingCause(clause.masked)) {
            state.inCauseClause = true;
        }
    }
    return false;
}

function refusesTarget(input: {
    assertedArguments: Readonly<Record<string, unknown>>;
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    prompt: string;
    scope: ClauseSpan;
    scopeIsBulk: boolean;
    targetId: string;
}): boolean {
    const { assertedArguments, clauses, context, prompt, scope, scopeIsBulk, targetId } = input;
    const preScopeClauses = clauses.filter((clause) => clause.end <= scope.start);
    const preState: ScanState = { inCauseClause: false, matchedClauseEnd: null, previousClause: null };
    if (
        scanClausePass({
            assertedArguments,
            clauses: preScopeClauses,
            context,
            prompt,
            scope,
            scopeIsBulk,
            state: preState,
            targetId,
            trackMatchedSentence: false,
        })
    ) {
        return true;
    }
    const postScopeClauses = clauses.filter((clause) => clause.start >= scope.end);
    const postState: ScanState = {
        inCauseClause: hasTrailingCause(scope.masked),
        matchedClauseEnd: null,
        previousClause: scope,
    };
    return scanClausePass({
        assertedArguments,
        clauses: postScopeClauses,
        context,
        prompt,
        scope,
        scopeIsBulk,
        state: postState,
        targetId,
        trackMatchedSentence: true,
    });
}

/**
 * Whether an expanded compiled level call contradicts a non-scope clause naming any of its
 * track or bus targets on either side of the scope.
 *
 * Bare continuations ("- Drums") and clauses stating the same figure, unit and direction remain
 * admitted. Clauses joined by `and` inside an active trailing cause clause are skipped, and a
 * matched non-bulk clause protects later sentences from unrelated readings. A bulk-selector scope
 * naming no track stops at a sentence period on both sides of the scope.
 */
export function refusesExpandedLevelCall(input: {
    assertedArguments: Readonly<Record<string, unknown>>;
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    prompt: string;
    scope: ClauseSpan;
    targetRules: readonly { argument: string }[];
}): boolean {
    const { assertedArguments, clauses, context, decibelLevelForms, prompt, scope, targetRules } = input;
    if (decibelLevelForms.length === 0) {
        return false;
    }
    const knownTrackIds = new Set(context.tracks.map((track) => track.id));
    const scopeTrackIds = new Set(
        getNamedReferenceSpans(readScopeHeadText(scope), context.tracks).map((span) => span.id)
    );
    const unscopedTargetIds = getUnscopedTargetIds(assertedArguments, targetRules, knownTrackIds, scopeTrackIds);
    const scopeIsBulk = scopeTrackIds.size === 0;
    return unscopedTargetIds.some((targetId) =>
        refusesTarget({ assertedArguments, clauses, context, prompt, scope, scopeIsBulk, targetId })
    );
}
