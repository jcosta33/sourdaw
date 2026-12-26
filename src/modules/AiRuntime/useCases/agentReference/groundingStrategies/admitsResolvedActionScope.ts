import { type ProjectContext } from '../../../models/ProjectContext';

import { answersCoordinatedTargets } from './answersCoordinatedTargets';
import { canonicalJson } from './canonicalJson';
import { type ActionPromptScope, type PromptClause } from './promptScope';
import { refusesExpandedLevelCall } from './refusesExpandedLevelCall';
import { refusesUnansweredDecibelTrackLevel } from './refusesUnansweredDecibelTrackLevel';

type ClauseSpan = PromptClause & {
    end: number;
    start: number;
};

/** The tolerance the grounding value rules compare level numbers by. */
const FIGURE_TOLERANCE = 0.000_001;

const LEVEL_ARGUMENT_KEYS = [
    'gain',
    'level',
    'volume',
    'value',
    'gainDb',
    'levelDb',
    'volumeDb',
    'valueDb',
    'deltaDb',
] as const;

function levelValuesMatch(first: unknown, second: unknown): boolean {
    if (typeof first === 'number' && typeof second === 'number' && Number.isFinite(first) && Number.isFinite(second)) {
        return Math.abs(first - second) < FIGURE_TOLERANCE;
    }
    return canonicalJson(first) === canonicalJson(second);
}

function callsShareLevelArguments(calls: readonly Readonly<Record<string, unknown>>[]): boolean {
    const [firstCall, ...rest] = calls;
    if (firstCall === undefined || rest.length === 0) {
        return true;
    }
    const definedKeys = LEVEL_ARGUMENT_KEYS.filter((key) => firstCall[key] !== undefined);
    return rest.every((call) => {
        const callKeys = LEVEL_ARGUMENT_KEYS.filter((key) => call[key] !== undefined);
        if (callKeys.length !== definedKeys.length) {
            return false;
        }
        return definedKeys.every(
            (key, index) => callKeys[index] === key && levelValuesMatch(firstCall[key], call[key])
        );
    });
}

/**
 * Whether the selected action scope may ground the current call: coordinated target lists must
 * answer exactly their members, and a single scope expanded onto a compiled command list cannot
 * carry conflicting level values across its calls or borrow its figure for a track whose own clause
 * states another change.
 */
export function admitsResolvedActionScope(input: {
    actionName: string;
    appliesOneScopeToExpansion: boolean;
    assertedArguments: Readonly<Record<string, unknown>>;
    calls: readonly Readonly<Record<string, unknown>>[];
    clauses: readonly ClauseSpan[];
    context: ProjectContext;
    decibelLevelForms: readonly ('absolute-decibel' | 'relative-decibel')[];
    prompt: string;
    scopes: readonly ActionPromptScope[];
    selectedScope: ActionPromptScope & { start: number; end: number };
    targetRules: readonly { argument: string }[];
}): boolean {
    if (
        !answersCoordinatedTargets({
            selectedScope: input.selectedScope,
            scopes: input.scopes,
            calls: input.calls,
            targetRules: input.targetRules,
            appliesOneScopeToExpansion: input.appliesOneScopeToExpansion,
        })
    ) {
        return false;
    }
    if (!input.appliesOneScopeToExpansion) {
        return true;
    }
    const isMergedContinuation =
        (input.selectedScope.continuationStarts?.length ?? 0) > 0 &&
        input.selectedScope.referenceSlots === input.calls.length;
    if (
        !isMergedContinuation &&
        input.decibelLevelForms.length > 0 &&
        input.calls.length > 1 &&
        !callsShareLevelArguments(input.calls)
    ) {
        return false;
    }
    if (
        refusesUnansweredDecibelTrackLevel({
            actionName: input.actionName,
            calls: input.calls,
            clauses: input.clauses,
            context: input.context,
            decibelLevelForms: input.decibelLevelForms,
            prompt: input.prompt,
            scope: input.selectedScope,
            targetRules: input.targetRules,
        })
    ) {
        return false;
    }
    return !refusesExpandedLevelCall({
        assertedArguments: input.assertedArguments,
        clauses: input.clauses,
        context: input.context,
        decibelLevelForms: input.decibelLevelForms,
        prompt: input.prompt,
        scope: input.selectedScope,
        targetRules: input.targetRules,
    });
}
