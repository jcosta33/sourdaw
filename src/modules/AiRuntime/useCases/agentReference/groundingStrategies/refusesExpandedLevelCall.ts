import { type ProjectContext } from '../../../models/ProjectContext';

import { DECIBEL_UNIT_PATTERN, type PromptNumber } from './classifyPromptDecibelFigures';
import { escapeRegExp } from './escapeRegExp';
import { findPromptNumbers } from './findPromptNumbers';
import { getNamedReferenceSpans } from './getNamedReferenceSpans';
import { parsePromptNumberValue } from './parsePromptNumberValue';
import { type PromptClause } from './promptScope';
import { CAUSE_OPENER_WORDS } from './reasonOpenerWords';

type ClauseSpan = PromptClause & {
    end: number;
    start: number;
};

/** The tolerance the grounding value rules compare a stated figure to a provider's number by. */
const FIGURE_TOLERANCE = 0.000_001;

const SENTENCE_PERIOD_PATTERN = /(?<!\bapprox)\.(?!\d)/u;
const CAUSE_OPENER_PATTERN = new RegExp(`\\s+(?:${CAUSE_OPENER_WORDS.map(escapeRegExp).join('|')})\\b`, 'iu');
const UPWARD_CUE_PATTERN = /\b(?:louder|higher|up|more|raise|boost|increase|lift|bump)\b/iu;
const DOWNWARD_CUE_PATTERN = /\b(?:lower|quieter|softer|down|less|reduce|cut|decrease|drop)\b/iu;
const RELATIVE_LEVEL_CUE_PATTERN =
    /\b(?:louder|quieter|softer|higher|lower|more|less|up|down|raise|reduce|boost|cut|increase|decrease|turn|bring|pull|push|drop|lift|bump|by)\b/iu;

function readClauseBeforeCause(maskedClause: string): string {
    const trimmed = maskedClause.trim();
    const opener = CAUSE_OPENER_PATTERN.exec(trimmed);
    return opener && opener.index > 0 ? trimmed.slice(0, opener.index) : trimmed;
}

function readAbsolutePercentValue(clauseHead: string, number: PromptNumber): number | null {
    const isPercent = number.raw.endsWith('%') || /^\s*%/u.test(clauseHead.slice(number.end));
    if (!isPercent || /^[+-]/u.test(number.raw)) {
        return null;
    }
    const rawValue = number.raw.endsWith('%') ? number.raw.slice(0, -1) : number.raw;
    return parsePromptNumberValue(rawValue);
}

function readDecibelValue(clauseHead: string, number: PromptNumber): number | null {
    if (number.raw.endsWith('%') || !DECIBEL_UNIT_PATTERN.test(clauseHead.slice(number.end))) {
        return null;
    }
    return parsePromptNumberValue(number.raw);
}

function matchesLinearGain(gain: number, clauseHead: string, number: PromptNumber): boolean {
    if (RELATIVE_LEVEL_CUE_PATTERN.test(clauseHead)) {
        return false;
    }
    const percent = readAbsolutePercentValue(clauseHead, number);
    return percent !== null && Math.abs(gain - percent / 100) < FIGURE_TOLERANCE;
}

function matchesDeltaDb(deltaDb: number, clauseHead: string, number: PromptNumber): boolean {
    const db = readDecibelValue(clauseHead, number);
    if (db === null || deltaDb === 0 || Math.abs(Math.abs(deltaDb) - Math.abs(db)) >= FIGURE_TOLERANCE) {
        return false;
    }
    const hasDownward = DOWNWARD_CUE_PATTERN.test(clauseHead) || db < 0;
    const hasUpward = UPWARD_CUE_PATTERN.test(clauseHead) || number.raw.startsWith('+');
    return deltaDb < 0 ? hasDownward && !hasUpward : hasUpward && !hasDownward;
}

function matchesGainDb(gainDb: number, clauseHead: string, number: PromptNumber): boolean {
    if (RELATIVE_LEVEL_CUE_PATTERN.test(clauseHead) || number.raw.startsWith('+')) {
        return false;
    }
    const db = readDecibelValue(clauseHead, number);
    return db !== null && Math.abs(gainDb - db) < FIGURE_TOLERANCE;
}

function matchesSingleFigure(
    assertedArguments: Readonly<Record<string, unknown>>,
    clauseHead: string,
    number: PromptNumber
): boolean {
    const { gain, deltaDb, gainDb } = assertedArguments;
    if (typeof gain === 'number' && deltaDb === undefined && gainDb === undefined) {
        return matchesLinearGain(gain, clauseHead, number);
    }
    if (typeof deltaDb === 'number' && gain === undefined && gainDb === undefined) {
        return matchesDeltaDb(deltaDb, clauseHead, number);
    }
    if (typeof gainDb === 'number' && gain === undefined && deltaDb === undefined) {
        return matchesGainDb(gainDb, clauseHead, number);
    }
    return false;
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

/**
 * Whether an expanded compiled level call contradicts a later clause naming its own track.
 *
 * When a single scope carries one level figure for a compiled command list, a target absent from
 * that scope cannot borrow the scope's figure if the first later clause naming that target states a
 * relative/directional cue or a different level figure. Bare continuations ("- Drums") and clauses
 * stating the same figure, unit and direction remain admitted. A bulk-selector scope naming no
 * track stops at a sentence period so later unrelated readings do not block it.
 */
export function refusesExpandedLevelCall(input: {
    assertedArguments: Readonly<Record<string, unknown>>;
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    decibelLevelForms: readonly string[];
    prompt: string;
    scope: ClauseSpan;
    targetRules: readonly { argument: string }[];
}): boolean {
    const { assertedArguments, clauses, context, decibelLevelForms, prompt, scope, targetRules } = input;
    if (decibelLevelForms.length === 0) {
        return false;
    }
    const targetArg = targetRules[0]?.argument;
    const targetId = targetArg === undefined ? undefined : assertedArguments[targetArg];
    if (typeof targetId !== 'string') {
        return false;
    }
    const scopeTrackIds = new Set(getNamedReferenceSpans(scope.text, context.tracks).map((span) => span.id));
    if (scopeTrackIds.has(targetId)) {
        return false;
    }
    const targetClause = clauses.find(
        (clause) => clause.start >= scope.end && clauseNamesTrack(clause.text, context.tracks, targetId)
    );
    if (!targetClause) {
        return false;
    }
    if (scopeTrackIds.size === 0 && SENTENCE_PERIOD_PATTERN.test(prompt.slice(scope.end, targetClause.start))) {
        return false;
    }
    return refusesClauseHead(assertedArguments, readClauseBeforeCause(targetClause.masked));
}
